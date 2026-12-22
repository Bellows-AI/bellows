import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
    authoredBy,
    heldThread,
    LOCAL_AUTHOR,
    mockedActivityOf,
    requirement,
    type ThreadJob,
    type ThreadRequirement,
} from '../../e2e/fixtures/threads.js';
import { TaskDetailPage } from '../src/pages/TaskDetailPage.js';
import { inShell, inTasks, OPEN_BOARD_SESSION, renderPage, stubFetch, type FetchCall } from './dom.js';

const renderPageAt = (path: string) =>
    renderPage(path, [inShell(inTasks({ path: ':id', element: <TaskDetailPage /> }))]);

const CONSENT_URL = 'https://auth.example.test/authorize?state=stub';
const CONN_A = '44444444-4444-4444-8444-444444444444';
const CONN_B = '55555555-5555-4555-8555-555555555555';
const conn = (id: string, provider: string, site: string) => ({
    id,
    provider,
    site,
    account: `${site}-account@example.test`,
    access: 'read',
    status: 'active',
    needsReconnect: false,
    ownership: 'personal',
    credential: 'oauth_grant',
    createdBy: null,
    createdAt: '2026-08-01T00:00:00.000Z',
});

/** The organization's service-account Jira connection, as `GET /api/connections` lists it. */
const orgConn = (id: string, site: string, needsReconnect = false) => ({
    ...conn(id, 'jira', site),
    account: 'svc-bot@example.com',
    ownership: 'organization',
    credential: 'service_account',
    needsReconnect,
    createdBy: { login: 'admin-a', name: 'Admin A' },
});
const ORG_RADIO = 'Organization · svc-bot@example.com · corp.example.test';

interface Board {
    jobs: ThreadJob[];
    connections?: unknown;
    reply?: (call: FetchCall) => unknown;
}

/** The task page's reads answered from `jobs`; `reply` answers the block's own requests first. */
function board({ jobs, connections = [], reply = () => undefined }: Board) {
    return stubFetch((call) => {
        const own = reply(call);
        if (own !== undefined) return own;
        if (call.url === '/api/auth/me') return OPEN_BOARD_SESSION;
        if (call.url === '/api/connections') return typeof connections === 'function' ? connections() : { connections };
        if (/\/api\/jobs\/[^/]+\/thread/.test(call.url)) return { jobs };
        if (/\/api\/jobs\/[^/]+\/activity/.test(call.url)) return mockedActivityOf(jobs);
    });
}

const held = (...open: ThreadRequirement[]) => authoredBy(heldThread(...open), LOCAL_AUTHOR);
const open = (jobs: ThreadJob[]) => renderPageAt(`/tasks/${jobs[0]!.id}`);
const block = (name: RegExp) => screen.findByRole('region', { name });

/** jsdom cannot navigate; `window.location.assign` is replaced by a spy for the test. */
function spyNavigation() {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    return assign;
}

