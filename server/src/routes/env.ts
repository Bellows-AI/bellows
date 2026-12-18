import {
    CLOUD,
    CLOUD_CREDENTIAL_MESSAGE,
    type DeploymentMode,
    ENV_NAME,
    ENV_NAME_LIMIT,
    ENV_VALUE_LIMIT,
    credentialRedirectMessage,
    ERROR_CODES,
    forbiddenCredentialIn,
    isCredentialRedirectMessage,
    isModelEnvName,
    isReservedEnvName,
    MAX_ENV_VARS_PER_SCOPE,
    redirectsPlatformCredential,
    STORED_CREDENTIAL_PREFIX,
    type SubscriptionTokenPolicy,
    subscriptionTokenAllowed,
} from '@factory-ai/core/contract';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { callerOf, orgOf } from '../auth/plugin.js';
import type { Caller } from '../auth/store.js';
import { bad, body as jsonBody, checkReposVisible } from './helpers.js';
import { badSegment } from '../repo-label.js';
import { guard } from '../error-handler.js';
import {
    EnvScopeRefusal,
    type EnvVarEntry,
    type EnvVarRow,
    type EnvVarStore,
    type ScopeWrite,
} from '../db/env-var-store.js';
import type { EnvSecretScope } from '../db/env-secrets.js';
import { MAX_SECRET_BYTES } from '../secrets/secret-input.js';
import type { AppConfig, Repo } from '../config.js';
import type { OrgRegistry, OrgRuntime } from '../orgs.js';

/**
 * Environment variables and secrets for runners, in three stacked scopes — org ("core") <
 * workspace < repository — configured here and injected at claim time. Storage and precedence are
 * the env-var-store's; this file is who may write which scope and what shape is accepted.
 *
 * PUT rather than POST because every body is the WHOLE list for its scope — replaying it changes
 * nothing, which is what makes the retry a browser does after a dropped connection safe. The one
 * exception to "the body is the truth" is a secret sent back with `value: null`: that means "keep
 * the stored value", the write-only escape hatch that lets a browser edit a scope without ever
 * seeing — or re-sending — the secrets it holds. An omitted name still deletes.
 */

// The scope cap, reserved names and name/value bounds are core's (core/src/env.ts), shared with
// the web editors.
const BYTES_PER_KIB = 1024;

/** JSON escaping's worst case: up to six bytes per byte of a control character. */
const JSON_ESCAPE_WORST_CASE = 6;
/** What a name/isSecret/structure can roughly cost per entry, beside its value. */
const ENTRY_STRUCTURE_OVERHEAD = 2048;
/** Slack for the JSON envelope itself. */
const BODY_ENVELOPE_SLACK_KIB = 64;

/**
 * The body limit is DERIVED, not guessed: the documented maximum PUT — every variable at the value
 * ceiling — must actually fit, including JSON escaping's worst case plus per-entry structure. A
 * smaller limit here would let fastify's body parser kill a body the validation rules accept with
 * a raw 413 and no code, which is the one failure this constant exists to prevent.
 */
const BODY_LIMIT =
    MAX_ENV_VARS_PER_SCOPE * (ENV_VALUE_LIMIT * JSON_ESCAPE_WORST_CASE + ENTRY_STRUCTURE_OVERHEAD) +
    BODY_ENVELOPE_SLACK_KIB * BYTES_PER_KIB;

/** How much of an over-long name the refusal message quotes back — a name, not a paragraph. */
const NAME_PREVIEW_LIMIT = 16;

/** What a scope already stores, by name (a secret's value is null): a whole-list save may keep a row as it is. */
type StoredRows = ReadonlyMap<string, EnvVarRow>;
const NO_STORED: StoredRows = new Map();
const namesOf = (rows: readonly EnvVarRow[]): StoredRows => new Map(rows.map((row) => [row.name, row]));

