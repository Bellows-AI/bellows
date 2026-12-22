import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { buildApp } from '../src/app.js';
import { bridgedRequestClass } from '../src/bridge-binding.js';
import { agentTokenAllowed } from '../src/auth/agent-token-routes.js';
import { requirementFor } from '../src/auth/plugin.js';
import { ROUTE_CLASSES, classOf } from '../src/route-class.js';
import { SESSION_COOKIE, hashToken } from '../src/auth/session.js';
import type { OAuthStore } from '../src/auth/oauth-store.js';
import type { Caller } from '../src/auth/store.js';
import type { AuthConfig } from '../src/config.js';
import type { Job } from '../src/db/jobs/job-store-job-types.js';
import type { JobStore } from '../src/db/jobs/job-store-types.js';
import type { AppDeps } from '../src/app.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import type { OrgRegistry } from '../src/orgs.js';
import { batchRoutes } from '../src/routes/batches/batches.js';
import { readVersion } from '../src/version.js';
import type { MemoryAuthStore } from './helpers-auth-store.js';
import { storeOutage } from './helpers-outage.js';
import { memoryUploadCapabilities } from './helpers-upload-capability.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { makeClaim } from './helpers-claim.js';
import { githubAuth, testConfig, TEST_DRIVER_CREDENTIAL } from './helpers-config.js';
import { telemetryStoreStub } from './helpers-harness.js';
import { buildWithAuth } from './harness-app.js';
import { signedIn } from './helpers-identity.js';
import { staticRegistry } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';
import {
    HTTP_ACCEPTED,
    HTTP_CONFLICT,
    HTTP_CREATED,
    HTTP_FORBIDDEN,
    HTTP_NOT_FOUND,
    HTTP_OK,
    HTTP_SERVICE_UNAVAILABLE,
    HTTP_UNAUTHORIZED,
    trackApps,
} from './helpers-http.js';

const ORG = 'test-org';
const JOB_ID = '11111111-1111-4111-8111-111111111111';
const LEASE = '22222222-2222-4222-8222-222222222222';
const INGEST = '33333333-3333-4333-8333-333333333333';
const WORKER_TOKEN = TEST_DRIVER_CREDENTIAL;
const MCP_RESOURCE = 'https://board.example.test/api/mcp';
const API_RESOURCE = 'https://board.example.test/api';

const track = trackApps();

const jobStub = (overrides: Partial<JobStore> = {}): JobStore =>
    ({
        async askQuestion() {
            return { result: 'lost' };
        },
        async answerQuestion() {
            return { result: 'refused', reason: 'closed' };
        },
        async create() {
            return { id: JOB_ID };
        },
        async claim() {
            return makeClaim({ id: JOB_ID, command: 'echo hi', leaseToken: LEASE });
        },
        async heartbeat() {
            return { result: 'ok', leaseExpiresAt: '2026-08-21T12:05:00.000Z' };
        },
        async session() {
            return 'ok';
        },
        async suspend() {
            return { result: 'ok', status: 'stopped' };
        },
        async complete() {
            return 'ok';
        },
        async get() {
            return null as Job | null;
        },
        async thread() {
            return [] as Job[];
        },
        async list() {
            return [];
        },
        ...overrides,
    }) as JobStore;

async function build(
    auth: AuthConfig,
    store: MemoryAuthStore,
    orgOfLease?: AppDeps['orgOfLease'],
    {
        orgsFor,
        orgOfIngest,
        oauth,
    }: {
        // When set, the registry answers null for every org id outside it — the production shape,
        // where an org that does not exist resolves to nothing.
        orgsFor?: readonly string[];
        orgOfIngest?: AppDeps['orgOfIngest'];
        // When set, MCP is on (MCP_RESOURCE below) and the OAuth store resolves `mat_` tokens through this.
        oauth?: Pick<OAuthStore, 'findAccessToken'>;
    } = {}
) {
    const app = await buildWithAuth(
        auth,
        store,
        { jobs: jobStub(), repos: staticRepoSource([{ owner: 'acme', name: 'web' }]), ...(orgsFor ? { orgsFor } : {}) },
        {
            // The attempt-scoped pair the runner's branch reporter presents. Default: the one live
            // attempt the constants below describe; a test passes its own to model a lost lease.
            orgOfLease:
                orgOfLease ?? (async (jobId, leaseToken) => (jobId === JOB_ID && leaseToken === LEASE ? ORG : null)),
            // The export credential the rendered telemetry config carries: the same attempt, its ingest token.
            orgOfIngest:
                orgOfIngest ??
                (async (jobId, ingestToken) => (jobId === JOB_ID && ingestToken === INGEST ? ORG : null)),
            // The worker routes' org resolvers: the one job the constants describe, nothing else.
            orgOfJob: async (jobId) => (jobId === JOB_ID ? ORG : null),
            orgOfReclaim: async (reclaimId) => (reclaimId === JOB_ID ? ORG : null),
            // The upload-request routes and the capability PUT exist exactly when the store does.
            uploadCapabilities: memoryUploadCapabilities().store,
            ...(oauth
                ? {
                      config: testConfig({ auth, mcp: { enabled: true, resource: MCP_RESOURCE, trustedOrigins: [] } }),
                      oauth: oauth as OAuthStore,
                  }
                : {}),
        }
    );
    track(app);
    return app;
}

/*
 * Driven off requirementFor rather than restated, so this cannot drift from the hook. The point of
 * the table is that each answer is a decision, and three of them are load-bearing: health must stay
 * open or the compose healthcheck restarts a container that was about to succeed; the SPA's document
 * must stay open or there is nothing to render a sign-in button in; and the worker routes must NOT
 * accept a session, or any member could steal another worker's lease.
 */
const BATCH_PATHS: readonly (readonly [string, string])[] = [
    ['POST', '/api/batches'],
    ['GET', '/api/batches'],
    ['GET', `/api/batches/${JOB_ID}`],
    ['GET', `/api/batches/${JOB_ID}/report`],
    ['PUT', `/api/batches/${JOB_ID}`],
    ['POST', `/api/batches/${JOB_ID}/validate`],
    ['POST', `/api/batches/${JOB_ID}/start`],
    ['POST', `/api/batches/${JOB_ID}/cancel`],
    ['POST', `/api/batches/${JOB_ID}/tasks/a/retry`],
    ['POST', `/api/batches/${JOB_ID}/tasks/a/accept`],
];

// The person routes outside the job board and the batches: settings, workflows and the task read
// model. Each falls through to `user` by the safe default rather than being listed anywhere.
const PERSON_ROUTES: readonly (readonly [string, string])[] = [
    ['POST', `/api/agents/${JOB_ID}/invoke`],
    ['GET', `/api/agents/${JOB_ID}/triggers`],
    ['POST', `/api/agents/${JOB_ID}/triggers`],
    ['PUT', `/api/agents/${JOB_ID}/triggers/${JOB_ID}`],
    ['DELETE', `/api/agents/${JOB_ID}/triggers/${JOB_ID}`],
    ['GET', `/api/agents/${JOB_ID}/invocations`],
    ['GET', `/api/agents/${JOB_ID}/invocations/${JOB_ID}`],
    ['GET', '/api/env'],
    ['PUT', '/api/env/workspace'],
    ['PUT', '/api/env/workspace/vars'],
    ['PUT', '/api/env/workspace/vars/FOO'],
    ['DELETE', '/api/env/workspace/vars/FOO'],
    ['GET', '/api/org/executors'],
    ['POST', '/api/org/executors'],
    ['GET', '/api/org/notification-subscriptions'],
    ['POST', '/api/org/notification-subscriptions'],
    ['GET', '/api/workspace/notification-subscriptions'],
    ['POST', '/api/workspace/notification-subscriptions'],
    ['GET', '/api/org/members'],
    ['PUT', `/api/org/members/${JOB_ID}/role`],
    ['GET', '/api/workflows'],
    ['POST', '/api/workflows'],
    ['GET', `/api/workflows/${JOB_ID}`],
    ['PUT', `/api/workflows/${JOB_ID}`],
    ['GET', '/api/workflow-blocks'],
    // The task read model: a person's inbox view over the same board. A worker token
    // reading every task summary of the board would be the thread-read hole again, one level up.
    ['GET', '/api/tasks'],
    ['GET', '/api/workspace'],
    ['PUT', '/api/workspace/repos'],
    ['DELETE', '/api/workspace/repos/acme/web'],
    ['GET', '/api/workspace/executors'],
    ['PUT', '/api/workspace/executors'],
];