describe('the Connect block on the task page', () => {
    it('labels the organization Jira connection and picks it when the member has none of their own', async () => {
        const jobs = held(requirement());
        const calls = board({
            jobs,
            connections: [orgConn(CONN_A, 'corp.example.test')],
            reply: (c) =>
                c.method === 'POST' && c.url === `/api/jobs/${jobs[0]!.id}/connections`
                    ? { bindingRevision: 1 }
                    : undefined,
        });
        open(jobs);
        const group = await block(/Jira connection needed/);
        const radio = await within(group).findByRole('radio', { name: ORG_RADIO });
        await waitFor(() => expect((radio as HTMLInputElement).checked).toBe(true));
        await userEvent.setup().click(within(group).getByRole('button', { name: 'Use selected connection' }));
        await waitFor(() =>
            expect(calls.find((c) => c.method === 'POST' && c.url.endsWith('/connections'))?.body).toMatchObject({
                connectionId: CONN_A,
            })
        );
    });

    it('does not pick the organization Jira connection over a personal one', async () => {
        const jobs = held(requirement());
        board({ jobs, connections: [conn(CONN_B, 'jira', 'two.example.test'), orgConn(CONN_A, 'corp.example.test')] });
        open(jobs);
        const group = await block(/Jira connection needed/);
        const shared = await within(group).findByRole('radio', { name: ORG_RADIO });
        expect((shared as HTMLInputElement).checked).toBe(false);
        expect((within(group).getByRole('radio', { name: /two\.example\.test/ }) as HTMLInputElement).checked).toBe(
            false
        );
    });

    it('leaves out an organization Jira connection whose token Jira rejected', async () => {
        const jobs = held(requirement());
        board({
            jobs,
            connections: [conn(CONN_B, 'jira', 'two.example.test'), orgConn(CONN_A, 'corp.example.test', true)],
        });
        open(jobs);
        const group = await block(/Jira connection needed/);
        expect(await within(group).findByRole('radio', { name: /two\.example\.test/ })).toBeTruthy();
        expect(within(group).queryByRole('radio', { name: /^Organization/ })).toBeNull();
    });

    it('lets the member pick the organization Jira connection on a reconnect requirement', async () => {
        const jobs = held(requirement({ reason: 'reconnect', connectionId: CONN_B }));
        const calls = board({
            jobs,
            connections: [orgConn(CONN_A, 'corp.example.test')],
            reply: (c) =>
                c.method === 'POST' && c.url === `/api/jobs/${jobs[0]!.id}/connections`
                    ? { bindingRevision: 1 }
                    : undefined,
        });
        open(jobs);
        const group = await block(/Jira connection needed/);
        expect(await within(group).findByRole('button', { name: 'Reconnect Jira' })).toBeTruthy();
        const radio = await within(group).findByRole('radio', { name: ORG_RADIO });
        await waitFor(() => expect((radio as HTMLInputElement).checked).toBe(true));
        await userEvent.setup().click(within(group).getByRole('button', { name: 'Use selected connection' }));
        await waitFor(() =>
            expect(calls.find((c) => c.method === 'POST' && c.url.endsWith('/connections'))?.body).toMatchObject({
                connectionId: CONN_A,
            })
        );
    });

    it("offers an admin on a bot's task the organization Jira connection without a delegation", async () => {
        const bot = {
            id: 'bbbbbbbb-0000-4000-8000-000000000001',
            login: 'agent:triage',
            name: 'Triage',
            avatarUrl: null,
        };
        const jobs = heldThread(requirement()).map((job) => ({
            ...job,
            author: LOCAL_AUTHOR,
            executionUser: bot,
            agent: { id: 'a1', name: 'Triage', invocationId: null, source: null, sourceRef: null, replyTarget: null },
        }));
        board({
            jobs,
            connections: [conn(CONN_B, 'jira', 'two.example.test'), orgConn(CONN_A, 'corp.example.test')],
            reply: (c) => (c.url === '/api/agents/a1/connections' ? { connections: [] } : undefined),
        });
        open(jobs);
        const group = await block(/Jira connection needed/);
        const radio = await within(group).findByRole('radio', { name: ORG_RADIO });
        await waitFor(() => expect((radio as HTMLInputElement).checked).toBe(true));
        expect(within(group).queryByRole('radio', { name: /two\.example\.test/ })).toBeNull();
    });

    it('Connect starts the provider authorization with the job and returns to the task', async () => {
        const jobs = held(requirement());
        const assign = spyNavigation();
        const calls = board({
            jobs,
            reply: (c) =>
                c.method === 'POST' && c.url === '/api/integrations/jira/authorizations'
                    ? { status: 201, body: { authorizeUrl: CONSENT_URL } }
                    : undefined,
        });
        open(jobs);
        await userEvent.setup().click(await screen.findByRole('button', { name: 'Connect Jira' }));
        await waitFor(() => expect(assign).toHaveBeenCalledWith(CONSENT_URL));
        const start = calls.find((c) => c.url === '/api/integrations/jira/authorizations');
        expect(start?.body).toEqual({ jobId: jobs[0]!.id, returnTo: `/tasks/${jobs[0]!.id}` });
    });

    it('Reconnect sends the connection id of the reconnect requirement', async () => {
        const jobs = held(requirement({ reason: 'reconnect', connectionId: CONN_A }));
        spyNavigation();
        const calls = board({
            jobs,
            reply: (c) =>
                c.method === 'POST' && c.url.endsWith('/authorizations')
                    ? { status: 201, body: { authorizeUrl: CONSENT_URL } }
                    : undefined,
        });
        open(jobs);
        await userEvent.setup().click(await screen.findByRole('button', { name: 'Reconnect Jira' }));
        await waitFor(() => expect(calls.some((c) => c.url.endsWith('/authorizations'))).toBe(true));
        expect(calls.find((c) => c.url.endsWith('/authorizations'))?.body).toMatchObject({ connectionId: CONN_A });
    });

    it("ambiguous: lists only this provider's connections and Use posts the binding revision", async () => {
        const jobs = held(requirement({ reason: 'ambiguous' })).map((j) => ({ ...j, bindingRevision: 3 }));
        const calls = board({
            jobs,
            connections: [
                conn(CONN_A, 'jira', 'one.example.test'),
                conn(CONN_B, 'jira', 'two.example.test'),
                conn('x', 'acme', 'other.example.test'),
            ],
            reply: (c) =>
                c.method === 'POST' && c.url === `/api/jobs/${jobs[0]!.id}/connections`
                    ? { bindingRevision: 4 }
                    : undefined,
        });
        open(jobs);
        const user = userEvent.setup();
        const group = await block(/Jira connection needed/);
        expect(within(group).queryByText(/other\.example\.test/)).toBeNull();
        await user.click(await within(group).findByRole('radio', { name: /two\.example\.test/ }));
        await user.click(within(group).getByRole('button', { name: 'Use selected connection' }));
        await waitFor(() =>
            expect(calls.find((c) => c.url.endsWith('/connections') && c.method === 'POST')?.body).toEqual({
                connectionId: CONN_B,
                bindingRevision: 3,
            })
        );
    });

    it('Continue without it posts the dismiss and re-reads the thread', async () => {
        const jobs = held(requirement());
        const calls = board({
            jobs,
            reply: (c) =>
                c.method === 'POST' && c.url === `/api/jobs/${jobs[0]!.id}/requirements/jira/dismiss` ? {} : undefined,
        });
        open(jobs);
        await userEvent.setup().click(await screen.findByRole('button', { name: 'Continue without it' }));
        await waitFor(() => expect(calls.some((c) => c.url.endsWith('/requirements/jira/dismiss'))).toBe(true));
        const threadReads = () => calls.filter((c) => /\/thread/.test(c.url)).length;
        await waitFor(() => expect(threadReads()).toBeGreaterThan(1));
    });

    it('a refused dismiss renders the refusal and keeps the block', async () => {
        const jobs = held(requirement());
        board({
            jobs,
            reply: (c) =>
                c.url.endsWith('/dismiss')
                    ? {
                          status: 409,
                          body: { error: 'No open requirement for that provider', code: 'NO_OPEN_REQUIREMENT' },
                      }
                    : undefined,
        });
        open(jobs);
        await userEvent.setup().click(await screen.findByRole('button', { name: 'Continue without it' }));
        expect(await screen.findByText(/No open requirement for that provider/)).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Connect Jira' })).toBeTruthy();
    });

    it('a failed connections read shows the error, not an empty list', async () => {
        const jobs = held(requirement({ reason: 'ambiguous' }));
        board({ jobs, connections: () => ({ status: 500, body: { error: 'database down' } }) });
        open(jobs);
        expect(await screen.findByText(/database down/)).toBeTruthy();
        expect(screen.queryByRole('radio')).toBeNull();
    });

    it('another member sees the block read-only, naming the execution user', async () => {
        const owner = { ...LOCAL_AUTHOR, id: 'cccccccc-0000-4000-8000-000000000009', name: 'Octo Owner' };
        const jobs = authoredBy(heldThread(requirement()), owner);
        board({ jobs });
        open(jobs);
        expect(await screen.findByText(/Waiting for Octo Owner/)).toBeTruthy();
        expect(screen.queryByRole('button', { name: /Connect Jira|Continue without it/ })).toBeNull();
    });

    it('a second provider renders one block of its own through the same component', async () => {
        const jobs = held(requirement(), requirement({ provider: 'acme', label: 'Acme', source: 'create' }));
        board({ jobs });
        open(jobs);
        expect(await screen.findByRole('button', { name: 'Connect Jira' })).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Connect Acme' })).toBeTruthy();
    });
});