/**
 * Why a model credential or endpoint name is refused, or null: a write never adds one, but a whole-list save may
 * round-trip a row already stored under it, unchanged (a secret's `value: null`, a plain value as stored), so a sibling
 * edit is not blocked.
 */
function modelNameRefusal(
    item: { name: string; value: string | null; isSecret: boolean },
    stored: StoredRows
): string | null {
    if (!isModelEnvName(item.name)) return null;
    const row = stored.get(item.name);
    if (row && row.isSecret === item.isSecret && row.value === item.value) return null;
    return `"${item.name}" is reserved by the runner: the model credential and endpoint come from a provider connection`;
}

/** One entry's structural checks — split out of `parseVars` so each stays under the complexity cap. */
function parseVarEntry(entry: unknown, stored: StoredRows = NO_STORED): EnvVarEntry | string {
    const item = entry as { name?: unknown; value?: unknown; isSecret?: unknown };
    if (typeof item?.name !== 'string' || typeof item?.isSecret !== 'boolean') {
        return 'each entry must be { name: string, value: string | null, isSecret: boolean }';
    }
    if (item.name.length > ENV_NAME_LIMIT) {
        return `name "${item.name.slice(0, NAME_PREVIEW_LIMIT)}…" exceeds ${ENV_NAME_LIMIT} characters`;
    }
    if (typeof item.value !== 'string' && item.value !== null) {
        return `value for "${item.name}" must be a string or null`;
    }
    if (!ENV_NAME.test(item.name)) {
        return `"${item.name}" is not a legal environment variable name`;
    }
    if (isReservedEnvName(item.name)) {
        return `"${item.name}" is reserved by the runner`;
    }
    const modelRefusal = modelNameRefusal({ name: item.name, value: item.value, isSecret: item.isSecret }, stored);
    if (modelRefusal !== null) return modelRefusal;
    if (item.value !== null && (item.value.length > ENV_VALUE_LIMIT || /[\r\n]/.test(item.value))) {
        return `value for "${item.name}" exceeds the limit or contains a newline`;
    }
    // The store refuses a larger payload; measured here in bytes so the answer is a 400, not a 503.
    if (item.isSecret && item.value !== null && Buffer.byteLength(item.value, 'utf8') > MAX_SECRET_BYTES) {
        return `secret value for "${item.name}" exceeds ${MAX_SECRET_BYTES} bytes`;
    }
    // A null value is the keep-it marker, and only a secret can keep: a readable value always
    // arrives with the body that owns it.
    if (item.value === null && !item.isSecret) {
        return `value for "${item.name}" must be set — only a secret may be left blank`;
    }
    return { name: item.name, value: item.value, isSecret: item.isSecret };
}

const TOO_MANY = `at most ${MAX_ENV_VARS_PER_SCOPE} variables can be configured per scope`;

/**
 * The rules on a whole scope list — the cap, the cloud credential checks, unique names — or the reason it is
 * refused. The whole-list PUT runs it on its body; a single-name or multi-name write runs it inside the store's
 * transaction on the list the scope would hold, read under the scope lock.
 */
export function validateScopeList(
    parsed: readonly EnvVarEntry[],
    deploymentMode: DeploymentMode,
    subscriptionAllowed: boolean
): string | null {
    if (parsed.length > MAX_ENV_VARS_PER_SCOPE) return TOO_MANY;
    // Cloud refuses a Claude subscription OAuth token by NAME, unless the org is listed; the message never
    // carries a value.
    if (!subscriptionAllowed && forbiddenCredentialIn(Object.fromEntries(parsed.map((v) => [v.name, '']))) !== null) {
        return CLOUD_CREDENTIAL_MESSAGE;
    }
    // A redirect of the deployment's model credential needs the member's own key in the same list; a
    // kept secret (`value: null`) is set, so it counts.
    const redirect =
        deploymentMode === CLOUD
            ? redirectsPlatformCredential(
                  Object.fromEntries(parsed.map((v) => [v.name, v.value ?? STORED_CREDENTIAL_PREFIX]))
              )
            : null;
    if (redirect !== null) return credentialRedirectMessage(redirect);
    const names = new Set(parsed.map((entry) => entry.name));
    if (names.size !== parsed.length) return 'variable names must be unique within one scope';
    return null;
}

