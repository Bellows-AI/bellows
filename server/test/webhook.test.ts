import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildAuthApp } from './harness-settings.js';
import type { JobMergeStore } from '../src/db/jobs/job-store-merge.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { staticRegistry, jobStoreSlice } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';

import type { OrgRuntime } from '../src/orgs.js';
import { HTTP_NOT_FOUND, HTTP_OK, HTTP_UNAUTHORIZED } from './helpers-http.js';

const SECRET = 'webhook-secret-for-the-installation-round-trip';
const ORG = '424242';

let app: FastifyInstance | null = null;
afterEach(async () => {
    await app?.close();
    app = null;
});

/** A github-mode config, since the webhook deployment is a github one; the secret decides the route. */
async function build(webhookSecret: string | null = SECRET, orgsFor?: readonly string[], jobs?: OrgRuntime['jobs']) {
    const store = memoryAuthStore();
    const config = testConfig({ auth: githubAuth(), webhookSecret });
    const instance = await buildAuthApp({
        config,
        orgs: staticRegistry({
            config,
            telemetry: stubTelemetryClient(),
            ...(orgsFor ? { orgsFor } : {}),
            ...(jobs ? { jobs } : {}),
        }),
        auth: store,
    });
    app = instance;
    return { app: instance, store };
}

