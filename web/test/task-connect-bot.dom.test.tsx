import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { AuthorRef, JobAgent, JobIntegrationRequirement } from '../src/api/useJobs.js';
import { TaskConnect } from '../src/panels/TaskConnect.js';
import type { FollowUpViewer } from '../src/task-outcome.js';
import { type FetchHandler, renderAt, stubFetch } from './dom.js';
import { job } from './tasks-fixtures.js';

/**
 * Who may answer a connection requirement. The execution user always; an org admin too when the execution user is an
 * agent's bot (it cannot sign in), choosing among the connections lent to that bot. A human-owned task keeps the owner
 * only. The server applies the same rule (server/test-db/agent-bot-requirements.test.ts).
 */

const BOT: AuthorRef = { id: 'bot-1', login: 'agent:triage', name: 'Triage', avatarUrl: null };
const HUMAN: AuthorRef = { id: 'human-1', login: 'octo', name: 'Octo Owner', avatarUrl: null };
const AGENT: JobAgent = {
    id: 'agent-1',
    name: 'Triage',
    invocationId: null,
    source: null,
    sourceRef: null,
    replyTarget: null,
};
const requirement: JobIntegrationRequirement = {
    provider: 'jira',
    label: 'Jira',
    reason: 'missing',
    source: 'runtime',
    connectionId: null,
    target: null,
    createdAt: '2026-09-01T12:05:00.000Z',
};
const admin: FollowUpViewer = { loading: false, id: 'admin-1', admin: true };
const member: FollowUpViewer = { loading: false, id: 'member-1', admin: false };

const lent = (connectionId: string, site: string, status = 'active', bindable = status === 'active') => ({
    connectionId,
    provider: 'jira',
    site,
    status,
    ownerLogin: 'admin-login',
    delegatedByLogin: 'admin-login',
    delegatedAt: '2026-09-01T00:00:00.000Z',
    bindable,
});

const board = (): FetchHandler => (call) => {
    if (call.method === 'GET' && call.url === '/api/agents/agent-1/connections') {
        return {
            connections: [
                lent('c-1', 'one.example.test'),
                lent('c-2', 'two.example.test', 'disconnected'),
                lent('c-3', 'three.example.test', 'active', false),
            ],
        };
    }
    if (call.method === 'GET' && call.url === '/api/connections') return { connections: [] };
    if (call.method === 'POST' && call.url === '/api/jobs/t-1/connections') return { bindingRevision: 3 };
    if (call.method === 'POST' && call.url === '/api/jobs/t-1/requirements/jira/dismiss') return {};
};

const mount = (
    viewer: FollowUpViewer,
    owned: { executionUser: AuthorRef; agent: JobAgent | null },
    held: JobIntegrationRequirement = requirement
) => {
    const calls = stubFetch(board());
    let changed = 0;
    renderAt(
        <TaskConnect
            job={job({
                id: 't-1',
                rootJobId: 't-1',
                bindingRevision: 2,
                integrationRequirements: [held],
                ...owned,
            })}
            viewer={viewer}
            onChanged={() => {
                changed += 1;
            }}
        />
    );
    return { calls, changed: () => changed, user: userEvent.setup() };
};

describe('the connection block on a bot-owned task', () => {
    it('lets an admin pick a connection lent to the bot and bind it', async () => {
        const { calls, changed, user } = mount(admin, { executionUser: BOT, agent: AGENT });
        const lentOne = await screen.findByRole('radio', { name: /one\.example\.test/ });
        expect(screen.queryByRole('radio', { name: /two\.example\.test/ })).toBeNull();
        // Active, but its grant needs reconnecting: the bind would refuse it, so it is not offered.
        expect(screen.queryByRole('radio', { name: /three\.example\.test/ })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Connect Jira' })).toBeNull();
        expect(calls.some((c) => c.url === '/api/connections')).toBe(false);
        await user.click(lentOne);
        await user.click(screen.getByRole('button', { name: 'Use selected connection' }));
        await waitFor(() => expect(changed()).toBe(1));
        expect(calls.find((c) => c.method === 'POST')).toMatchObject({
            url: '/api/jobs/t-1/connections',
            body: { connectionId: 'c-1', bindingRevision: 2 },
        });
    });

    it('lets an admin pick a usable replacement for a reconnect requirement', async () => {
        const { calls, changed, user } = mount(
            admin,
            { executionUser: BOT, agent: AGENT },
            { ...requirement, reason: 'reconnect', connectionId: 'c-old' }
        );
        await user.click(await screen.findByRole('radio', { name: /one\.example\.test/ }));
        expect(screen.queryByRole('button', { name: /Reconnect Jira/ })).toBeNull();
        await user.click(screen.getByRole('button', { name: 'Use selected connection' }));
        await waitFor(() => expect(changed()).toBe(1));
        expect(calls.find((c) => c.method === 'POST')).toMatchObject({ body: { connectionId: 'c-1' } });
    });

    it('lets an admin continue without it', async () => {
        const { calls, changed, user } = mount(admin, { executionUser: BOT, agent: AGENT });
        await user.click(await screen.findByRole('button', { name: 'Continue without it' }));
        await waitFor(() => expect(changed()).toBe(1));
        expect(calls.some((c) => c.url === '/api/jobs/t-1/requirements/jira/dismiss')).toBe(true);
    });

    it('offers a member who is not an admin nothing, and says who has to act', async () => {
        const { calls } = mount(member, { executionUser: BOT, agent: AGENT });
        expect(await screen.findByText(/Waiting for Triage to connect their Jira account/)).toBeTruthy();
        expect(screen.queryAllByRole('button')).toHaveLength(0);
        expect(calls).toEqual([]);
    });
});

describe('the connection block on a person’s task', () => {
    it('keeps the owner-only rule: an admin who is not the owner sees it read-only', async () => {
        const { calls } = mount(admin, { executionUser: HUMAN, agent: null });
        expect(await screen.findByText(/Waiting for Octo Owner to connect/)).toBeTruthy();
        expect(screen.queryAllByRole('button')).toHaveLength(0);
        expect(calls).toEqual([]);
    });

    it('keeps the owner’s reconnect requirement to Reconnect: no picker for a person', async () => {
        mount(
            { loading: false, id: HUMAN.id, admin: false },
            { executionUser: HUMAN, agent: null },
            { ...requirement, reason: 'reconnect', connectionId: 'c-old' }
        );
        expect(await screen.findByRole('button', { name: 'Reconnect Jira' })).toBeTruthy();
        expect(screen.queryByRole('radio')).toBeNull();
    });

    it('still offers the owner their own connections and Connect', async () => {
        const { calls } = mount({ loading: false, id: HUMAN.id, admin: false }, { executionUser: HUMAN, agent: null });
        expect(await screen.findByRole('button', { name: 'Connect Jira' })).toBeTruthy();
        await waitFor(() => expect(calls.some((c) => c.url === '/api/connections')).toBe(true));
    });
});