/**
 * Structural validation for a vars list; the client's copy is UX only. Returns the list or the
 * reason it was refused — the workspace route's parseExecutors shape.
 */
function parseVars(
    raw: unknown,
    deploymentMode: DeploymentMode,
    subscriptionAllowed: boolean,
    stored: StoredRows
): EnvVarEntry[] | string {
    const list = jsonBody(raw).vars;
    if (!Array.isArray(list)) return 'vars must be an array of { name, value, isSecret }';
    if (list.length > MAX_ENV_VARS_PER_SCOPE) return TOO_MANY;
    const parsed: EnvVarEntry[] = [];
    for (const entry of list) {
        const one = parseVarEntry(entry, stored);
        if (typeof one === 'string') return one;
        parsed.push(one);
    }
    return validateScopeList(parsed, deploymentMode, subscriptionAllowed) ?? parsed;
}

const NAMED_SHAPE = 'each write must be { value: string, secret: boolean } for a name';

/** One name's write, `{ value, secret }`: a value is always sent — there is no stored value to keep. */
function parseNamedEntry(name: unknown, raw: unknown): EnvVarEntry | string {
    const item = raw as { value?: unknown; secret?: unknown } | null;
    if (typeof name !== 'string' || typeof item?.value !== 'string' || typeof item?.secret !== 'boolean') {
        return NAMED_SHAPE;
    }
    return parseVarEntry({ name, value: item.value, isSecret: item.secret });
}

/** The multi-name body, `{ entries: [{ name, value, secret }] }`; the list-level rules run on the resulting scope. */
function parseEntries(raw: unknown): EnvVarEntry[] | string {
    const list = jsonBody(raw).entries;
    if (!Array.isArray(list)) return 'entries must be an array of { name, value, secret }';
    if (list.length > MAX_ENV_VARS_PER_SCOPE) return TOO_MANY;
    const parsed: EnvVarEntry[] = [];
    for (const entry of list) {
        const one = parseNamedEntry((entry as { name?: unknown } | null)?.name, entry);
        if (typeof one === 'string') return one;
        parsed.push(one);
    }
    return parsed;
}

/** A DELETE's name: only a legal one can be stored, so anything else is refused rather than silently absent. */
function parseRemovedName(name: string): ScopeWrite | string {
    if (name.length > ENV_NAME_LIMIT) {
        return `name "${name.slice(0, NAME_PREVIEW_LIMIT)}…" exceeds ${ENV_NAME_LIMIT} characters`;
    }
    if (!ENV_NAME.test(name)) return `"${name}" is not a legal environment variable name`;
    return { upsert: [], remove: [name] };
}

function parseRepo(raw: unknown): Repo | string {
    const repo = jsonBody(raw).repo as { owner?: unknown; name?: unknown } | undefined;
    if (!repo || typeof repo.owner !== 'string' || typeof repo.name !== 'string') {
        return 'repo must be { owner: string, name: string }';
    }
    return { owner: repo.owner, name: repo.name };
}

/**
 * The scope becomes a check-constraint key here and a directory-shaped key at the row; the same
 * segment rules a checkout's name obeys, refused with a code rather than discovered as a
 * constraint violation.
 */
function repoSegmentReason(repo: Repo): string | null {
    for (const [label, value] of [
        ['owner', repo.owner],
        ['name', repo.name],
    ] as const) {
        const reason = badSegment(label, value);
        if (reason) return `"${repo.owner}/${repo.name}": ${reason}`;
    }
    return null;
}

/**
 * Every check the repo-scope PUT applies before it touches the store, in one place so the route
 * handler itself stays a single guard-and-save.
 */