const ROUTE_TABLE: readonly (readonly [string, string])[] = [
    ['/api/health', 'open'],
    // The kubelet's startup probe carries no credential.
    ['/api/ready', 'open'],
    // Public build metadata, read by a probe or support person with no credential.
    ['/api/version', 'open'],
    ['/api/auth/github', 'open'],
    // The installation webhook answers to the HMAC signature over its body — a credential the
    // route verifies itself — so the session hook must not demand a cookie of it.
    ['/api/github/webhook', 'open'],
    ['/api/auth/github/callback', 'open'],
    // The onboarding screen's read and write: the pending cookie IS the credential
    // here — these run before any session exists, which is the whole point of the step.
    ['/api/auth/github/pending', 'open'],
    ['/api/auth/github/pending/installations/123/repos', 'open'],
    ['/api/auth/github/complete', 'open'],
    ['/api/auth/me', 'open'],
    ['/', 'open'],
    ['/index.html', 'open'],
    ['/assets/app-1234.js', 'open'],
    // A client-side route, and the reason it is here is that it fails ONLY in production: Vite
    // has its own history fallback in dev, so a wall on this path would be invisible until the
    // baked image served it. The not-found handler in app.ts sends index.html for it, and the
    // wall is on /api/* rather than on the document — see docs/auth.md.
    ['/settings/workspace', 'open'],
    // A pin, not a fix: these pass without the integrations pages (the not-found handler already serves them), and
    // stay here so a wall on the document can never hide the new client routes.
    ['/settings/integrations', 'open'],
    ['/settings/integrations/jira/00000000-0000-4000-8000-000000000001', 'open'],
    ['/api/stats', 'user'],
    ['/api/jobs', 'user'],
    ['/api/jobs/preflight', 'user'],
    ['/api/jobs/:id', 'user'],
    // All three are person's actions on a finished task — a follow-up asks for adjustments,
    // retry re-runs the thread head's command fresh, done declares the task finished by
    // hand — and all fall through to 'user'.
    ['/api/jobs/:id/follow-up', 'user'],
    ['/api/jobs/:id/retry', 'user'],
    // The user's rename of a task title: a person's action.
    ['/api/jobs/:id/title', 'user'],
    // The owner binds a connection of their own to the thread: a person's action, never a worker's.
    ['/api/jobs/:id/connections', 'user'],
    // The same owner declines a provider the thread asked for; the runner's own ask is a worker route.
    ['/api/jobs/:id/requirements/:provider/dismiss', 'user'],
    ['/api/jobs/:id/requirements', 'worker'],
    ['/api/jobs/:id/done', 'user'],
    // Reopen is done's inverse and a person's verdict the same way: a worker
    // token un-closing tasks it never held would move audit rows for no run it owns.
    ['/api/jobs/:id/reopen', 'user'],
    // Stop and archive are person's actions too. The driver is told to stop through the
    // heartbeat it already holds, never through a stop route of its own; and a worker token
    // archiving threads it never held would hide task history from its owner.
    ['/api/jobs/:id/stop', 'user'],
    ['/api/jobs/:id/archive', 'user'],
    ['/api/jobs/:id/unarchive', 'user'],
    // Both control a thread parked on a durable PR wait — person's actions on
    // the wait a worker holds no lease on, so they fall through to 'user' like the above.
    ['/api/jobs/:id/wait/cancel', 'user'],
    ['/api/jobs/:id/wait/poke', 'user'],
    ['/api/jobs/claim', 'worker'],
    // The orphan reaper's batched lease lookup: org-less like the claim, and
    // read-only — a worker token answers facts, it never moves rows.
    ['/api/jobs/leases', 'worker'],
    // The worktree-reclaim queue POST /remove feeds: the driver polls it and acks each
    // reclaim, so both ends are as worker-only as claim and complete.
    ['/api/reclaims/claim', 'worker'],
    ['/api/reclaims/:id/ack', 'worker'],
    ['/api/reclaims/:id/renew', 'worker'],
    ['/api/jobs/:id/heartbeat', 'worker'],
    ['/api/jobs/:id/session', 'worker'],
    ['/api/jobs/:id/suspend', 'worker'],
    ['/api/jobs/:id/interrupt', 'worker'],
    ['/api/jobs/:id/complete', 'worker'],
    // The staged final envelope: the same body as complete, under the same lease.
    ['/api/jobs/:id/conclusion', 'worker'],
    ['/api/jobs/:id/phase-checkpoint', 'worker'],
    ['/api/jobs/:id/phase-checkpoints', 'worker'],
    ['/api/jobs/:id/start-revision', 'worker'],
    // The gate-run record: the driver's own writes and its one read, under the lease.
    ['/api/jobs/:id/gate-run', 'worker'],
    ['/api/jobs/:id/gate-runs', 'worker'],
    // The finish-pass record: the round the driver's finish pass spent, and the rounds read back.
    ['/api/jobs/:id/finish-passes', 'worker'],
    ['/api/jobs/:id/finish-passes/read', 'worker'],
    // One row per managed PR operation, written by the driver under the lease.
    ['/api/jobs/:id/pr-operation', 'worker'],
    ['/api/jobs/:id/output', 'worker'],
    // Both are the driver's gate machinery — the state reports after each gate runs and the
    // post-sync re-read of '.bellows.yaml'. Missing from this table is what left the last run's
    // gate state unstored: under AUTH_MODE=github both fell through to 'user' and answered the
    // worker token 401, while the gates themselves ran and passed unseen.
    ['/api/jobs/:id/gates', 'worker'],
    // The agent's questions (050): the driver reports a question and expires it under
    // its lease; the member's answer is a person's act, so it falls through to 'user' — and is
    // outside the org-token allowlist.
    ['/api/jobs/:id/question', 'worker'],
    ['/api/jobs/:id/questions/:questionId/answer', 'user'],
    // A named reviewer's separate run (056): the driver's request and its read of the
    // verdict, both under the caller's lease — worker routes, never a person's or an org token's.
    ['/api/jobs/:id/review', 'worker'],
    ['/api/jobs/:id/review-read', 'worker'],
    ['/api/jobs/:id/artifact/chunk', 'worker'],
    ['/api/jobs/:id/artifact/manifest', 'worker'],
    // The restore reads: the thread's checkpoint and raw transcripts, under the live lease.
    ['/api/jobs/:id/checkpoint', 'worker'],
    ['/api/jobs/:id/checkpoint/chunk', 'worker'],
    ['/api/jobs/:id/transcripts', 'worker'],
    ['/api/jobs/:id/transcripts/chunk', 'worker'],
    // One gate run's whole output, read back under the live lease.
    ['/api/jobs/:id/gate-log', 'worker'],
    // The task's input files, fetched by the runner under the live lease.
    ['/api/jobs/:id/attachments/:attachmentId/content', 'worker'],
    // A task's pinned skill bundles, fetched by the runner under the live lease.
    ['/api/jobs/:id/skills/:versionId/content', 'worker'],
    // The thread read is a person's again: it carries commands, output and session ids of the
    // WHOLE thread, and a worker token on it could read the audit trail of jobs it never held.
    // The driver's one use for it (the worktree-reclaim terminality) rides the
    // lease-guarded complete response as 'threadDone' instead.
    ['/api/jobs/:id/thread', 'user'],
    ['/api/replays', 'user'],
    ['/api/replays/:id', 'user'],
    ['/api/replays/:id/bundle', 'user'],
    ['/api/replays/:id/verdicts', 'user'],
    // The person-side read of a run: its activity. A worker token reading it would be the
    // thread-read hole again, one route over.
    ['/api/jobs/:id/activity', 'user'],
    ['/api/jobs/:id/artifacts', 'user'],
    ['/api/jobs/:id/artifacts/read', 'user'],
    // The Jira proxy is gone: nothing under /connectors/ takes the attempt pair any more, so the path is an
    // unmatched person-side URL like any other and answers 404 unauthenticated-or-not.
    ['/api/jobs/:id/connectors/jira/rest/api/3/myself', 'user'],
    // The runner's GitHub credential routes are gone (the gateway holds the token): both paths are unmatched person-side URLs.
    ['/api/jobs/:id/credentials/github', 'user'],
    ['/api/jobs/:id/credentials/github/revoke', 'user'],
    // The runner seam: the helper's connection list and its durable operation receipts, the same class.
    ['/api/jobs/:id/credentials/connections', 'connector'],
    ['/api/jobs/:id/operations', 'connector'],
    ['/api/jobs/:id/operations/:receiptId', 'connector'],
    // The agent's own title write: the attempt pair alone, the same class.
    ['/api/jobs/:id/agent-title', 'connector'],
    // A member's own uploads: a person's act, so 'user' (an organization token is refused).
    ['/api/attachments', 'user'],
    ['/api/attachments/limits', 'user'],
    ['/api/attachments/upload-requests', 'user'],
    ['/api/attachments/upload-requests/:id', 'user'],
    // The capability in the path IS the credential (docs/auth.md); the route resolves it itself.
    ['/api/attachments/uploads/:capability', 'open'],
    ['/api/attachments/:id', 'user'],
    ['/api/attachments/:id/content', 'user'],
    // Managing connections is a person's settings act; it falls through to 'user'.
    ['/api/connections', 'user'],
    ['/api/connections/:id', 'user'],
    ['/api/connections/organization', 'user'],
    ['/api/connections/organization/:id', 'user'],
    // Starting and finishing an outbound OAuth connect is a person's act in their own browser session.
    ['/api/integrations', 'user'],
    ['/api/integrations/catalog', 'user'],
    ['/api/integrations/:provider/authorizations', 'user'],
    ['/api/integrations/:provider/callback', 'user'],
    ['/api/otlp/v1/logs', 'ingest'],
    // a member reads their org's plan; the commerce service's push has its own credential class,
    // and the anchored pattern gives nothing else under /api/commerce that class.
    ['/api/commerce', 'user'],
    ['/api/commerce/orgs/:orgId/plan', 'commerce'],
    ['/api/commerce/orgs/:orgId/plan/x', 'user'],
    ['/api/commerce/orgs/:orgId', 'user'],
    // the MCP endpoint answers to its own gate (Origin/Host, then an audience-bound mat_), anchored to the one path.
    ['/api/mcp', 'mcp'],
    ['/api/mcp/x', 'user'],
    // The OAuth authorization server: the public endpoints are open, the consent routes are the cookie session.
    ['/.well-known/oauth-protected-resource', 'open'],
    ['/.well-known/oauth-protected-resource/api/mcp', 'open'],
    ['/.well-known/oauth-authorization-server', 'open'],
    ['/api/oauth/authorize', 'open'],
    ['/api/oauth/authorize/resume', 'open'],
    ['/api/oauth/token', 'open'],
    ['/api/oauth/revoke', 'open'],
    ['/api/oauth/register', 'open'],
    ['/api/oauth/register/x', 'user'],
    ['/api/oauth/consent/:id', 'user'],
    ['/api/oauth/consent/approve', 'user'],
    ['/api/oauth/consent/deny', 'user'],
    ['/api/oauth/grants', 'user'],
    ['/api/oauth/grants/:id/revoke', 'user'],
    ['/api/oauth/authorize/x', 'user'],
    // The branch write stopped being an ingest-token route on purpose (CWE-862): the report's
    // repo must never choose the org it lands in, so the credential does. Its own requirement,
    // between worker and ingest — the pair is the attempt's, the bearer a member's.
    ['/api/sessions/branch', 'branch'],
    // Both fall through to 'user' rather than being listed anywhere, which is the point: the
    // default is the safe one, so a new route is walled unless somebody deliberately opens it.
    ['/api/repos', 'user'],
    ['/api/repos/:owner/:name/branches', 'user'],
    ['/api/repos/:owner/:name/skills', 'user'],
    ['/api/skills', 'user'],
    ['/api/skills/builtin/:name', 'user'],
    ['/api/agents', 'user'],
    ['/api/agents/:id', 'user'],
    ['/api/agents/:id/connections', 'user'],
    ['/api/agents/:id/connections/:connectionId', 'user'],
    ['/api/agents/:id/invoke', 'user'],
    ['/api/agents/:id/invocations', 'user'],
    ['/api/agents/:id/invocations/:invocationId', 'user'],
    ['/api/agents/:id/tokens', 'user'],
    ['/api/agents/:id/tokens/:tokenId/revoke', 'user'],
    ['/api/agents/:id/triggers', 'user'],
    ['/api/agents/:id/triggers/:triggerId', 'user'],
    // Access-token management: a person's settings act, so session cookie or personal bearer —
    // never a worker token, and an org token is 403'd by the hook (not on its allowlist).
    ['/api/tokens', 'user'],
    ['/api/tokens/org', 'user'],
    ['/api/tokens/:id/revoke', 'user'],
    // The member's own onboarding progress: a person's act, session cookie or personal bearer.
    ['/api/onboarding/setup', 'user'],
    ['/api/onboarding/setup/complete', 'user'],
    // Checking a provider key the member pasted: a person's act in their own session.
    ['/api/provider-connections/verify', 'user'],
    // The provider setup command: a person's act, the org scope's admin check in the handler.
    ['/api/provider-connections/setup', 'user'],
    // Provider connections: the named model-provider credentials, the org writes admin-gated in the handler.
    ['/api/provider-connections', 'user'],
    ['/api/provider-connections/:id', 'user'],
    ['/api/provider-connections/:id/models', 'user'],
    ['/api/provider-connections/:id/deactivation', 'user'],
    ['/api/provider-connections/:id/move-and-remove', 'user'],
    ['/api/provider-connections/:id/verify', 'user'],
    // Batches are a person's: no batch path is a worker route or on the organization-token allowlist.
    ...BATCH_PATHS.map(
        ([, path]) => [path.replace(JOB_ID, ':id').replace('/tasks/a/', '/tasks/:key/'), 'user'] as [string, string]
    ),
    // The person routes, as registered patterns (the concrete PERSON_ROUTES paths below drive inject).
    ...[
        '/api/tokens/org/:id/revoke',
        '/api/workflows/:id',
        '/api/agent-default',
        '/api/agent-default/org',
        '/api/agent-default/personal',
        '/api/env/org',
        '/api/env/repo',
        '/api/env/org/vars',
        '/api/env/org/vars/:name',
        '/api/env/workspace/vars/:name',
        '/api/workspace/executors/default',
        '/api/workspace/executors/:id',
        '/api/workspace/executors/:id/suspension',
        '/api/workspace/executors/names',
        '/api/org/executors/default',
        '/api/org/executors/:id',
        '/api/org/executors/:id/suspension',
        '/api/org/executors/:id/scope',
        '/api/org/skills',
        '/api/org/skills/:id',
        '/api/org/skills/:id/versions',
        '/api/org/skills/:id/zip',
        '/api/org/skills/:id/enabled',
        '/api/org/skills/builtin/:name/enabled',
        '/api/workspace/skills',
        '/api/workspace/skills/:id',
        '/api/workspace/skills/:id/versions',
        '/api/workspace/skills/:id/zip',
        '/api/workspace/skills/:id/enabled',
        '/api/workspace/skills/:id/scope',
        '/api/workspace/notification-subscriptions/:id',
        '/api/workspace/notification-subscriptions/:id/test',
        '/api/org/notification-subscriptions/:id',
        '/api/org/notification-subscriptions/:id/test',
        '/api/org/members/:userId/role',
        '/api/org/members/:userId',
        '/api/org/members/removed',
        '/api/org/members/removed/:userId',
        '/api/org/members/invitations',
        '/api/org/export',
        '/api/org/retention',
        '/api/audit',
        '/api/operator/orgs',
        '/api/operator/orgs/:id',
        '/api/operator/orgs/:id/suspend',
        '/api/operator/orgs/:id/refuse',
        '/api/operator/orgs/:id/activate',
        '/api/operator/orgs/:id/delete',
        '/api/operator/driver-credentials',
        '/api/operator/driver-credentials/:id/revoke',
        '/api/operator/driver-credentials/:id/rotate',
    ].map((path) => [path, 'user'] as [string, string]),
    ['/api/otlp/v1/metrics', 'ingest'],
    ...[...new Set(PERSON_ROUTES.map(([, path]) => path))].map((path) => [path, 'user'] as [string, string]),
];

