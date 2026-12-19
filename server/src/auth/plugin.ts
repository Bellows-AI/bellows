import { ADMIN_ROLE, ERROR_CODES } from '@factory-ai/core/contract';
import fastifyCookie from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig, AuthConfig } from '../config.js';
import { LOCAL_ORG_ID, UUID } from '../identifiers.js';
import { guard } from '../error-handler.js';
import { AGENT_TOKEN_PREFIX, MCP_ACCESS_PREFIX, ORG_TOKEN_PREFIX, isAccessToken } from './access-token.js';
import { resolveAgentToken } from './agent-token-auth.js';
import { boundCallerOf } from '../bridge-binding.js';
import type { DriverCredentialStore } from './driver-credentials.js';
import { setAuthInfo } from '../mcp/auth-info.js';
import { withCaller } from '../mcp/server.js';
import { originPermitted } from '../mcp/origin.js';
import { challengeFor, resourceMetadataUrl } from './oauth-challenge.js';
import type { OAuthStore } from './oauth-store.js';
import { FULL_SCOPE, OPERATOR_ROLE, SCOPE_OF_CLASS, apiResourceOf, bridgeOpen, classOf } from '../route-class.js';
import { grantedScopes, roleOf } from '../route-class.js';
import { SESSION_COOKIE, hashToken, unsign } from './session.js';
import type { AgentTokenIdentity } from './agent-token-store.js';
import type { AuthStore, Caller, OrgTokenIdentity } from './store.js';
import { TASK_SCOPES, type TaskCallerOf } from './task-caller.js';
import { enforceWorker, secretsMatch } from './worker-auth.js';
import { GATEWAY_TOKEN_PREFIX } from '../db/gateway-token.js';
import { leasePending } from '../routes/helpers.js';

/**
 * Who is making a request.
 *
 * A union, because the job board has callers with nothing in common and the credentials that
 * identify them are deliberately disjoint: a session cookie accepted on `/claim` would let any
 * member steal another worker's lease, and a worker secret accepted on `POST /api/jobs` would
 * produce a job with no author on the one route docs/security.md describes as remote code
 * execution. No route accepts both: an earlier exception for the thread read let a worker read the
 * audit and session data of jobs it never held a lease on, so it is gone — the driver's one need
 * from that read rides the lease-guarded complete response instead.
 *
 * The third kind is an organization access token (`oat_`): it names the org but no person, so it
 * is not a Caller — `callerOf` keeps returning null for it and every person-gated route refuses it
 * without knowing access tokens exist.
 *
 * The fourth kind is an attempt: the job id and lease token pair a runner's branch reporter
 * presents. It names no person and holds no token row — the org is looked up from the live
 * attempt itself — which is what keeps a branch write scoped to the org whose job produced it,
 * never to whatever repo the report happens to carry.
 *
 * The fifth kind is an agent token (`agt_`): it names the org and one agent, never a person, and reaches only the
 * routes registered through `allowAgentTokenRoute` for its own agent.
 */
export type Principal =
    | { kind: 'user'; caller: Caller }
    /** `orgs` is the driver credential's reach: null for the pool, else the only organizations it serves. */
    | { kind: 'worker'; orgId: string | null; orgs: readonly string[] | null }
    | { kind: 'org'; token: OrgTokenIdentity }
    /** An agent token (agt_): names an org and one agent, never a person; reaches only registered routes. */
    | { kind: 'agent'; token: AgentTokenIdentity }
    | { kind: 'job'; orgId: string; jobId: string };

declare module 'fastify' {
    interface FastifyRequest {
        auth: Principal | null;
    }
}

/** Routes the driver reaches, and no browser ever does. */
const WORKER_ROUTES: readonly RegExp[] = [
    /^\/api\/jobs\/claim$/,
    // The orphan reaper's batched lease lookup: org-less like the claim, since the
    // shared secret names no org and the id list spans them.
    /^\/api\/jobs\/leases$/,
    /^\/api\/reclaims\/(claim|holds)$/,
    /^\/api\/reclaims\/[^/]+\/(ack|renew)$/,
    // `stop`, `follow-up`, `retry`, `done`, `reopen` and `remove` are person actions: the driver
    // is told to stop through the heartbeat it already holds, and a driver credential moving or
    // deleting the audit rows of jobs it never held would be the thread-read hole again.
    // to stop through the heartbeat it already holds, and a driver credential moving or deleting
    // the audit rows of jobs it never held would be the thread-read hole again.
    /^\/api\/jobs\/[^/]+\/(heartbeat|session|suspend|interrupt|complete|conclusion|phase-checkpoints?|gate-runs?|finish-passes(?:\/read)?|pr-operation|output|gates|question|requirements|review|review-read)$/,
    // Artifact uploads: the shared secret authenticates the driver, the claim sequence in the
    // request authorizes the attempt (job-handlers-artifacts.ts), and no lease is consulted.
    /^\/api\/jobs\/[^/]+\/artifact\/(chunk|manifest)$/,
    // The restore reads: the thread's checkpoint and raw transcripts, authorized by the
    // job's live lease in the body (job-handlers-restore.ts) — the lease is the credential.
    /^\/api\/jobs\/[^/]+\/(checkpoint|transcripts)(\/chunk)?$/,
    // One gate run's whole output, the same lease credential (job-handlers-gate-log.ts).
    /^\/api\/jobs\/[^/]+\/gate-log$/,
    // A task's input files, fetched by the runner under the job's live lease (job-handlers-attachment-content.ts).
    /^\/api\/jobs\/[^/]+\/attachments\/[^/]+\/content$/,
    // A task's pinned org and workspace skill bundles, fetched the same way (job-handlers-skill-content.ts).
    /^\/api\/jobs\/[^/]+\/skills\/[^/]+\/content$/,
];