const signature = (body: string, secret = SECRET) =>
    `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

/** The shape GitHub sends for organization.member_removed. */
const memberRemoved = (githubUserId: number) =>
    JSON.stringify({
        action: 'member_removed',
        membership: { role: 'member', user: { id: githubUserId, login: 'octocat' } },
        installation: { id: Number(ORG) },
        organization: { login: 'acme' },
        sender: { login: 'someone-else' },
    });

const deliver = (body: string, headers: Record<string, string>) =>
    app!.inject({
        method: 'POST',
        url: '/api/github/webhook',
        payload: body,
        headers: { 'content-type': 'application/json', ...headers },
    });

describe('POST /api/github/webhook', () => {
    it('deletes the membership the moment GitHub reports member_removed', async () => {
        const { store } = await build();
        const caller = store.seedMember(ORG, 'octocat');
        expect(await store.membershipsOf(caller.user.id)).toEqual([{ id: ORG, name: ORG }]);

        const body = memberRemoved(caller.user.githubUserId);
        const response = await deliver(body, {
            'x-github-event': 'organization',
            'x-hub-signature-256': signature(body),
        });

        expect(response.statusCode).toBe(HTTP_OK);
        expect(response.json()).toEqual({ ok: true });
        // The deletion IS the revocation: every credential joins through this row.
        expect(await store.membershipsOf(caller.user.id)).toEqual([]);
    });

    it('ignores a member_removed whose installation or user id is not a number', async () => {
        // A payload without the App's installation id names no org of ours, and a membership
        // without a numeric user id names no account — both are a 200 no-op, never a deletion.
        const { store } = await build();
        const caller = store.seedMember(ORG, 'octocat');
        const body = JSON.stringify({
            action: 'member_removed',
            membership: { role: 'member', user: { login: 'octocat' } },
            organization: { login: 'acme' },
        });

        const response = await deliver(body, {
            'x-github-event': 'organization',
            'x-hub-signature-256': signature(body),
        });

        expect(response.statusCode).toBe(HTTP_OK);
        expect(response.json()).toEqual({ ok: true });
        expect(await store.membershipsOf(caller.user.id)).toEqual([{ id: ORG, name: ORG }]);
    });

    it('401s a body signed with the wrong secret, and deletes nothing', async () => {
        const { store } = await build();
        const caller = store.seedMember(ORG, 'octocat');
        const body = memberRemoved(caller.user.githubUserId);

        const response = await deliver(body, {
            'x-github-event': 'organization',
            'x-hub-signature-256': signature(body, 'a-secret-nobody-configured'),
        });

        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
        expect(await store.membershipsOf(caller.user.id)).toEqual([{ id: ORG, name: ORG }]);
    });

    it('401s a missing signature header, and deletes nothing', async () => {
        const { store } = await build();
        const caller = store.seedMember(ORG, 'octocat');
        const body = memberRemoved(caller.user.githubUserId);

        const response = await deliver(body, { 'x-github-event': 'organization' });

        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
        expect(await store.membershipsOf(caller.user.id)).toEqual([{ id: ORG, name: ORG }]);
    });

    it('ignores other events with a 200 — GitHub retries a non-2xx forever', async () => {
        const { store } = await build();
        const caller = store.seedMember(ORG, 'octocat');
        const body = memberRemoved(caller.user.githubUserId);

        const push = await deliver(body, {
            'x-github-event': 'push',
            'x-hub-signature-256': signature(body),
        });
        const noEvent = await deliver(body, { 'x-hub-signature-256': signature(body) });

        expect(push.statusCode).toBe(HTTP_OK);
        expect(noEvent.statusCode).toBe(HTTP_OK);
        expect(await store.membershipsOf(caller.user.id)).toEqual([{ id: ORG, name: ORG }]);
    });

    it('ignores other organization actions', async () => {
        const { store } = await build();
        const caller = store.seedMember(ORG, 'octocat');
        const body = JSON.stringify({
            action: 'member_added',
            membership: { user: { id: caller.user.githubUserId, login: 'octocat' } },
            installation: { id: Number(ORG) },
        });

        const response = await deliver(body, {
            'x-github-event': 'organization',
            'x-hub-signature-256': signature(body),
        });

        expect(response.statusCode).toBe(HTTP_OK);
        expect(await store.membershipsOf(caller.user.id)).toEqual([{ id: ORG, name: ORG }]);
    });

    it('hands an uninstall, a suspension and its lifting to the org status; every other installation action is a no-op', async () => {
        const { store } = await build();
        const asked: [string, string][] = [];
        store.setInstallationStatus = async (orgId, action) => {
            asked.push([orgId, action]);
            return { outcome: 'missing' };
        };
        for (const action of ['deleted', 'suspend', 'unsuspend', 'created', 'new_permissions_accepted']) {
            const body = JSON.stringify({ action, installation: { id: Number(ORG) } });
            const response = await deliver(body, {
                'x-github-event': 'installation',
                'x-hub-signature-256': signature(body),
            });
            expect(response.statusCode).toBe(HTTP_OK);
        }
        const unnamed = JSON.stringify({ action: 'deleted', installation: null });
        expect(
            (await deliver(unnamed, { 'x-github-event': 'installation', 'x-hub-signature-256': signature(unnamed) }))
                .statusCode
        ).toBe(HTTP_OK);

        expect(asked).toEqual([
            [ORG, 'deleted'],
            [ORG, 'suspend'],
            [ORG, 'unsuspend'],
        ]);
    });

    it('answers a signed body it cannot parse with 200, never a 5xx', async () => {
        // Documented choice: the signature proved the sender, and a redelivery of bytes that did
        // not parse the first time will not parse the second — a 4xx/5xx would only loop GitHub.
        const { store } = await build();
        store.seedMember(ORG, 'octocat');
        const body = '{"action": "member_removed", broken';

        const response = await deliver(body, {
            'x-github-event': 'organization',
            'x-hub-signature-256': signature(body),
        });

        expect(response.statusCode).toBe(HTTP_OK);
    });

    it('does not exist when no secret is configured', async () => {
        // A route that answered without a secret would be a membership-deleting endpoint whose
        // credential nobody ever chose.
        const { app: server } = await build(null);

        const response = await server.inject({
            method: 'POST',
            url: '/api/github/webhook',
            payload: memberRemoved(1),
            headers: { 'content-type': 'application/json', 'x-github-event': 'organization' },
        });

        expect(response.statusCode).toBe(HTTP_NOT_FOUND);
    });
});

const PR_FAMILY_REPO = 'acme/widgets';
const PR_FAMILY_PR = 42;
/** The shape GitHub sends for PR-family events; `overrides` swap fields for the case at hand. */
const prFamilyEvent = (action: string, overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
        action,
        installation: { id: Number(ORG) },
        repository: { full_name: PR_FAMILY_REPO },
        pull_request: { number: PR_FAMILY_PR },
        ...overrides,
    });
const prFamilyIssueComment = (action: string, withPullRequest: boolean) =>
    JSON.stringify({
        action,
        installation: { id: Number(ORG) },
        repository: { full_name: PR_FAMILY_REPO },
        issue: {
            number: PR_FAMILY_PR,
            ...(withPullRequest ? { pull_request: { url: 'https://github.com/x/1/pull/2' } } : {}),
        },
    });
const prFamilyHeadersFor = (body: string, event: string, deliveryId: string) => ({
    'x-github-event': event,
    'x-github-delivery': deliveryId,
    'x-hub-signature-256': signature(body),
});

describe('POST /api/github/webhook: PR activity', () => {
    const pr = prFamilyEvent;
    const headersFor = prFamilyHeadersFor;

    it.each([
        ['pull_request', 'synchronize'],
        ['pull_request', 'reopened'],
        ['pull_request_review', 'submitted'],
        ['pull_request_review_comment', 'created'],
    ])('acks %s %s with no effect on any task', async (event, action) => {
        const jobs = mergeCloseStub();
        await build(SECRET, undefined, jobs.store);

        const body = pr(action);
        const response = await deliver(body, headersFor(body, event, 'a1'));

        expect(response.statusCode).toBe(HTTP_OK);
        expect(response.json()).toEqual({ ok: true });
        expect(jobs.closed).toEqual([]);
    });

    it('acks an issue comment on a pull request', async () => {
        await build();

        const body = prFamilyIssueComment('created', true);
        const response = await deliver(body, prFamilyHeadersFor(body, 'issue_comment', 'i1'));

        expect(response.statusCode).toBe(HTTP_OK);
    });
});

/** Records the merged-close handoff — the one job-store call a merge delivery makes. */
function mergeCloseStub() {
    const closed: { repo: string; prNumber: number; deliveryId: string }[] = [];
    const store = {
        closeMergedPr: async (repo: string, prNumber: number, deliveryId: string) => {
            closed.push({ repo, prNumber, deliveryId });
            return { outcome: 'applied' as const, closedRoots: 0 };
        },
    };
    return { store: jobStoreSlice<JobMergeStore>(store), closed };
}

describe('POST /api/github/webhook: a merged PR closes its tasks (390)', () => {
    const REPO = PR_FAMILY_REPO;
    const PR = PR_FAMILY_PR;
    const pr = prFamilyEvent;
    const headersFor = prFamilyHeadersFor;

    it('hands a merged close to the job store, addressed by repo/pr/delivery', async () => {
        const jobs = mergeCloseStub();
        await build(SECRET, undefined, jobs.store);

        const body = pr('closed', { pull_request: { number: PR, merged: true } });
        const response = await deliver(body, headersFor(body, 'pull_request', 'm1'));

        expect(response.statusCode).toBe(HTTP_OK);
        expect(response.json()).toEqual({ ok: true });
        expect(jobs.closed).toEqual([{ repo: REPO, prNumber: PR, deliveryId: 'm1' }]);
    });

    it.each([
        ['no merged flag', undefined],
        ['a string flag', 'true'],
        ['a number flag', 1],
        ['merged false', false],
    ])('a close with %s is not a merge and never reaches the job store', async (_label, merged) => {
        const jobs = mergeCloseStub();
        await build(SECRET, undefined, jobs.store);

        const body = pr('closed', { pull_request: { number: PR, ...(merged === undefined ? {} : { merged }) } });
        const response = await deliver(body, headersFor(body, 'pull_request', 'c1'));

        expect(response.statusCode).toBe(HTTP_OK);
        expect(jobs.closed).toEqual([]);
    });

    it('a merged close with no delivery GUID names nothing', async () => {
        const jobs = mergeCloseStub();
        await build(SECRET, undefined, jobs.store);

        const body = pr('closed', { pull_request: { number: PR, merged: true } });
        const noGuid = await deliver(body, {
            'x-github-event': 'pull_request',
            'x-hub-signature-256': signature(body),
        });

        expect(noGuid.statusCode).toBe(HTTP_OK);
        expect(jobs.closed).toEqual([]);
    });

    it('never closes another org: a merged close for a different installation is a no-op', async () => {
        const jobs = mergeCloseStub();
        await build(SECRET, [ORG], jobs.store);

        const body = JSON.stringify({
            action: 'closed',
            installation: { id: 999999 },
            repository: { full_name: REPO },
            pull_request: { number: PR, merged: true },
        });
        const response = await deliver(body, headersFor(body, 'pull_request', 'x9'));

        expect(response.statusCode).toBe(HTTP_OK);
        expect(jobs.closed).toEqual([]);
    });

    it('a merged close behind a bad signature is refused', async () => {
        const jobs = mergeCloseStub();
        await build(SECRET, undefined, jobs.store);

        const body = pr('closed', { pull_request: { number: PR, merged: true } });
        const response = await deliver(body, {
            'x-github-event': 'pull_request',
            'x-github-delivery': 'm2',
            'x-hub-signature-256': signature(body, 'a-secret-nobody-configured'),
        });

        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
        expect(jobs.closed).toEqual([]);
    });

    it('a runtime with no job store acks a merged close as a no-op', async () => {
        await build();

        const body = pr('closed', { pull_request: { number: PR, merged: true } });
        const response = await deliver(body, headersFor(body, 'pull_request', 'm3'));

        expect(response.statusCode).toBe(HTTP_OK);
        expect(response.json()).toEqual({ ok: true });
    });
});