describe('the route table', () => {
    it.each(ROUTE_TABLE)('classifies %s as %s', (path, expected) => {
        expect(requirementFor(path)).toBe(expected);
    });

    // The table is hand-written beside the regex, which is how gates and artifact each slipped
    // through: a worker-shaped handler, absent from both, failing quietly
    // because its caller treats the answer as best-effort. Every route the job board registers
    // must be a decision recorded above.
    it('has a row for every route the full app registers', async () => {
        // Fastify announces every instance it creates on a diagnostics channel, whichever module copy built it, so
        // the route table is read without mocking `fastify` (a mock cannot reach an `app.ts` another file already bound).
        const registered = { urls: [] as string[], routes: [] as { method: string; url: string }[] };
        const watchInstance = (message: unknown) => {
            (message as { fastify: FastifyInstance }).fastify.addHook('onRoute', (route) => {
                registered.urls.push(route.url);
                for (const method of [route.method].flat()) registered.routes.push({ method, url: route.url });
            });
        };
        const store = memoryAuthStore();
        const config = testConfig({
            auth: githubAuth(),
            webRoot: tmpdir(),
            // The OAuth and MCP routes exist only with MCP on; their rows must be live too.
            mcp: { enabled: true, resource: 'https://board.example.test/api/mcp', trustedOrigins: [] },
            commerce: { enabled: true, url: 'https://commerce.example/', token: 'commerce-token-0123456789abcdef-xyz' },
        });
        subscribe('fastify.initialization', watchInstance);
        let app: FastifyInstance;
        try {
            app = track(
                await buildApp({
                    config,
                    orgs: staticRegistry({ config, telemetry: stubTelemetryClient() }),
                    store: telemetryStoreStub(),
                    auth: store,
                    oauth: {} as OAuthStore,
                    uploadCapabilities: memoryUploadCapabilities().store,
                    commercePlanWriter: { put: async () => ({ verdict: 'stored' }) },
                    providerKeys: { verify: async () => ({ ok: true }) },
                    // The runner credential routes exist exactly when their per-call check does.
                    attemptOfLease: async () => ({ ok: false, pending: false }),
                    pairMatches: async () => ({ ok: false, pending: false }),
                    integrations: {
                        flowOf: () => ({
                            startAuthorization: async () => ({
                                ok: false as const,
                                reason: 'unknown-provider' as const,
                            }),
                            completeAuthorization: async () => ({
                                ok: false as const,
                                returnTo: '/',
                                failure: 'state-mismatch' as const,
                            }),
                            recoverAuthorization: async () => 'idle' as const,
                        }),
                        resolverOf: () => ({
                            resolveCredential: async () => ({
                                ok: false as const,
                                outcome: { outcome: 'forbidden' as const, reason: 'principal-mismatch' as const },
                            }),
                        }),
                    },
                })
            );
        } finally {
            unsubscribe('fastify.initialization', watchInstance);
        }
        await app.ready();
        const patterns = new Set(registered.urls);
        const tabled = new Set(ROUTE_TABLE.map(([path]) => path));
        // A document route (the static handler's wildcard, the SPA root) is open on purpose.
        const documents = new Set(['/', '/*']);
        const missing = [...patterns].filter((pattern) => !tabled.has(pattern) && !documents.has(pattern));
        expect(patterns.size).toBeGreaterThan(0);
        expect(missing).toEqual([]);
        // Every worker and connector pattern names its row `:id`, which the hook reads from the router's params.
        const rowed = [...patterns].filter(
            (p) => ['worker', 'connector'].includes(requirementFor(p)) && /:\w+/.test(p)
        );
        expect(rowed.filter((p) => !/^\/api\/(jobs|reclaims)\/:id(\/|$)/.test(p))).toEqual([]);

        // Every human route is classified for a scoped caller (route-class.ts), one row per method and pattern, and no
        // row outlives its route. Fastify's auto-created HEAD rides its GET row.
        const human = registered.routes.filter((r) => r.method !== 'HEAD' && requirementFor(r.url) === 'user');
        expect(human.length).toBeGreaterThan(0);
        expect(human.filter((r) => classOf(r.method, r.url) === undefined)).toEqual([]);
        const live = new Set(registered.routes.map((r) => `${r.method} ${r.url}`));
        expect(ROUTE_CLASSES.filter(([m, p]) => !live.has(`${m} ${p}`))).toEqual([]);
    });
});