async function validatePutRepoRequest(
    request: FastifyRequest,
    repos: OrgRuntime['repos'],
    policy: { deploymentMode: DeploymentMode; subscriptionAllowed: boolean },
    listRepo: (repo: Repo) => Promise<EnvVarRow[]>
): Promise<
    { ok: true; repo: Repo; vars: EnvVarEntry[] } | { ok: false; code: string; message: string; status?: number }
> {
    const repo = parseRepo(request.body);
    if (typeof repo === 'string') return { ok: false, code: ERROR_CODES.BAD_BODY, message: repo };
    const segmentReason = repoSegmentReason(repo);
    if (segmentReason) return { ok: false, code: ERROR_CODES.BAD_REPO_NAME, message: segmentReason };
    const visible = await checkReposVisible(repos, [repo], { subject: 'the repository' });
    if (!visible.ok) return visible;
    const stored = namesOf(await listRepo(repo));
    const vars = parseVars(request.body, policy.deploymentMode, policy.subscriptionAllowed, stored);
    if (typeof vars === 'string') return { ok: false, code: varsCode(vars), message: vars };
    return { ok: true, repo, vars };
}

const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_UNAVAILABLE = 503;

/** The two scopes a single-name write addresses: the scope it locks and the list it answers with. */
interface NamedScope {
    readonly path: string;
    readonly scopeOf: (caller: Caller) => EnvSecretScope;
    readonly list: (store: EnvVarStore, caller: Caller) => Promise<EnvVarRow[]>;
}

const NAMED_SCOPES: readonly NamedScope[] = [
    { path: 'org', scopeOf: () => ({ kind: 'org' }), list: (store) => store.listOrg() },
    {
        path: 'workspace',
        scopeOf: (caller) => ({ kind: 'workspace', userId: caller.user.id }),
        list: (store, caller) => store.listWorkspace(caller.user.id),
    },
];

/**
 * A write of only the names a request carries: the scope's list-level rules run inside the store's transaction on
 * the list the scope would hold, and a refusal there answers like the whole-list PUT's.
 */
async function writeNames(
    request: FastifyRequest,
    reply: FastifyReply,
    env: {
        runtimeOf: (request: FastifyRequest) => Promise<{ envVars: EnvVarStore } | null>;
        config: SubscriptionTokenPolicy;
    },
    op: NamedScope & { write: ScopeWrite | string }
) {
    const caller = callerOf(request);
    if (!caller) return bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
    const rt = await env.runtimeOf(request);
    if (!rt) return noEnvStore(reply);
    const { write } = op;
    if (typeof write === 'string') return bad(reply, varsCode(write), write);

    const subscriptionAllowed = subscriptionTokenAllowed(env.config, orgOf(request));
    const validate = (resulting: readonly EnvVarEntry[]) =>
        validateScopeList(resulting, env.config.deploymentMode, subscriptionAllowed);
    const saved = await guard(
        reply,
        (e) => request.log.error({ err: e }),
        async (): Promise<{ refused: string } | { vars: EnvVarRow[] }> => {
            try {
                await rt.envVars.writeScoped(op.scopeOf(caller), write, caller.user.id, { validate });
            } catch (error) {
                if (error instanceof EnvScopeRefusal) return { refused: error.reason };
                throw error;
            }
            return { vars: await op.list(rt.envVars, caller) };
        }
    );
    if (!saved.ok) return reply;
    if ('refused' in saved.value) return bad(reply, varsCode(saved.value.refused), saved.value.refused);
    return reply.code(HTTP_OK).send(saved.value);
}