/** Machine-to-machine telemetry, from the collector. The branch route is NOT here — see BRANCH. */
const INGEST_ROUTES: readonly RegExp[] = [/^\/api\/otlp\//];

/** The one route a runner's own credential writes: the branch reporter's attribution samples. */
const BRANCH_ROUTES: readonly RegExp[] = [/^\/api\/sessions\/branch$/];

/**
 * The runner's credential routes (the connection list, operation receipts): a runner's calls about a
 * managed connection. The credential is the attempt's job id + lease token pair, in EVERY
 * `AUTH_MODE` — a connection's secret is the thing the route protects, so `none` does not open it —
 * and nothing else is accepted: no cookie, bearer, worker secret or ingest token. The route resolves
 * the pair against the live attempt on each call; the hook only insists the pair is present and
 * names the job in the URL.
 */
const CONNECTOR_ROUTES: readonly RegExp[] = [
    // The runner seam: the helper's connection list and its operation receipts.
    /^\/api\/jobs\/[^/]+\/credentials\/connections$/,
    /^\/api\/jobs\/[^/]+\/operations(\/[^/]+)?$/,
    // The agent's own title write.
    /^\/api\/jobs\/[^/]+\/agent-title$/,
];

export const JOB_ID_HEADER = 'x-factory-job-id';
export const LEASE_TOKEN_HEADER = 'x-factory-job-lease-token';
/** With `x-factory-job-id`, a runner's telemetry export credential (`job.ingest_token`). */
export const INGEST_TOKEN_HEADER = 'x-factory-ingest-token';

/**
 * What an organization token may reach, and nothing else — an allowlist, because a refusal list
 * would silently admit every route added after it. Each entry names no person: board and repo
 * reads. Everything a route needs a `callerOf` for — queueing a job above all,
 * whose `created_by` must stay a person — is outside it, and gets a 403 rather than a 401: the
 * token did authenticate, the route just needs a human behind it.
 */
const ORG_TOKEN_ROUTES: readonly (readonly [string, RegExp])[] = [
    ['GET', /^\/api\/stats$/],
    ['GET', /^\/api\/repos$/],
    ['GET', /^\/api\/jobs$/],
    ['GET', /^\/api\/jobs\/[^/]+$/],
    ['GET', /^\/api\/jobs\/[^/]+\/thread$/],
    // The run's progress-over-time read — a board read beside the thread's, over
    // the session the org's own job row names, so it rides the same boundary.
    ['GET', /^\/api\/jobs\/[^/]+\/activity$/],
];

/**
 * Fastify auto-creates a HEAD route for every GET, so a `curl -I` probe must ride the GET entry —
 * refusing it would 403 a request the equivalent GET answers.
 */
const orgTokenAllowed = (method: string, path: string): boolean =>
    ORG_TOKEN_ROUTES.some(([routeMethod, route]) => {
        const matches = routeMethod === 'GET' && method === 'HEAD' ? true : method === routeMethod;
        return matches && route.test(path);
    });

/**
 * Routes that answer without a credential, and why each one has to.
 *
 * - `/api/health` must answer while the migrations are still retrying, and the compose healthcheck
 *   carries no credential. Authenticating it would restart the container that was about to succeed.
 * - `/api/ready` is the kubelet's startup probe, which carries no credential either.
 * - `/api/auth/*` is how a caller obtains a credential in the first place. `/api/auth/me` answers
 *   `200 {authenticated: false}` for nobody — being the thing that *tells* the SPA it is
 *   unauthenticated is its whole purpose, and a 401 there would be logged as a console error by
 *   the browser of everybody who has not signed in yet. A PRESENT bearer is still the credential
 *   there (the CLI's `auth status`), resolved by the route itself.
 *
 * Everything outside `/api/` — the SPA's HTML, its bundle, the not-found handler that serves
 * index.html — is open too, and that is not an omission. **If index.html 401s there is nothing left
 * to render a sign-in button in.** The wall is on the API, never on the document.
 */
const OPEN_ROUTES: readonly RegExp[] = [
    /^\/api\/health$/,
    /^\/api\/ready$/,
    // Public build metadata, read by a probe or support person with no credential.
    /^\/api\/version$/,
    /^\/api\/auth\//,
    // The installation webhook answers to the HMAC signature over its body — a credential the
    // route verifies itself — so the session hook must not demand a cookie of it.
    /^\/api\/github\/webhook$/,
    // The OAuth authorization server's public endpoints (docs/auth.md): a client has no credential until it has
    // been through them. The authorize endpoint reads the session cookie itself, as `/api/auth/me` does.
    /^\/api\/oauth\/(authorize(\/resume)?|token|revoke|register)$/,
    // An attachment upload capability: the unguessable, single-use, short-lived path segment IS the
    // credential, resolved by the route itself against the store. A bridged call is refused on it like any open route.
    /^\/api\/attachments\/uploads\/[^/]+$/,
];

/**
 * The commerce service's plan push (docs/commerce.md): answered to `COMMERCE_TOKEN`, in both auth
 * modes. Anchored so no other `/api/commerce/...` path inherits the class.
 */
const COMMERCE_ROUTES: readonly RegExp[] = [/^\/api\/commerce\/orgs\/[^/]+\/plan$/];

/**
 * The MCP endpoint (docs/mcp.md): answered to an audience-bound `mat_` in github mode, to the local caller in `none`
 * mode. Anchored so nothing else under `/api/mcp` inherits the class.
 */
const MCP_ROUTES: readonly RegExp[] = [/^\/api\/mcp$/];

export type Requirement = 'open' | 'user' | 'worker' | 'branch' | 'ingest' | 'connector' | 'commerce' | 'mcp';

/** Exported so the enforcement test can drive the table rather than re-deriving it. */
/** `path` is a registered route pattern (`/api/jobs/:id/heartbeat`), not a request URL. */
export function requirementFor(path: string): Requirement {
    if (!path.startsWith('/api/')) return 'open';
    if (OPEN_ROUTES.some((route) => route.test(path))) return 'open';
    if (CONNECTOR_ROUTES.some((route) => route.test(path))) return 'connector';
    if (COMMERCE_ROUTES.some((route) => route.test(path))) return 'commerce';
    if (MCP_ROUTES.some((route) => route.test(path))) return 'mcp';
    if (WORKER_ROUTES.some((route) => route.test(path))) return 'worker';
    if (BRANCH_ROUTES.some((route) => route.test(path))) return 'branch';
    if (INGEST_ROUTES.some((route) => route.test(path))) return 'ingest';
    return 'user';
}

/**
 * The class of a request no API handler serves (unmatched, or a document route): the raw URL, normalised as
 * far as is cheap (no query or fragment, decoded, one slash, lower case), through the same table. No handler
 * sits behind it, so a misjudged spelling can wall or open a 404, never a route. Unmatched `/api/...` walls
 * as `user`; a disabled route's spelling still meets its own answer (`commerce` -> 404, the webhook -> 404).
 */
const fallbackFor = (url: string): Requirement => {
    const cut = url.search(/[?#]/);
    const raw = cut === -1 ? url : url.slice(0, cut);
    let path = raw;
    try {
        path = decodeURI(raw);
    } catch {
        // A malformed encoding stays as written: no handler is behind it.
    }
    const normal = path.replace(/\/{2,}/g, '/').toLowerCase();
    return normal === '/api' ? 'user' : requirementFor(normal);
};

/**
 * The credential class of the route the router matched, never of a re-parse of `request.url`: the pattern is
 * source text, with no encoding, `#`, `?`, case or slash variants, so the class and the handler come from one
 * parse. Routing runs before `onRequest`; `routeOptions.url` is the registered pattern.
 */
const patternOf = (request: FastifyRequest): string | undefined => {
    const pattern = request.is404 ? undefined : request.routeOptions.url;
    return pattern?.startsWith('/api/') ? pattern : undefined;
};

export const requirementOf = (request: FastifyRequest): Requirement => {
    const pattern = patternOf(request);
    return pattern === undefined ? fallbackFor(request.url) : requirementFor(pattern);
};

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;

// RFC 6750: the auth scheme is case-insensitive.
const BEARER_PREFIX = /^bearer\s+/i;

const bearer = (request: FastifyRequest): string | null => {
    const header = request.headers.authorization;
    if (!header || !BEARER_PREFIX.test(header)) return null;
    return header.replace(BEARER_PREFIX, '').trim() || null;
};

export interface AuthPluginDeps {
    config: AppConfig;
    store: AuthStore;
    /**
     * The org-less lease resolver for the branch route's runner credential: the job id and lease
     * token pair a reporter presents resolves to the org whose attempt it is, or null. Built in
     * main.ts from the job store's SQL (`createOrgOfLease`), because no single org's store can
     * answer it — the pair's whole point is to say WHICH org is speaking. Absent in tests that
     * predate it, where no pair resolves and the route falls through to the bearer.
     */
    orgOfLease?: ((jobId: string, leaseToken: string) => Promise<string | null>) | undefined;
    /**
     * The org-less resolver for the OTLP routes' runner credential: a job id and that job's ingest
     * token (`createOrgOfIngest`). Absent in tests that predate it, where no runner export resolves.
     */
    orgOfIngest?: ((jobId: string, ingestToken: string) => Promise<string | null>) | undefined;
    /**
     * The org resolvers for the worker routes, built in main.ts from the same org-less SQL as
     * `orgOfLease`. The shared secret authenticates the DRIVER, not an org — so the org a
     * job-scoped worker call operates on comes from the row it names (`createOrgOfJob`,
     * `createOrgOfReclaim`), the same direction the branch route resolves in. Absent in the route
     * tests, where no id resolves and the principal carries null.
     */
    orgOfJob?: ((jobId: string) => Promise<string | null>) | undefined;
    orgOfReclaim?: ((reclaimId: string) => Promise<string | null>) | undefined;
    /** The per-driver credentials (`drv_`) the worker routes accept. Absent: none resolves. */
    driverCredentials?: Pick<DriverCredentialStore, 'resolve'> | undefined;
    /**
     * Resolves a `mat_`: for the MCP endpoint, and an API-audience one on every route a `fat_` reaches. Only consulted
     * in github mode, and required there when MCP is enabled.
     */
    oauth?: Pick<OAuthStore, 'findAccessToken'> | undefined;
    /** Resolves a repository-free task's `gwt_` on the MCP endpoint only (task-caller.ts). Absent: none resolves. */
    taskCallerOf?: TaskCallerOf | undefined;
}

/** What `resolveBearer` reads: the auth store, and the OAuth store with the API audience an API `mat_` must carry. */
export interface BearerDeps {
    store: AuthStore;
    oauth: Pick<OAuthStore, 'findAccessToken'> | undefined;
    apiResource: string | null;
}

/**
 * Turns a request into the user behind it, or null.
 *
 * Shared by the enforcement hook and by `GET /api/auth/me`, which cannot use the hook's answer: that
 * route is exempt from enforcement precisely so it can be the thing that reports "nobody", so it
 * arrives with `request.auth` still null and has to resolve the caller itself.
 */
export function createUserResolver({ config, store }: AuthPluginDeps) {
    const { auth } = config;

    // Resolved once per process rather than per request: it is a fixed row, and re-reading it on
    // every request would be a query to learn something that cannot change.
    let local: Promise<Caller | null> | null = null;

    return async (request: FastifyRequest): Promise<Caller | null> => {
        if (auth.mode === 'none') {
            local ??= store.localCaller(LOCAL_ORG_ID);
            return local;
        }
        const signed = request.cookies[SESSION_COOKIE];
        // Verified before the database is touched, so a flood of forged cookies costs a hash rather
        // than a query each.
        const token = unsign(signed, auth.sessionSecret);
        // The org comes back FROM the session row — a property of the caller, re-checked
        // through the membership join inside.
        return token ? store.findSession(hashToken(token)) : null;
    };
}

/** An API-audience `mat_` holding `factory:full` is its member, unscoped; anything else is the 401 already sent. */
async function resolveApiToken(request: FastifyRequest, reply: FastifyReply, token: string, deps: BearerDeps) {
    const found = deps.oauth && deps.apiResource ? await deps.oauth.findAccessToken(hashToken(token)) : null;
    if (!found || found.resource !== deps.apiResource || !found.scopes.includes(FULL_SCOPE)) {
        await reply.code(HTTP_UNAUTHORIZED).send({ error: 'Invalid access token', code: ERROR_CODES.UNAUTHENTICATED });
        return true;
    }
    request.auth = { kind: 'user', caller: { ...found, scopes: 'all', grantFamilyId: found.familyId } };
    return true;
}

/**
 * The access token in the Authorization header — the credential for callers that cannot hold a
 * cookie, and the laptop plugin's credential on the branch route. Shared by the person routes'
 * fall-through and the branch arm, because both mean the same things: a personal token acts as
 * its member, an API-audience `mat_` holding `factory:full` (the CLI's OAuth sign-in) acts as its
 * member exactly as a personal token does, and an `oat_` is a read-only allowlist credential that a
 * write route refuses with 403 (it did authenticate — the route just needs a human or a lease behind it).
 * An `agt_` resolves to the agent principal on a registered route for its own agent and is a 403 anywhere else.
 * Any other `mat_` (an MCP grant, or MCP off) is a 401; a lookup that throws reaches `guard` as a 503.
 *
 * Answers true when the request is settled — `request.auth` set, or a refusal already sent — and
 * false when there was no bearer to look at, so the caller can fall through. A PRESENT bearer that
 * resolves is the credential for the request: a failed or foreign one is a 401, never a fall-through
 * to whatever stands behind it.
 */
export async function resolveBearer(request: FastifyRequest, reply: FastifyReply, deps: BearerDeps): Promise<boolean> {
    const { store } = deps;
    const accessToken = bearer(request);
    if (!accessToken) return false;
    if (accessToken.startsWith(MCP_ACCESS_PREFIX)) return resolveApiToken(request, reply, accessToken, deps);
    if (accessToken.startsWith(AGENT_TOKEN_PREFIX))
        return resolveAgentToken(request, reply, { token: accessToken, store, pattern: patternOf(request) });
    if (!isAccessToken(accessToken)) {
        await reply.code(HTTP_UNAUTHORIZED).send({ error: 'Invalid access token', code: ERROR_CODES.UNAUTHENTICATED });
        return true;
    }
    const tokenHash = hashToken(accessToken);
    if (accessToken.startsWith(ORG_TOKEN_PREFIX)) {
        // The org comes from the token row: an oat_ is minted INTO an organization and
        // reads only that one, whatever else this database serves.
        const orgToken = await store.findOrgToken(tokenHash);
        if (!orgToken) {
            await reply
                .code(HTTP_UNAUTHORIZED)
                .send({ error: 'Invalid access token', code: ERROR_CODES.UNAUTHENTICATED });
            return true;
        }
        const pattern = patternOf(request);
        if (pattern === undefined || !orgTokenAllowed(request.method, pattern)) {
            await reply
                .code(HTTP_FORBIDDEN)
                .send({ error: 'Organization tokens can only read', code: ERROR_CODES.FORBIDDEN });
            return true;
        }
        request.auth = { kind: 'org', token: orgToken };
        return true;
    }
    const tokenCaller = await store.findPersonalToken(tokenHash);
    if (!tokenCaller) {
        await reply.code(HTTP_UNAUTHORIZED).send({ error: 'Invalid access token', code: ERROR_CODES.UNAUTHENTICATED });
        return true;
    }
    request.auth = { kind: 'user', caller: tokenCaller };
    return true;
}

interface IngestAuthDeps {
    auth: AuthConfig;
    bearerDeps: BearerDeps;
    ingestOrgOf: (jobId: string, ingestToken: string) => Promise<string | null>;
}

/**
 * The OTLP export routes. A runner's export names the attempt it came from — the job id and that
 * job's ingest token, rendered into its telemetry config and carried per request through the
 * collector — and the attempt's answer IS the org; a laptop exporter presents its member's personal
 * token. There is no deployment-wide secret: it could say an export is genuine, never whose it is.
 *
 * A present credential that does not resolve is a 401 with no fall-through, the branch pair's
 * rule. A lookup that throws is not a refusal: the hook answers 503, which the collector retries.
 */
async function enforceIngest(deps: IngestAuthDeps, request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { auth, bearerDeps, ingestOrgOf } = deps;
    if (auth.mode === 'none') return;

    const jobId = request.headers[JOB_ID_HEADER];
    const ingestToken = request.headers[INGEST_TOKEN_HEADER];
    if (typeof jobId === 'string' && jobId && typeof ingestToken === 'string' && ingestToken) {
        // Both are uuids, and postgres refuses to cast anything else: a malformed header is the
        // same refusal as a credential that does not resolve, answered without a round trip.
        const orgId = UUID.test(jobId) && UUID.test(ingestToken) ? await ingestOrgOf(jobId, ingestToken) : null;
        if (!orgId) {
            await reply
                .code(HTTP_UNAUTHORIZED)
                .send({ error: 'Unknown job or ingest token', code: ERROR_CODES.UNAUTHENTICATED });
            return;
        }
        request.auth = { kind: 'job', orgId, jobId };
        return;
    }

    if (await resolveBearer(request, reply, bearerDeps)) return;
    await reply
        .code(HTTP_UNAUTHORIZED)
        .send({ error: 'Telemetry ingest needs a credential', code: ERROR_CODES.UNAUTHENTICATED });
}

interface BranchAuthDeps {
    auth: AuthConfig;
    bearerDeps: BearerDeps;
    leaseOrgOf: (jobId: string, leaseToken: string) => Promise<string | null>;
}

async function enforceBranch(deps: BranchAuthDeps, request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { auth, bearerDeps, leaseOrgOf } = deps;
    // Open in `none` mode, exactly the worker routes' stance: the stand-in local org is the only
    // one there is, and request.auth stays null for it.
    if (auth.mode === 'none') return;

    // The runner's credential: the attempt it runs for. The deployment-wide ingest token
    // deliberately does NOT authorize this write — a shared secret cannot bind a report to an
    // organization, which is the whole finding. A pair that is PRESENT but does not resolve is a
    // 401 with no fall-through, the same rule a failed bearer gets: a credential that failed must
    // not ride a weaker one behind it.
    const jobId = request.headers[JOB_ID_HEADER];
    const leaseToken = request.headers[LEASE_TOKEN_HEADER];
    if (typeof jobId === 'string' && jobId && typeof leaseToken === 'string' && leaseToken) {
        // Both columns are uuids, and postgres refuses to cast anything else: a malformed header is
        // the same refusal as a pair that does not resolve, answered without a store round trip.
        const orgId = UUID.test(jobId) && UUID.test(leaseToken) ? await leaseOrgOf(jobId, leaseToken) : null;
        if (!orgId) {
            await reply
                .code(HTTP_UNAUTHORIZED)
                .send({ error: 'Unknown job or lease', code: ERROR_CODES.UNAUTHENTICATED });
            return;
        }
        request.auth = { kind: 'job', orgId, jobId };
        return;
    }

    // The laptop plugin's credential: the user's personal access token, through the same
    // resolution the person routes use. No pair and no bearer → 401.
    if (await resolveBearer(request, reply, bearerDeps)) return;
    await reply
        .code(HTTP_UNAUTHORIZED)
        .send({ error: 'Branch ingest needs a credential', code: ERROR_CODES.UNAUTHENTICATED });
}

async function enforceConnector(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const urlJobId = (request.params as { id?: string }).id;
    const jobId = request.headers[JOB_ID_HEADER];
    const leaseToken = request.headers[LEASE_TOKEN_HEADER];
    if (typeof jobId === 'string' && jobId === urlJobId && typeof leaseToken === 'string' && leaseToken) return;
    await reply.code(HTTP_UNAUTHORIZED).send({
        error: "Connector calls need the running attempt's job id and lease token",
        code: ERROR_CODES.UNAUTHENTICATED,
    });
}

/**
 * One shared secret, the board's `COMMERCE_TOKEN` and the commerce service's bearer. Enforced in BOTH auth
 * modes, unlike the worker routes: `none` mode's loopback stance does not cover a billing writer. Disabled,
 * the route does not exist (404) before any compare. No session, personal token or worker secret is accepted.
 */
async function enforceCommerce(
    commerce: AppConfig['commerce'],
    request: FastifyRequest,
    reply: FastifyReply
): Promise<void> {
    if (!commerce.enabled) {
        await reply.code(HTTP_NOT_FOUND).send({ error: 'Not found', code: ERROR_CODES.NOT_FOUND });
        return;
    }
    const token = bearer(request);
    if (!token || !secretsMatch(token, commerce.token)) {
        await reply
            .code(HTTP_UNAUTHORIZED)
            .send({ error: 'Invalid commerce token', code: ERROR_CODES.UNAUTHENTICATED });
    }
}

interface McpAuthDeps {
    config: AppConfig;
    oauth: Pick<OAuthStore, 'findAccessToken'> | undefined;
    taskCallerOf: TaskCallerOf | undefined;
    resolveUser: (request: FastifyRequest) => Promise<Caller | null>;
}

async function refuseMcp(reply: FastifyReply, status: number, error: string, challenge?: string): Promise<void> {
    if (challenge) reply.header('www-authenticate', challenge);
    await reply
        .code(status)
        .send({ error, code: status === HTTP_FORBIDDEN ? ERROR_CODES.FORBIDDEN : ERROR_CODES.UNAUTHENTICATED });
}

/**
 * The MCP endpoint's gate. Disabled, the route does not exist (404) before anything is read. Then the Origin and
 * Host check, in both modes and before any credential work. Then the credential: in github mode only an
 * audience-bound `mat_` (a cookie, `fat_` or `oat_` is refused, and no fall-through), under `none` the local caller.
 * A credential lookup that fails to answer throws, so the hook's `guard` makes it a 503, never a 401.
 * A repository-free task's gwt_ is resolved first, before the Origin and Host check: the gateway calls the board by its in-cluster name.
 */
async function enforceMcp(deps: McpAuthDeps, request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { config, oauth, resolveUser, taskCallerOf } = deps;
    const { mcp, auth } = config;
    if (!mcp.enabled) {
        await reply.code(HTTP_NOT_FOUND).send({ error: 'Not found', code: ERROR_CODES.NOT_FOUND });
        return;
    }
    const presented = bearer(request);
    if (presented?.startsWith(GATEWAY_TOKEN_PREFIX)) {
        const check = taskCallerOf ? await taskCallerOf(presented) : ({ ok: false, reason: 'unknown' } as const);
        if (!check.ok) {
            if (check.reason === 'pending') {
                leasePending(reply);
                return;
            }
            if (check.reason === 'repo-bound') {
                await refuseMcp(reply, HTTP_FORBIDDEN, 'Only a repository-free task may call the board');
                return;
            }
            await refuseMcp(reply, HTTP_UNAUTHORIZED, 'Invalid task token');
            return;
        }
        request.auth = { kind: 'user', caller: check.caller };
        setAuthInfo(
            request,
            withCaller({ token: presented, clientId: 'bellows-task', scopes: [...TASK_SCOPES] }, check.caller)
        );
        return;
    }
    const header = (name: string): string | undefined => {
        const value = request.headers[name];
        return typeof value === 'string' ? value : undefined;
    };
    const publicOrigin = new URL(mcp.resource).origin;
    const permitted = originPermitted(
        {
            publicOrigin,
            trustedOrigins: mcp.trustedOrigins,
            mode: auth.mode === 'github' ? 'github' : 'none',
            port: request.socket.localPort,
        },
        { origin: header('origin'), host: header('host'), forwardedHost: header('x-forwarded-host') }
    );
    if (!permitted) {
        await refuseMcp(reply, HTTP_FORBIDDEN, 'Origin or host not allowed');
        return;
    }

    if (auth.mode === 'none') {
        const caller = await resolveUser(request);
        if (!caller) {
            await refuseMcp(reply, HTTP_UNAUTHORIZED, 'Sign in required');
            return;
        }
        request.auth = { kind: 'user', caller };
        setAuthInfo(request, withCaller({ token: '', clientId: 'local', scopes: [] }, caller));
        return;
    }

    const challenge = challengeFor({ kind: 'unauthorized', metadataUrl: resourceMetadataUrl(auth.publicUrl) });
    const token = bearer(request);
    if (!token?.startsWith(MCP_ACCESS_PREFIX)) {
        await refuseMcp(reply, HTTP_UNAUTHORIZED, 'MCP access token required', challenge);
        return;
    }
    if (!oauth) throw new Error('MCP is enabled but no OAuth store is configured');
    const found = await oauth.findAccessToken(hashToken(token));
    if (!found || found.resource !== mcp.resource) {
        await refuseMcp(reply, HTTP_UNAUTHORIZED, 'Invalid access token', challenge);
        return;
    }
    const scopes = grantedScopes(found.scopes);
    const caller: Caller = {
        user: found.user,
        org: found.org,
        membership: found.membership,
        role: found.role,
        scopes,
        grantFamilyId: found.familyId,
    };
    request.auth = { kind: 'user', caller };
    setAuthInfo(
        request,
        withCaller({ token, clientId: found.clientId, scopes, resource: new URL(found.resource) }, caller)
    );
}

async function refuseBridged(reply: FastifyReply): Promise<void> {
    await reply
        .code(HTTP_FORBIDDEN)
        .send({ error: 'forbidden', error_description: 'Not available to an MCP grant', code: ERROR_CODES.FORBIDDEN });
}

/**
 * A scoped caller's route-class check: the route must be classified and the caller must hold the class's scope.
 * Unclassified is refused, never assumed read. Answers true when the request may continue.
 */
async function scopeAllows(
    auth: AuthConfig,
    caller: Caller,
    request: FastifyRequest,
    reply: FastifyReply
): Promise<boolean> {
    if (caller.scopes === 'all') return true;
    const pattern = patternOf(request);
    const routeClass = pattern === undefined ? undefined : classOf(request.method, pattern);
    // Unclassified and `none` routes are refused whatever the grant holds: no scope fixes them, so no challenge.
    if (routeClass === undefined || routeClass === 'none') {
        await reply.code(HTTP_FORBIDDEN).send({
            error: 'forbidden',
            error_description: 'This route is not available to an MCP grant',
            code: ERROR_CODES.FORBIDDEN,
        });
        return false;
    }
    const needed = SCOPE_OF_CLASS[routeClass];
    if (caller.scopes.includes(needed)) return true;
    await reply
        .code(HTTP_FORBIDDEN)
        .header(
            'www-authenticate',
            challengeFor({
                kind: 'insufficient_scope',
                metadataUrl: auth.mode === 'github' ? resourceMetadataUrl(auth.publicUrl) : null,
                scopes: [needed],
            })
        )
        .send({ error: 'insufficient_scope', error_description: `Needs ${needed}`, code: ERROR_CODES.FORBIDDEN });
    return false;
}

/**
 * The route-role check every user caller passes, whatever its credential: an `admin` row refuses a caller whose
 * membership is not admin, and an `operator` row one whose GitHub account `operators` (OPERATOR_GITHUB_IDS) does not
 * name, before the handler runs. A route with no row needs no role here — every human route has one
 * (`auth.enforcement.test.ts`), and an unmatched path must still reach the not-found handler. Answers true when the
 * request may continue.
 */
async function roleAllows(
    caller: Caller,
    operators: readonly number[],
    request: FastifyRequest,
    reply: FastifyReply
): Promise<boolean> {
    const pattern = patternOf(request);
    const role = pattern === undefined ? undefined : roleOf(request.method, pattern);
    if (role === OPERATOR_ROLE) {
        if (operators.includes(caller.user.githubUserId)) return true;
        await reply
            .code(HTTP_FORBIDDEN)
            .send({ error: 'Only the board operator can do this', code: ERROR_CODES.FORBIDDEN });
        return false;
    }
    if (role !== ADMIN_ROLE || caller.role === ADMIN_ROLE) return true;
    await reply
        .code(HTTP_FORBIDDEN)
        .send({ error: 'Only an organization admin can do this', code: ERROR_CODES.FORBIDDEN });
    return false;
}

interface UserAuthDeps {
    auth: AuthConfig;
    operators: readonly number[];
    bearerDeps: BearerDeps;
    resolveUser: (request: FastifyRequest) => Promise<Caller | null>;
}

async function enforceUser(deps: UserAuthDeps, request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { auth, bearerDeps, resolveUser, operators } = deps;
    // A request the MCP bridge injected carries its caller on the request class (bridge-binding.ts); a network
    // request cannot. It is THE credential: no cookie or bearer beside it is consulted.
    const bound = boundCallerOf(request.raw);
    if (bound) {
        if (!(await scopeAllows(auth, bound, request, reply))) return;
        if (!(await roleAllows(bound, operators, request, reply))) return;
        request.auth = { kind: 'user', caller: bound };
        return;
    }
    // The bearer is THE credential when present: a CLI never sends a cookie and a browser never
    // sends a bearer, so both at once means something between them is rewriting, and the cookie
    // behind a failed or foreign bearer must not be consulted — that would let a rewritten header
    // ride somebody's session in.
    if (auth.mode !== 'none') {
        if (await resolveBearer(request, reply, bearerDeps)) {
            // A personal token and an API-audience `mat_` act as their member, so they pass the same role check; an
            // `oat_` reaches only its read allowlist, and a refused bearer has already been answered.
            const tokenCaller = callerOf(request);
            if (tokenCaller && !reply.sent) await roleAllows(tokenCaller, operators, request, reply);
            return;
        }
    }

    const caller = await resolveUser(request);
    if (!caller) {
        // Under AUTH_MODE=none this means the stand-in row migrate() seeds is not there yet, which
        // is a database that has not finished starting rather than a bad request — but it is
        // reported the same way, because a route that answers 503 only in one auth mode is a
        // difference between modes that nothing else in the system has.
        await reply.code(HTTP_UNAUTHORIZED).send({ error: 'Sign in required', code: ERROR_CODES.UNAUTHENTICATED });
        return;
    }
    if (!(await roleAllows(caller, operators, request, reply))) return;
    request.auth = { kind: 'user', caller };
}

/**
 * Registers cookie support and the one `onRequest` hook that decides whether a request continues.
 *
 * Under `AUTH_MODE=none` this still runs, and still resolves a caller — the stand-in account seeded
 * at boot. That is deliberate: a mode that *skips* the auth path is a mode whose auth path nothing
 * exercises, and `job.created_by` would be null in exactly the environment where the feature is
 * developed. One code path downstream, in both modes.
 */
export async function registerAuth(
    app: FastifyInstance,
    {
        config,
        store,
        orgOfLease,
        orgOfIngest,
        orgOfJob,
        orgOfReclaim,
        driverCredentials,
        oauth,
        taskCallerOf,
    }: AuthPluginDeps
): Promise<void> {
    const { auth } = config;
    await app.register(fastifyCookie);

    const resolveUser = createUserResolver({ config, store });
    const bearerDeps: BearerDeps = { store, oauth, apiResource: apiResourceOf(config) };
    const leaseOrgOf = orgOfLease ?? (async () => null);
    const ingestOrgOf = orgOfIngest ?? (async () => null);
    const jobOrgOf = orgOfJob ?? (async () => null);
    const reclaimOrgOf = orgOfReclaim ?? (async () => null);
    const driverCredentialOf = driverCredentials
        ? (token: string) => driverCredentials.resolve(token)
        : async () => null;

    app.decorateRequest('auth', null);

    type Enforcer = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    const enforcers: Record<Exclude<Requirement, 'open'>, Enforcer> = {
        ingest: (request, reply) => enforceIngest({ auth, bearerDeps, ingestOrgOf }, request, reply),
        connector: enforceConnector,
        commerce: (request, reply) => enforceCommerce(config.commerce, request, reply),
        mcp: (request, reply) => enforceMcp({ config, oauth, taskCallerOf, resolveUser }, request, reply),
        branch: (request, reply) => enforceBranch({ auth, bearerDeps, leaseOrgOf }, request, reply),
        worker: (request, reply) =>
            enforceWorker(
                { auth, jobOrgOf, reclaimOrgOf, driverCredentialOf },
                { pattern: patternOf(request) ?? '', token: bearer(request) },
                request,
                reply
            ),
        user: (request, reply) =>
            enforceUser({ auth, bearerDeps, resolveUser, operators: config.operatorGithubIds }, request, reply),
    };
    const enforce = (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
        const requirement = requirementOf(request);
        // A bridged request reaches human routes only: worker, connector, ingest, branch, commerce, mcp and open
        // routes have their own credentials, and the bridge holds none of them.
        if (
            requirement !== 'user' &&
            boundCallerOf(request.raw) &&
            !(requirement === 'open' && bridgeOpen(request.method, patternOf(request)))
        ) {
            return refuseBridged(reply);
        }
        if (requirement === 'open') return Promise.resolve();
        return enforcers[requirement](request, reply);
    };

    // A credential lookup that cannot reach the database is a 503 like any store call, never a 500.
    app.addHook('onRequest', async (request, reply) => {
        await guard(
            reply,
            (e) => request.log.error(e),
            () => enforce(request, reply)
        );
    });
}

/** The signed-in user behind a request, or null when a driver credential got it here. */
export const callerOf = (request: FastifyRequest): Caller | null =>
    request.auth?.kind === 'user' ? request.auth.caller : null;

/**
 * The organization a request is scoped to — the org each kind of principal carries.
 *
 * `LOCAL_ORG_ID` answers for `request.auth === null`, which is only reachable when no auth hook is
 * registered at all: the route-test mode, where the app is built without a store and every route
 * would otherwise have nowhere to point. It is the AUTH_MODE=none semantic — one local org —
 * expressed for the tests that predate accounts.
 */
export const orgOf = (request: FastifyRequest): string => {
    const auth = request.auth;
    if (!auth) return LOCAL_ORG_ID;
    if (auth.kind === 'user') return auth.caller.org.id;
    if (auth.kind === 'worker') {
        // Null only on the org-less worker routes — the two claims and the reaper's lease lookup
        // — which never consult orgOf: they answer across every org's board in the route layer
        // instead. Every other worker route arrives with the org the
        // auth hook resolved from the row its URL names.
        return auth.orgId!;
    }
    if (auth.kind === 'job') return auth.orgId;
    return auth.token.orgId;
};