describe('with github auth configured', () => {
    it('answers /api/health with no credential at all', async () => {
        const server = await build(githubAuth(), memoryAuthStore());
        const response = await server.inject({ method: 'GET', url: '/api/health' });
        expect(response.statusCode).toBe(HTTP_OK);
    });

    it('answers /api/version with the packaged version and no credential at all', async () => {
        const server = await build(githubAuth(), memoryAuthStore());
        const response = await server.inject({ method: 'GET', url: '/api/version' });
        expect(response.statusCode).toBe(HTTP_OK);
        expect(response.json()).toEqual({ version: readVersion() });
    });

    it('401s the dashboard for an anonymous caller', async () => {
        const server = await build(githubAuth(), memoryAuthStore());
        const response = await server.inject({ method: 'GET', url: '/api/stats?range=all' });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
        expect(response.json().code).toBe('UNAUTHENTICATED');
    });

    it('401s POST /api/jobs, which is the whole reason this exists', async () => {
        const server = await build(githubAuth(), memoryAuthStore());
        const response = await server.inject({
            method: 'POST',
            url: '/api/jobs',
            payload: { command: 'rm -rf /' },
        });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('lets a signed-in member queue a job', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const caller = store.seedMember(ORG, 'octocat');
        const cookie = await signedIn(store, caller);

        const response = await server.inject({
            method: 'POST',
            url: '/api/jobs',
            payload: { command: 'echo hi', repo: 'acme/web' },
            headers: { cookie },
        });

        expect(response.statusCode).toBe(HTTP_CREATED);
    });

    it('stops honouring a session the moment its membership is removed', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const caller = store.seedMember(ORG, 'octocat');
        const cookie = await signedIn(store, caller);
        expect((await server.inject({ method: 'GET', url: '/api/jobs', headers: { cookie } })).statusCode).toBe(
            HTTP_OK
        );

        // Nothing in production deletes a membership except the sign-in propagation (GitHub no
        // longer reporting an installation) — which is exactly what this stands in for.
        store.removeMembership(ORG, caller.user.id);

        // The next request, not the next fortnight. This immediacy is why sessions are rows.
        const response = await server.inject({ method: 'GET', url: '/api/jobs', headers: { cookie } });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('refuses a forged cookie', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const response = await server.inject({
            method: 'GET',
            url: '/api/jobs',
            headers: { cookie: `${SESSION_COOKIE}=made-up.signature` },
        });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });
});

describe('the two credentials are disjoint: claim and job-scoped routes', () => {
    it('refuses a session cookie on the claim route spelled with percent-encoding', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const caller = store.seedMember(ORG, 'octocat', 'admin');
        const cookie = await signedIn(store, caller);
        for (const url of ['/api/jobs/cl%61im', '/api/%6Aobs/claim', '/api/jobs/%63laim']) {
            const response = await server.inject({
                method: 'POST',
                url,
                payload: { worker: 'w', leaseSeconds: 60 },
                headers: { cookie },
            });
            expect(response.statusCode, url).toBe(HTTP_UNAUTHORIZED);
        }
    });

    it('refuses a session cookie on the claim route', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const caller = store.seedMember(ORG, 'octocat', 'admin');
        const cookie = await signedIn(store, caller);

        const response = await server.inject({
            method: 'POST',
            url: '/api/jobs/claim',
            payload: { worker: 'driver-1' },
            headers: { cookie },
        });

        // Even an admin. A member holding a lease is a member able to take work away from the
        // driver that is running it.
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('accepts a pool driver credential on the claim route', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);

        const response = await server.inject({
            method: 'POST',
            url: '/api/jobs/claim',
            payload: { worker: 'driver-1' },
            headers: { authorization: `Bearer ${WORKER_TOKEN}` },
        });

        // No org binding and no token row: the secret IS the driver credential, and the claim is
        // offered every org's queue.
        expect(response.statusCode).toBe(HTTP_OK);
    });

    const ASK = {
        leaseToken: LEASE,
        questionId: 'toolu_01',
        questions: [
            {
                question: 'Which?',
                header: 'Pick',
                multiSelect: false,
                options: [{ label: 'A' }, { label: 'B' }],
            },
        ],
    };

    // The worker token reaches the question report route the driver owns; the answer is a
    // person's, so the same credential is refused on it.
    it('accepts a pool driver credential on the question report only', async () => {
        const server = await build(githubAuth(), memoryAuthStore());
        const worker = { authorization: `Bearer ${WORKER_TOKEN}` };

        const ask = await server.inject({
            method: 'POST',
            url: `/api/jobs/${JOB_ID}/question`,
            payload: ASK,
            headers: worker,
        });
        const answer = await server.inject({
            method: 'POST',
            url: `/api/jobs/${JOB_ID}/questions/toolu_01/answer`,
            payload: { answers: { 'Which?': 'A' } },
            headers: worker,
        });

        // The stub's lease verdicts are irrelevant: what matters is the credential got through.
        expect(ask.statusCode).not.toBe(HTTP_UNAUTHORIZED);
        expect(answer.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('refuses a session cookie on the question report', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const cookie = await signedIn(store, store.seedMember(ORG, 'octocat', 'admin'));

        const response = await server.inject({
            method: 'POST',
            url: `/api/jobs/${JOB_ID}/question`,
            payload: ASK,
            headers: { cookie },
        });

        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('lets a signed-in member answer, and refuses an organization token', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const cookie = await signedIn(store, store.seedMember(ORG, 'octocat'));
        const url = `/api/jobs/${JOB_ID}/questions/toolu_01/answer`;
        const payload = { answers: { 'Which?': 'A' } };

        const member = await server.inject({ method: 'POST', url, payload, headers: { cookie } });
        const orgToken = await server.inject({
            method: 'POST',
            url,
            payload,
            headers: { authorization: `Bearer ${store.seedAccessToken(ORG, 'org')}` },
        });

        // The stub answers a closed question: reaching the handler is the assertion.
        expect(member.statusCode).toBe(HTTP_CONFLICT);
        expect(orgToken.statusCode).toBe(HTTP_FORBIDDEN);
    });

    it("404s a member of another org on the first org's question", async () => {
        const otherOrg = 'other-org';
        const store = memoryAuthStore();
        const config = testConfig({ auth: githubAuth() });
        const board = (jobs: JobStore) => staticRegistry({ config, jobs, telemetry: stubTelemetryClient() });
        // Each org's store only knows its own rows: the other org's holds no such question.
        const boards = new Map([
            [ORG, board(jobStub())],
            [otherOrg, board(jobStub({ answerQuestion: async () => ({ result: 'unknown' }) }))],
        ]);
        const app = await buildApp({
            config,
            orgs: {
                for: async (orgId) => {
                    const runtime = await boards.get(orgId)?.for(orgId);
                    return runtime ? { ...runtime, orgId } : null;
                },
                list: async () => [...boards.keys()].map((id) => ({ id, name: id, installationId: null })),
                warmAll: async () => {},
                reconcileBatches: async () => {},
                observeBatchPrs: async () => {},
                followPrs: async () => {},
            },
            store: telemetryStoreStub(),
            auth: store,
        });
        track(app);
        const cookie = await signedIn(store, store.seedMember(otherOrg, 'mallory'));

        const response = await app.inject({
            method: 'POST',
            url: `/api/jobs/${JOB_ID}/questions/toolu_01/answer`,
            payload: { answers: { 'Which?': 'A' } },
            headers: { cookie },
        });

        expect(response.statusCode).toBe(HTTP_NOT_FOUND);
    });

    it('resolves a job-scoped worker call from the row its URL names', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);

        const response = await server.inject({
            method: 'POST',
            url: `/api/jobs/${JOB_ID}/heartbeat`,
            payload: { leaseToken: LEASE },
            headers: { authorization: `Bearer ${WORKER_TOKEN}` },
        });

        expect(response.statusCode).toBe(HTTP_OK);
    });

    it('404s a job-scoped worker call whose job does not exist', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);

        const response = await server.inject({
            method: 'POST',
            url: '/api/jobs/99999999-9999-4999-8999-999999999999/heartbeat',
            payload: { leaseToken: LEASE },
            headers: { authorization: `Bearer ${WORKER_TOKEN}` },
        });

        // Authenticated (the secret matched) but routed nowhere: the org read from the row is
        // the only honest answer, and there is no row.
        expect(response.statusCode).toBe(HTTP_NOT_FOUND);
    });

    it('404s a job-scoped worker call whose id is not a uuid', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store, undefined, { orgsFor: [ORG] });

        const response = await server.inject({
            method: 'POST',
            url: '/api/jobs/not-a-uuid/heartbeat',
            payload: { leaseToken: LEASE },
            headers: { authorization: `Bearer ${WORKER_TOKEN}` },
        });

        // A malformed id names no row either. Letting it through with a null org hands the
        // route's storeOf() an org that does not exist, and the driver reads a 503
        // JOBS_UNAVAILABLE where the route's own id validation should have spoken.
        expect(response.statusCode).toBe(HTTP_NOT_FOUND);
    });

    it('404s a reclaim ack whose id is not a uuid', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store, undefined, { orgsFor: [ORG] });

        const response = await server.inject({
            method: 'POST',
            url: '/api/reclaims/not-a-uuid/ack',
            payload: { worker: 'driver-1' },
            headers: { authorization: `Bearer ${WORKER_TOKEN}` },
        });

        expect(response.statusCode).toBe(HTTP_NOT_FOUND);
    });
});