/** A scope PUT: the caller, the store and the parsed list, then `write`'s result as `{ vars }`. */
async function putScope(
    request: FastifyRequest,
    reply: FastifyReply,
    env: {
        runtimeOf: (request: FastifyRequest) => Promise<{ envVars: EnvVarStore } | null>;
        config: AppConfig;
    },
    scope: {
        list: (store: EnvVarStore, caller: Caller) => Promise<EnvVarRow[]>;
        write: (store: EnvVarStore, vars: EnvVarEntry[], caller: Caller) => Promise<unknown>;
    }
) {
    const { config } = env;
    const caller = callerOf(request);
    if (!caller) return bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
    const rt = await env.runtimeOf(request);
    if (!rt) return noEnvStore(reply);

    // An unconfirmed read of what the scope holds refuses the save (503); it never decides a verdict.
    const storedRows = await guard(
        reply,
        (e) => request.log.error({ err: e }),
        () => scope.list(rt.envVars, caller)
    );
    if (!storedRows.ok) return reply;
    const vars = parseVars(
        request.body,
        config.deploymentMode,
        subscriptionTokenAllowed(config, orgOf(request)),
        namesOf(storedRows.value)
    );
    if (typeof vars === 'string') {
        return bad(reply, varsCode(vars), vars);
    }

    const saved = await guard(
        reply,
        (e) => request.log.error({ err: e }),
        () => scope.write(rt.envVars, vars, caller)
    );
    if (!saved.ok) return reply;
    return reply.code(HTTP_OK).send({ vars: saved.value });
}

export interface EnvRoutesDeps {
    readonly config: AppConfig;
    /** The per-org runtimes; the env store and repo list a request touches are the caller's org's. */
    readonly orgs: OrgRegistry;
}

export const envRoutes =
    ({ config, orgs }: EnvRoutesDeps): FastifyPluginAsync =>
    async (app) => {
        /**
         * The caller's org env context, narrowed to what these routes touch — no runtime (no such
         * org) or no store behind it, and there is nothing to serve.
         */
        const runtimeOf = async (
            request: Parameters<typeof callerOf>[0]
        ): Promise<{ envVars: EnvVarStore; repos: OrgRuntime['repos'] } | null> => {
            const rt = await orgs.for(orgOf(request));
            if (!rt?.envVars) return null;
            return { envVars: rt.envVars, repos: rt.repos };
        };

        app.get('/api/env', async (request, reply) => {
            const caller = callerOf(request);
            if (!caller) return bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
            const rt = await runtimeOf(request);
            if (!rt) return noEnvStore(reply);
            const store = rt.envVars;

            const loaded = await guard(
                reply,
                (e) => request.log.error({ err: e }),
                async () => {
                    // Secret values are nulled in the SELECT — for admins too. The page renders "set"
                    // from isSecret; no caller ever reads one back.
                    return Promise.all([store.listOrg(), store.listWorkspace(caller.user.id), store.listRepos()]);
                }
            );
            if (!loaded.ok) return reply;

            return reply.code(HTTP_OK).send({
                org: loaded.value[0],
                workspace: loaded.value[1],
                repos: loaded.value[2],
            });
        });

        // The "Core secrets" scope: one list for the whole organization, so an `admin` row in
        // ROUTE_CLASSES: the auth hook refuses a member before this runs.
        app.put('/api/env/org', { bodyLimit: BODY_LIMIT }, async (request, reply) => {
            return putScope(
                request,
                reply,
                { runtimeOf, config },
                {
                    list: (store) => store.listOrg(),
                    write: async (store, vars, caller) => {
                        await store.replaceOrg(caller.user.id, vars);
                        return store.listOrg();
                    },
                }
            );
        });

        // The caller's own scope. Any member may write it — it is their runners' environment.
        app.put('/api/env/workspace', { bodyLimit: BODY_LIMIT }, async (request, reply) => {
            return putScope(
                request,
                reply,
                { runtimeOf, config },
                {
                    list: (store, caller) => store.listWorkspace(caller.user.id),
                    write: async (store, vars, caller) => {
                        await store.replaceWorkspace(caller.user.id, vars);
                        return store.listWorkspace(caller.user.id);
                    },
                }
            );
        });

        // One name, several names or one removal in the org or the caller's workspace scope, the rest kept as
        // stored. The org paths are `admin` rows like the whole-list PUT; the workspace paths any member's.
        const env = { runtimeOf, config };
        for (const target of NAMED_SCOPES) {
            app.put<{ Params: { name: string } }>(`/api/env/${target.path}/vars/:name`, async (request, reply) => {
                const entry = parseNamedEntry(request.params.name, request.body);
                const write = typeof entry === 'string' ? entry : { upsert: [entry], remove: [] };
                return writeNames(request, reply, env, { ...target, write });
            });
            app.delete<{ Params: { name: string } }>(`/api/env/${target.path}/vars/:name`, async (request, reply) =>
                writeNames(request, reply, env, { ...target, write: parseRemovedName(request.params.name) })
            );
            app.put(`/api/env/${target.path}/vars`, { bodyLimit: BODY_LIMIT }, async (request, reply) => {
                const entries = parseEntries(request.body);
                const write = typeof entries === 'string' ? entries : { upsert: entries, remove: [] };
                return writeNames(request, reply, env, { ...target, write });
            });
        }

        // Org-wide per-repository scope: one configuration per repository, applied to every
        // member's runs in it — the GitHub Actions precedent. An `admin` row, like the org scope.
        app.put('/api/env/repo', { bodyLimit: BODY_LIMIT }, async (request, reply) => {
            const caller = callerOf(request);
            if (!caller) return bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
            const rt = await runtimeOf(request);
            if (!rt) return noEnvStore(reply);
            const store = rt.envVars;

            const validated = await guard(
                reply,
                (e) => request.log.error({ err: e }),
                () =>
                    validatePutRepoRequest(
                        request,
                        rt.repos,
                        {
                            deploymentMode: config.deploymentMode,
                            subscriptionAllowed: subscriptionTokenAllowed(config, orgOf(request)),
                        },
                        (repo) => store.listRepo(repo.owner, repo.name)
                    )
            );
            if (!validated.ok) return reply;
            const parsed = validated.value;
            if (!parsed.ok) return bad(reply, parsed.code, parsed.message, parsed.status);
            const { repo, vars } = parsed;

            const saved = await guard(
                reply,
                (e) => request.log.error({ err: e }),
                async () => {
                    await store.replaceRepo(caller.user.id, repo.owner, repo.name, vars);
                    return store.listRepo(repo.owner, repo.name);
                }
            );
            if (!saved.ok) return reply;
            return reply.code(HTTP_OK).send({ vars: saved.value });
        });
    };