describe('the two credentials are disjoint: cross-credential refusals', () => {
    it('refuses the worker secret on a human route', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);

        const response = await server.inject({
            method: 'POST',
            url: '/api/jobs',
            payload: { command: 'echo hi' },
            headers: { authorization: `Bearer ${WORKER_TOKEN}` },
        });

        // A job queued by the driver would have no author, silently breaking the audit trail.
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('keeps the thread read session-only, in both directions', async () => {
        // The SPA renders the task detail page with a session cookie — that has to keep working.
        const sessionStore = memoryAuthStore();
        const sessionServer = await build(githubAuth(), sessionStore);
        const caller = sessionStore.seedMember(ORG, 'octocat');
        const cookie = await signedIn(sessionStore, caller);
        expect(
            (
                await sessionServer.inject({
                    method: 'GET',
                    url: `/api/jobs/${JOB_ID}/thread`,
                    headers: { cookie },
                })
            ).statusCode
        ).toBe(HTTP_OK);

        // The worker secret on the full thread read would let the driver read commands, output
        // and session ids of jobs it never held a lease on — the thread is audit data, and the
        // driver's only need from it (the reclaim terminality) rides the complete response.
        const tokenServer = await build(githubAuth(), memoryAuthStore());
        expect(
            (
                await tokenServer.inject({
                    method: 'GET',
                    url: `/api/jobs/${JOB_ID}/thread`,
                    headers: { authorization: `Bearer ${WORKER_TOKEN}` },
                })
            ).statusCode
        ).toBe(HTTP_UNAUTHORIZED);
    });

    it("refuses the worker secret on the single-job read, which stays a person's", async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);

        const response = await server.inject({
            method: 'GET',
            url: `/api/jobs/${JOB_ID}`,
            headers: { authorization: `Bearer ${WORKER_TOKEN}` },
        });

        // The job row — command, output, verdict — is a person's view of their audit trail; a
        // worker secret reaching it would make a member's session no stronger than any leaked one.
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('refuses a wrong secret', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);

        const response = await server.inject({
            method: 'POST',
            url: '/api/jobs/claim',
            payload: { worker: 'driver-1' },
            headers: { authorization: 'Bearer fwt_a-token-from-another-deployment' },
        });

        // There is no row to be revoked: the secret simply matches or it does not. A deployment
        // rotates by changing the value on both sides.
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });
});

describe('the batch routes are a person’s', () => {
    it('has a row for every route the batch routes register', async () => {
        const batches = Fastify();
        const registered = new Set<string>();
        batches.addHook('onRoute', (route) => {
            // Fastify auto-registers HEAD beside each GET; the table lists the routes themselves.
            if (route.method === 'HEAD') return;
            registered.add(`${route.method} ${route.url.replace(':id', JOB_ID).replace(':key', 'a')}`);
        });
        await batches.register(batchRoutes({ orgs: {} as OrgRegistry, enabled: true }));
        await batches.ready();
        await batches.close();

        const tabled = BATCH_PATHS.map(([method, path]) => `${method} ${path}`);
        expect([...registered].sort()).toEqual([...tabled].sort());
    });

    it.each(BATCH_PATHS)('%s %s refuses the worker token', async (method, url) => {
        const server = await build(githubAuth(), memoryAuthStore());
        const response = await server.inject({
            method: method as 'GET',
            url,
            ...(method === 'GET' ? {} : { payload: {} }),
            headers: { authorization: `Bearer ${WORKER_TOKEN}` },
        });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it.each(BATCH_PATHS)('%s %s refuses an organization token with 403', async (method, url) => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const response = await server.inject({
            method: method as 'GET',
            url,
            ...(method === 'GET' ? {} : { payload: {} }),
            headers: { authorization: `Bearer ${store.seedAccessToken(ORG, 'org')}` },
        });
        expect(response.statusCode).toBe(HTTP_FORBIDDEN);
        expect(response.json().code).toBe('FORBIDDEN');
    });

    it.each(BATCH_PATHS)('%s %s refuses a request with no credential', async (method, url) => {
        const server = await build(githubAuth(), memoryAuthStore());
        const response = await server.inject({
            method: method as 'GET',
            url,
            ...(method === 'GET' ? {} : { payload: {} }),
        });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('lets a signed-in member through the wall', async () => {
        const store = memoryAuthStore();
        const config = testConfig({ auth: githubAuth(), batches: { enabled: true } });
        const server = track(
            await buildApp({
                config,
                orgs: staticRegistry({ config, telemetry: stubTelemetryClient() }),
                store: telemetryStoreStub(),
                auth: store,
            })
        );
        const cookie = await signedIn(store, store.seedMember(ORG, 'octocat'));
        const response = await server.inject({ method: 'GET', url: '/api/batches', headers: { cookie } });
        // No batch store behind this registry, so the route's own 503: it got past the hook.
        expect(response.statusCode).toBe(HTTP_SERVICE_UNAVAILABLE);
    });
});

describe('the person routes need a session', () => {
    it.each(PERSON_ROUTES)('%s %s refuses a request with no credential', async (method, url) => {
        const server = await build(githubAuth(), memoryAuthStore());
        const response = await server.inject({
            method: method as 'GET',
            url,
            ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }),
        });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
        expect(response.json().code).toBe('UNAUTHENTICATED');
    });

    it.each(PERSON_ROUTES)('%s %s refuses the worker token', async (method, url) => {
        const server = await build(githubAuth(), memoryAuthStore());
        const response = await server.inject({
            method: method as 'GET',
            url,
            ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }),
            headers: { authorization: `Bearer ${WORKER_TOKEN}` },
        });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
        expect(response.json().code).toBe('UNAUTHENTICATED');
    });
});