/** The refusal code for a parseVars reason, in one place so the codes stay honest. */
export function varsCode(reason: string): string {
    if (reason.startsWith('at most')) return ERROR_CODES.TOO_MANY_ENV_VARS;
    if (reason.includes('exceeds the limit or contains a newline')) return ERROR_CODES.BAD_ENV_VALUE;
    if (reason.startsWith('secret value for')) return ERROR_CODES.BAD_ENV_VALUE;
    if (reason.includes('exceeds 255 characters')) return ERROR_CODES.BAD_ENV_NAME;
    if (reason.endsWith('is not a legal environment variable name')) return ERROR_CODES.BAD_ENV_NAME;
    if (reason.includes('is reserved by the runner')) return ERROR_CODES.RESERVED_ENV_NAME;
    if (reason === CLOUD_CREDENTIAL_MESSAGE) return ERROR_CODES.CLOUD_CREDENTIAL_REFUSED;
    if (isCredentialRedirectMessage(reason)) return ERROR_CODES.CREDENTIAL_REDIRECT_REFUSED;
    if (reason.includes('only a secret may be left blank')) return ERROR_CODES.BAD_VALUE;
    if (reason.startsWith('variable names must be unique')) return ERROR_CODES.ENV_NAME_CONFLICT;
    return ERROR_CODES.BAD_BODY;
}

/** The refusal every route sends when the caller's org has no env store behind it. */
function noEnvStore(reply: FastifyReply) {
    return bad(reply, ERROR_CODES.ENV_UNAVAILABLE, 'No environment store for this organization', HTTP_UNAVAILABLE);
}