describe('telemetry ingest needs the attempt’s ingest credential in github mode', () => {
    const credential = { 'x-factory-job-id': JOB_ID, 'x-factory-ingest-token': INGEST };
    const exportTo = (url: string, headers: Record<string, string> = {}) => ({
        method: 'POST' as const,
        url,
        payload: url.endsWith('/metrics') ? { resourceMetrics: [] } : { resourceLogs: [] },
        headers,
    });

    // No shared deployment secret any more: every export names the attempt it came from, so the
    // org a point lands in is the attempt's, never whatever a caller on the collector's port claims.
    it.each(['/api/otlp/v1/metrics', '/api/otlp/v1/logs'])('refuses %s with no credential', async (url) => {
        const server = await build(githubAuth(), memoryAuthStore());
        const response = await server.inject(exportTo(url));
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
        expect(response.json().code).toBe('UNAUTHENTICATED');
    });

    it.each(['/api/otlp/v1/metrics', '/api/otlp/v1/logs'])(
        'accepts %s under the attempt’s job id + ingest token',
        async (url) => {
            const server = await build(githubAuth(), memoryAuthStore());
            const response = await server.inject(exportTo(url, credential));
            expect(response.statusCode).toBe(HTTP_OK);
        }
    );

    // A present credential that does not resolve is final: it never falls through to a bearer
    // standing behind it, the rule the branch pair and a failed bearer already follow.
    it('refuses a wrong ingest token, even with a valid personal token behind it', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const caller = store.seedMember(ORG, 'octocat');
        const token = store.seedAccessToken(ORG, 'personal', { userId: caller.user.id });
        const response = await server.inject(
            exportTo('/api/otlp/v1/metrics', {
                'x-factory-job-id': JOB_ID,
                'x-factory-ingest-token': LEASE,
                authorization: `Bearer ${token}`,
            })
        );
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('refuses a malformed credential without a lookup', async () => {
        const looked: string[] = [];
        const server = await build(githubAuth(), memoryAuthStore(), undefined, {
            orgOfIngest: async (jobId) => {
                looked.push(jobId);
                return ORG;
            },
        });
        const response = await server.inject(
            exportTo('/api/otlp/v1/metrics', { 'x-factory-job-id': 'not-a-uuid', 'x-factory-ingest-token': INGEST })
        );
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
        expect(looked).toEqual([]);
    });

    // An unconfirmed read is never a verdict: a lookup that failed answers 503, which the
    // collector retries, never a 401 (dropped for good) and never a 200 (accepted, then lost).
    it('answers 503 when the credential lookup fails', async () => {
        const server = await build(githubAuth(), memoryAuthStore(), undefined, {
            orgOfIngest: async () => {
                throw storeOutage();
            },
        });
        const response = await server.inject(exportTo('/api/otlp/v1/metrics', credential));
        expect(response.statusCode).toBe(HTTP_SERVICE_UNAVAILABLE);
    });

    it('accepts a member’s personal access token — the laptop exporter’s credential', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const caller = store.seedMember(ORG, 'octocat');
        const token = store.seedAccessToken(ORG, 'personal', { userId: caller.user.id });
        const response = await server.inject(exportTo('/api/otlp/v1/metrics', { authorization: `Bearer ${token}` }));
        expect(response.statusCode).toBe(HTTP_OK);
    });

    it('403s an organization token — ingest is a write', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const token = store.seedAccessToken(ORG, 'org');
        const response = await server.inject(exportTo('/api/otlp/v1/metrics', { authorization: `Bearer ${token}` }));
        expect(response.statusCode).toBe(HTTP_FORBIDDEN);
    });

    // The ingest token is the export's credential only: the branch write keeps the attempt's
    // job id + lease token pair, which the reporter re-reads from the supervisor on every call.
    it('does not authorize a branch write', async () => {
        const server = await build(githubAuth(), memoryAuthStore());
        const response = await server.inject({
            method: 'POST',
            url: '/api/sessions/branch',
            payload: { agent: 'claude', sessionId: 'abc', repo: 'a/b', branch: 'dev', at: '2026-08-21T10:40:00Z' },
            headers: credential,
        });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('stays open under AUTH_MODE none, like every other route in it', async () => {
        const store = memoryAuthStore();
        store.seedLocalUser('default');
        const server = await build({ mode: 'none' }, store);
        const response = await server.inject(exportTo('/api/otlp/v1/metrics'));
        expect(response.statusCode).toBe(HTTP_OK);
    });
});

describe('the branch route needs an org-bound credential in github mode', () => {
    const report = { agent: 'claude', sessionId: 'abc', repo: 'a/b', branch: 'dev', at: '2026-08-21T10:40:00Z' };

    // The runner's reporter presents the attempt it runs for — the job it claimed and that
    // attempt's lease token — and the server's verifier answers the org the pair belongs to.
    // A failed pair is a 401 with no fall-through: a caller presenting a credential that does
    // not resolve must not be able to ride a weaker one standing behind it, the same rule a
    // failed bearer gets on the person routes.
    it('resolves the org from the attempt’s job id + lease token pair', async () => {
        const server = await build(githubAuth(), memoryAuthStore());
        const response = await server.inject({
            method: 'POST',
            url: '/api/sessions/branch',
            payload: report,
            headers: { 'x-factory-job-id': JOB_ID, 'x-factory-job-lease-token': LEASE },
        });
        expect(response.statusCode).toBe(HTTP_ACCEPTED);
    });

    it('401s a pair that does not resolve, even with a bearer behind it', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const caller = store.seedMember(ORG, 'octocat');
        const token = store.seedAccessToken(ORG, 'personal', { userId: caller.user.id });
        const response = await server.inject({
            method: 'POST',
            url: '/api/sessions/branch',
            payload: report,
            headers: {
                'x-factory-job-id': JOB_ID,
                'x-factory-job-lease-token': '99999999-9999-4999-8999-999999999999',
                authorization: `Bearer ${token}`,
            },
        });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
        expect(response.json().code).toBe('UNAUTHENTICATED');
    });

    // postgres refuses to cast a non-uuid string, so a malformed header must never reach the resolver:
    // it is the same 401 a pair that does not resolve gets, answered without touching the store.
    it.each([
        ['job id', 'not-a-uuid', LEASE],
        ['lease token', JOB_ID, "x' or '1'='1"],
    ])('401s a malformed %s without calling the resolver', async (_name, jobId, leaseToken) => {
        const calls: string[] = [];
        const server = await build(githubAuth(), memoryAuthStore(), async (id, token) => {
            calls.push(`${id}:${token}`);
            return ORG;
        });
        const response = await server.inject({
            method: 'POST',
            url: '/api/sessions/branch',
            payload: report,
            headers: { 'x-factory-job-id': jobId, 'x-factory-job-lease-token': leaseToken },
        });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
        expect(response.json().code).toBe('UNAUTHENTICATED');
        expect(calls).toEqual([]);
    });

    it('401s a missing pair', async () => {
        const server = await build(githubAuth(), memoryAuthStore());
        const response = await server.inject({ method: 'POST', url: '/api/sessions/branch', payload: report });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('accepts a personal access token — the laptop plugin’s credential', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const caller = store.seedMember(ORG, 'octocat');
        const token = store.seedAccessToken(ORG, 'personal', { userId: caller.user.id });
        const response = await server.inject({
            method: 'POST',
            url: '/api/sessions/branch',
            payload: report,
            headers: { authorization: `Bearer ${token}` },
        });
        expect(response.statusCode).toBe(HTTP_ACCEPTED);
    });

    // 403, not 401, and deliberately so: the oat_ DID authenticate — findOrgToken resolved it —
    // and the refusal is the route needing a human-or-lease credential behind it, the exact
    // shape orgTokenAllowed already answers with on the person routes. org tokens are a
    // read-only allowlist; branch ingest is a write.
    it('403s an organization token — the read-only allowlist must not reach a write', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const token = store.seedAccessToken(ORG, 'org');
        const response = await server.inject({
            method: 'POST',
            url: '/api/sessions/branch',
            payload: report,
            headers: { authorization: `Bearer ${token}` },
        });
        expect(response.statusCode).toBe(HTTP_FORBIDDEN);
        expect(response.json().code).toBe('FORBIDDEN');
    });

    it('403s an organization token on the replay verdict write', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const token = store.seedAccessToken(ORG, 'org');
        const response = await server.inject({
            method: 'POST',
            url: `/api/replays/${randomUUID()}/verdicts`,
            payload: { verifier: 'tests', status: 'pending', summary: 'running' },
            headers: { authorization: `Bearer ${token}` },
        });
        expect(response.statusCode).toBe(HTTP_FORBIDDEN);
        expect(response.json().code).toBe('FORBIDDEN');
    });

    it('stays open in none mode, like every other route in it', async () => {
        const store = memoryAuthStore();
        store.seedLocalUser('default');
        const server = await build({ mode: 'none' }, store, async () => {
            throw new Error('none mode must not consult the lease');
        });
        const response = await server.inject({ method: 'POST', url: '/api/sessions/branch', payload: report });
        expect(response.statusCode).toBe(HTTP_ACCEPTED);
    });
});

describe('AUTH_MODE=none', () => {
    it('runs the auth path and attributes requests to the stand-in account', async () => {
        /*
         * The mode still resolves a caller rather than skipping the hook. That is what keeps one
         * code path downstream — and what keeps created_by populated in the environment where the
         * feature is actually developed.
         */
        const store = memoryAuthStore();
        store.seedLocalUser('default');
        const server = await build({ mode: 'none' }, store);

        const response = await server.inject({
            method: 'POST',
            url: '/api/jobs',
            payload: { command: 'echo hi', repo: 'acme/web' },
        });

        expect(response.statusCode).toBe(HTTP_CREATED);
    });

    it('lets a driver claim with no token, because `none` means no credentials at all', async () => {
        /*
         * The two credentials are disjoint when there ARE credentials. Requiring a worker token
         * here would buy nothing — anyone who can reach this port can already queue a command an
         * agent runs — while breaking `npm run driver` against a local board and scripts/
         * test-jobs.sh, which drives the whole lease protocol with no credential at all.
         */
        const store = memoryAuthStore();
        store.seedLocalUser('default');
        const server = await build({ mode: 'none' }, store);

        const response = await server.inject({
            method: 'POST',
            url: '/api/jobs/claim',
            payload: { worker: 'driver-1' },
        });

        expect(response.statusCode).toBe(HTTP_OK);
    });

    it('reports the stand-in account from /api/auth/me, with nothing pretending to be GitHub data', async () => {
        /*
         * The settings page renders this caller. Its login is unrepresentable as a real GitHub
         * login and its numeric id is 0, a value GitHub never issues — so the payload must carry
         * the facts as they are and let the page decide what a stand-in looks like, rather than
         * the server inventing a displayable identity.
         */
        const store = memoryAuthStore();
        store.seedLocalUser('default');
        const server = await build({ mode: 'none' }, store);

        const response = await server.inject({ method: 'GET', url: '/api/auth/me' });

        expect(response.statusCode).toBe(HTTP_OK);
        expect(response.json()).toMatchObject({
            user: { login: '__local__', githubUserId: 0, avatarUrl: null },
            role: 'admin',
            mode: 'none',
        });
        // The API server keeps no member directory, so there is no path to report.
        expect(response.json()).not.toHaveProperty('workspacePath');
    });
});

// A pattern's params, filled with values the router accepts.
const concrete = (pattern: string): string =>
    pattern.replace(/:(\w+)/g, (_m, name: string) => (name === 'key' ? 'a' : JOB_ID));
const USER_ROUTES = ROUTE_CLASSES.map(([method, pattern, cls]) => ({ method, pattern, cls, url: concrete(pattern) }));
const inject = (server: Awaited<ReturnType<typeof build>>, method: string, url: string, extra: object = {}) =>
    server.inject({
        method: method as 'GET',
        url,
        ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }),
        ...extra,
    });

/** An OAuth store that resolves one `mat_` to the caller, bound to `resource` with `scopes`. */
const oauthFor = (caller: Caller, token: string, resource: string, scopes: readonly string[]) => ({
    findAccessToken: async (hash: Buffer) =>
        hash.equals(hashToken(token))
            ? { ...caller, scopes, clientId: 'bellows-cli', resource, familyId: 'family-1' }
            : null,
});

describe('a mat_ reaches by its audience: the API one as a fat_, the MCP one /api/mcp only', () => {
    it.each(USER_ROUTES)(
        '$method $pattern refuses an unknown mat_ with 401 and never falls through to the cookie',
        async (r) => {
            const store = memoryAuthStore();
            const server = await build(githubAuth(), store);
            const cookie = await signedIn(store, store.seedMember(ORG, 'octocat', 'admin'));
            const bare = await inject(server, r.method, r.url, { headers: { authorization: 'Bearer mat_abcdef' } });
            expect(bare.statusCode).toBe(HTTP_UNAUTHORIZED);
            // A valid session behind it must not rescue the request: that would let a rewritten header ride a session.
            const withCookie = await inject(server, r.method, r.url, {
                headers: { authorization: 'Bearer mat_abcdef', cookie },
            });
            expect(withCookie.statusCode).toBe(HTTP_UNAUTHORIZED);
            expect(withCookie.json().code).toBe('UNAUTHENTICATED');
        }
    );

    it.each(USER_ROUTES)('$method $pattern refuses an MCP-audience mat_ with 401, cookie or not', async (r) => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat', 'admin');
        const token = 'mat_mcp-audience-token';
        const oauth = oauthFor(caller, token, MCP_RESOURCE, ['factory:read', 'factory:write']);
        const server = await build(githubAuth(), store, undefined, { oauth });
        const cookie = await signedIn(store, caller);
        for (const headers of [{ authorization: `Bearer ${token}` }, { authorization: `Bearer ${token}`, cookie }]) {
            const response = await inject(server, r.method, r.url, { headers });
            expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
            expect(response.json().code).toBe('UNAUTHENTICATED');
        }
    });

    it.each(USER_ROUTES)('$method $pattern answers an API-audience mat_ exactly as its member’s fat_', async (r) => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat', 'admin');
        const token = 'mat_api-audience-token';
        const oauth = oauthFor(caller, token, API_RESOURCE, ['factory:full']);
        const server = await build(githubAuth(), store, undefined, { oauth });
        const fat = store.seedAccessToken(ORG, 'personal', { userId: caller.user.id });
        const asFat = (await inject(server, r.method, r.url, { headers: { authorization: `Bearer ${fat}` } }))
            .statusCode;
        const asMat = await inject(server, r.method, r.url, { headers: { authorization: `Bearer ${token}` } });
        // A cached read (the stats route) answers 202 cold and 200 warm: the fat_ reads again once the mat_ has.
        const again = await inject(server, r.method, r.url, { headers: { authorization: `Bearer ${fat}` } });
        // The hook never refuses it; a handler that takes the cookie session only refuses both alike.
        expect(asMat.body).not.toContain('Invalid access token');
        expect([asFat, again.statusCode]).toContain(asMat.statusCode);
    });

    it('an API-audience mat_ without factory:full is 401', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat', 'admin');
        const token = 'mat_api-audience-narrow';
        const oauth = oauthFor(caller, token, API_RESOURCE, ['factory:read', 'factory:write']);
        const server = await build(githubAuth(), store, undefined, { oauth });
        const response = await inject(server, 'GET', '/api/jobs', { headers: { authorization: `Bearer ${token}` } });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('an API-audience mat_ is accepted on the branch and OTLP routes, as a fat_ is', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat', 'admin');
        const token = 'mat_api-audience-branch';
        const server = await build(githubAuth(), store, undefined, {
            oauth: oauthFor(caller, token, API_RESOURCE, ['factory:full']),
        });
        const fat = store.seedAccessToken(ORG, 'personal', { userId: caller.user.id });
        for (const url of ['/api/sessions/branch', '/api/otlp/v1/logs']) {
            const asMat = await inject(server, 'POST', url, { headers: { authorization: `Bearer ${token}` } });
            const asFat = await inject(server, 'POST', url, { headers: { authorization: `Bearer ${fat}` } });
            expect(asMat.statusCode, url).not.toBe(HTTP_UNAUTHORIZED);
            expect(asMat.statusCode, url).toBe(asFat.statusCode);
        }
    });

    it('a mat_ lookup that throws is 503, never 401', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store, undefined, {
            oauth: {
                findAccessToken: async () => {
                    throw storeOutage();
                },
            },
        });
        const response = await inject(server, 'GET', '/api/jobs', { headers: { authorization: 'Bearer mat_x' } });
        expect(response.statusCode).toBe(HTTP_SERVICE_UNAVAILABLE);
    });

    it('no header or query parameter creates a bridged caller', async () => {
        const server = await build(githubAuth(), memoryAuthStore());
        const forged = await inject(server, 'GET', '/api/jobs?scopes=factory:read&caller=1&bridge=1', {
            headers: { 'x-factory-scopes': 'factory:read', 'x-factory-bridge': '1', 'x-factory-caller': 'octocat' },
        });
        expect(forged.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('forged scope headers cannot upgrade a read-only credential', async () => {
        const store = memoryAuthStore();
        const caller = { ...store.seedMember(ORG, 'octocat', 'admin'), scopes: ['factory:read' as const] };
        const server = await build(githubAuth(), store);
        const response = await inject(server, 'POST', '/api/jobs?scopes=factory:write', {
            Request: bridgedRequestClass(caller),
            headers: { 'x-factory-scopes': 'factory:write factory:read', 'x-factory-bridge': '1' },
        });
        expect(response.statusCode).toBe(HTTP_FORBIDDEN);
        expect(response.json().error).toBe('insufficient_scope');
    });
});

describe('an agt_ is closed everywhere no registration reaches', () => {
    it('closes every route to an agt_ that no registration reaches', async () => {
        const store = memoryAuthStore();
        const token = store.seedAgentToken(ORG, randomUUID());
        const server = await build(githubAuth(), store);
        const headers = { authorization: `Bearer ${token}` };
        for (const r of USER_ROUTES) {
            // Routes a later slice registered through allowAgentTokenRoute are exempt: they answer for their own agent.
            if (agentTokenAllowed(r.method, r.pattern)) continue;
            const response = await inject(server, r.method, r.url, { headers });
            expect(response.statusCode, `${r.method} ${r.pattern}`).toBe(HTTP_FORBIDDEN);
            expect(response.json().code, `${r.method} ${r.pattern}`).toBe('AGENT_TOKEN_FORBIDDEN');
        }
        // Open routes read no bearer, so an agt_ gains nothing there; the rest refuse it.
        const closed = ROUTE_TABLE.filter(([, requirement]) =>
            ['worker', 'connector', 'branch', 'ingest'].includes(requirement)
        );
        for (const [pattern, requirement] of closed) {
            const response = await inject(server, 'POST', concrete(pattern), { headers });
            expect([HTTP_UNAUTHORIZED, HTTP_FORBIDDEN], `${requirement} ${pattern}`).toContain(response.statusCode);
        }
    });
});

describe('an MCP token never reaches a log line', () => {
    // Redaction in this codebase is by value (core/src/integrations/redact.ts), not by pattern, so there is no mat_/mrt_
    // pattern to extend: the guarantee is that nothing logs the Authorization header, the request line or the body.
    it('a refused mat_ and a bridged request leave neither token in the request log', async () => {
        const lines: string[] = [];
        const store = memoryAuthStore();
        const app = track(
            await buildWithAuth(
                githubAuth(),
                store,
                { jobs: jobStub(), repos: staticRepoSource([{ owner: 'acme', name: 'web' }]) },
                { logger: { level: 'trace', stream: { write: (line: string) => void lines.push(line) } } }
            )
        );
        const access = 'mat_LOGPROBE-access-0123456789';
        const refresh = 'mrt_LOGPROBE-refresh-0123456789';
        await app.inject({ method: 'GET', url: '/api/jobs', headers: { authorization: `Bearer ${access}` } });
        await app.inject({
            method: 'POST',
            url: '/api/jobs',
            headers: { authorization: `Bearer ${refresh}` },
            payload: { refresh },
        });
        expect(lines.length).toBeGreaterThan(0);
        expect(lines.join('')).not.toMatch(/LOGPROBE/);
    });
});

describe('a bridged caller carries scopes the route class is checked against', () => {
    const scopedServer = async (scopes: readonly ('factory:read' | 'factory:write')[]) => {
        const store = memoryAuthStore();
        const caller = { ...store.seedMember(ORG, 'octocat', 'admin'), scopes };
        const server = await build(githubAuth(), store);
        return { server, Request: bridgedRequestClass(caller), store };
    };

    it.each(USER_ROUTES.filter((r) => r.cls === 'write'))(
        '$method $pattern: a read scope is refused 403 insufficient_scope with the challenge',
        async (r) => {
            const { server, Request } = await scopedServer(['factory:read']);
            const response = await inject(server, r.method, r.url, { Request });
            expect(response.statusCode).toBe(HTTP_FORBIDDEN);
            expect(response.json().error).toBe('insufficient_scope');
            expect(response.json().code).not.toBe('INTEGRATION_REQUIRED');
            expect(response.headers['www-authenticate']).toMatch(/^Bearer .*error="insufficient_scope"/);
            expect(response.headers['www-authenticate']).toContain('scope="factory:write"');
        }
    );

    it.each(USER_ROUTES.filter((r) => r.cls === 'none'))(
        '$method $pattern is never reachable by an MCP grant, whatever its scopes',
        async (r) => {
            const { server, Request } = await scopedServer(['factory:read', 'factory:write']);
            const response = await inject(server, r.method, r.url, { Request });
            expect(response.statusCode).toBe(HTTP_FORBIDDEN);
            expect(response.json().error).toBe('forbidden');
            expect(response.headers['www-authenticate']).toBeUndefined();
        }
    );

    it('the none class holds exactly the credential, secret, connection and org-admin routes', () => {
        const none = USER_ROUTES.filter((r) => r.cls === 'none').map((r) => `${r.method} ${r.pattern}`);
        expect(
            none.filter((k) => /\/api\/(tokens|integrations\/:provider|connections)|\/connections$/.test(k))
        ).not.toEqual([]);
        for (const mustBeNone of [
            'POST /api/tokens',
            'POST /api/tokens/org',
            'POST /api/integrations/:provider/authorizations',
            'GET /api/integrations/:provider/callback',
            'PUT /api/env/org',
            'PUT /api/env/org/vars',
            'PUT /api/env/org/vars/:name',
            'DELETE /api/env/org/vars/:name',
            'PUT /api/env/workspace/vars',
            'PUT /api/env/workspace/vars/:name',
            'DELETE /api/env/workspace/vars/:name',
            'PUT /api/org/members/:userId/role',
            'DELETE /api/org/members/:userId',
            'DELETE /api/org/members/removed/:userId',
            'GET /api/audit',
            'POST /api/org/executors',
            'PUT /api/org/executors/:id',
            'DELETE /api/org/executors/:id',
            'POST /api/org/executors/:id/scope',
            'POST /api/org/executors/:id/suspension',
            'PUT /api/workspace/executors',
            'PUT /api/workspace/executors/default',
            'DELETE /api/workspace/executors/default',
            'PUT /api/org/executors/default',
            'DELETE /api/org/executors/default',
            'DELETE /api/workspace/executors/:id',
            'POST /api/workspace/executors/:id/suspension',
            'POST /api/workspace/executors/names',
            'POST /api/org/skills',
            'DELETE /api/org/skills/:id',
            'POST /api/workspace/skills/:id/scope',
        ]) {
            expect(none).toContain(mustBeNone);
        }
    });

    it.each([
        ['GET', '/api/health'],
        ['POST', `/api/jobs/${JOB_ID}/heartbeat`],
        ['POST', '/api/otlp/v1/traces'],
        ['GET', '/api/sessions/branch'],
    ])('a bound caller is refused on the non-human route %s %s', async (method, url) => {
        const { server, Request } = await scopedServer(['factory:read', 'factory:write']);
        const response = await inject(server, method, url, { Request });
        expect(response.statusCode).toBe(HTTP_FORBIDDEN);
    });

    it('two concurrent bridged callers in different orgs never see each other', async () => {
        const store = memoryAuthStore();
        const a = { ...store.seedMember('org-a', 'alice', 'admin'), scopes: ['factory:read' as const] };
        const b = { ...store.seedMember('org-b', 'bob', 'admin'), scopes: ['factory:read' as const] };
        const server = await build(githubAuth(), store, undefined, { orgsFor: ['org-a', 'org-b'] });
        const calls = Array.from({ length: 10 }, () => [
            inject(server, 'GET', '/api/org/members', { Request: bridgedRequestClass(a) }),
            inject(server, 'GET', '/api/org/members', { Request: bridgedRequestClass(b) }),
        ]).flat();
        const all = await Promise.all(calls);
        const ra = all.filter((_r, i) => i % 2 === 0);
        const rb = all.filter((_r, i) => i % 2 === 1);
        const texts = (rs: { body: string }[]) => rs.map((r) => r.body);
        for (const body of texts(ra)) expect(body).toContain('alice');
        for (const body of texts(ra)) expect(body).not.toContain('bob');
        for (const body of texts(rb)) expect(body).toContain('bob');
        for (const body of texts(rb)) expect(body).not.toContain('alice');
    });

    it('a read scope is let through to the read routes, including the two dry-run POSTs', async () => {
        const { server, Request } = await scopedServer(['factory:read']);
        for (const [method, url] of [
            ['GET', '/api/jobs'],
            ['GET', '/api/repos'],
            ['POST', `/api/batches/${JOB_ID}/validate`],
            ['POST', '/api/jobs/preflight'],
        ] as const) {
            const response = await inject(server, method, url, { Request });
            expect([HTTP_UNAUTHORIZED, HTTP_FORBIDDEN], `${method} ${url}`).not.toContain(response.statusCode);
        }
    });

    it('GET and POST /api/jobs are classified separately', async () => {
        const { server, Request } = await scopedServer(['factory:read']);
        expect((await inject(server, 'GET', '/api/jobs', { Request })).statusCode).toBe(HTTP_OK);
        expect((await inject(server, 'POST', '/api/jobs', { Request })).statusCode).toBe(HTTP_FORBIDDEN);
    });

    it('a write scope may queue a job', async () => {
        const { server, Request } = await scopedServer(['factory:read', 'factory:write']);
        const response = await inject(server, 'POST', '/api/jobs', {
            Request,
            payload: { command: 'echo hi', repo: 'acme/web' },
        });
        expect(response.statusCode).toBe(HTTP_CREATED);
    });

    it('an unclassified route is refused for a scoped caller', async () => {
        const { server, Request } = await scopedServer(['factory:read', 'factory:write']);
        const response = await inject(server, 'GET', '/api/no-such-route', { Request });
        expect(response.statusCode).toBe(HTTP_FORBIDDEN);
    });

    it('the bound caller is THE credential: a foreign bearer or cookie beside it is never consulted', async () => {
        const { server, Request, store } = await scopedServer(['factory:read']);
        const other = await signedIn(store, store.seedMember(ORG, 'someone-else'));
        const response = await inject(server, 'GET', '/api/jobs', {
            Request,
            headers: { authorization: 'Bearer fat_not-a-real-token', cookie: other },
        });
        expect(response.statusCode).toBe(HTTP_OK);
    });

    it('cookie and fat_ callers are unscoped: a member may write', async () => {
        const store = memoryAuthStore();
        const server = await build(githubAuth(), store);
        const cookie = await signedIn(store, store.seedMember(ORG, 'octocat'));
        const response = await inject(server, 'POST', '/api/jobs', {
            headers: { cookie },
            payload: { command: 'echo hi', repo: 'acme/web' },
        });
        expect(response.statusCode).toBe(HTTP_CREATED);
    });
});
