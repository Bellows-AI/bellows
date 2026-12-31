import { UUID } from '../identifiers.js';
import {
    CLOUD,
    CLOUD_CREDENTIAL_MESSAGE,
    DEFAULT_GATE_FIX_ROUNDS,
    ERROR_CODES,
    EXECUTOR_DESCRIPTION_LIMIT,
    EXECUTOR_TYPES,
    forbiddenCredentialIn,
    isCredentialRedirectMessage,
    MAX_GATE_FIX_ROUNDS,
    credentialRedirectMessage,
    type ProviderConnectionMeta,
    redirectsPlatformCredential,
} from '@factory-ai/core/contract';
import type { DeploymentMode, ErrorCode } from '@factory-ai/core/contract';
import type { FastifyReply } from 'fastify';
import {
    ExecutorConnectionRefusedError,
    ExecutorProviderUnavailableError,
} from '../db/executor-connection-selection.js';
import { ExecutorConfigRefusedError, OwnConfigStaleError } from '../db/executor-own-config.js';
import {
    type DefaultResolution,
    ExecutorDefaultNotFoundError,
    ExecutorDefaultProtectedError,
    ExecutorIdentityError,
    ExecutorSuspendedError,
} from '../db/executor-default-store.js';
import { bad } from './helpers.js';
import type { ProviderConnectionStore } from '../db/provider-connection-store.js';

/**
 * A ceiling on how many executors one person can configure, and (issue 391) on how many
 * organization profiles one organization can hold. Like MAX_REPOS_PER_USER, not a policy about
 * what anybody needs — just the bound that keeps one pasted list from growing without limit.
 */
export const MAX_EXECUTORS_PER_USER = 10;

export const MAX_EXECUTORS_PER_ORG = 10;

/**
 * The one validated executor entry both the personal whole-list PUT and the organization CRUD
 * routes accept (issue 391). Scope and ownership are NOT fields here — they are decided by the
 * route that parses them: the personal PUT writes the caller's rows, the org routes write the
 * organization's, and an entry pretending otherwise is refused before storage, not rewritten.
 */
export interface ExecutorFields {
    name: string;
    type: string;
    config: Record<string, unknown>;
    gateFixRounds: number;
    /** The runner class the profile runs in; null is the driver's default. Checked against the board's classes by the route. */
    runnerClass: string | null;
    /** What the profile is good for; empty when the body names none. */
    description: string;
    /**
     * The provider connection the profile selects, required: every executor has one. Whether the caller may use it
     * and whether its provider runs `type` is the store's, in the write's transaction.
     */
    providerConnectionId: string;
}

/** The personal list's entry: the connection may be null for a carried-back migration-suspended row. */
export type PersonalExecutorFields = Omit<ExecutorFields, 'providerConnectionId'> & {
    providerConnectionId: string | null;
};

/** A refused connection selection answers 409: the body is well formed, the selection conflicts with what exists. */
export const HTTP_CONNECTION_REFUSED = 409;

/** Whether a write failed because its connection selection was refused (`ExecutorConnectionRefusedError`). */
export const isConnectionRefusal = (error: unknown): error is ExecutorConnectionRefusedError =>
    error instanceof ExecutorConnectionRefusedError;

/** One entry's optional stable id, as the personal whole-list PUT takes it: absent, or an executor id. */
export function parseExecutorId(entry: unknown): string | undefined | { refusal: string } {
    const { id } = entry as { id?: unknown };
    if (id === undefined) return undefined;
    if (typeof id === 'string' && UUID.test(id)) return id;
    return { refusal: 'id must be an executor id' };
}

/** A write refused because a default still names the executor answers 409; an id the caller does not own, 400. */
export const HTTP_EXECUTOR_IS_DEFAULT = 409;
const HTTP_BAD_IDENTITY = 400;
const HTTP_CONFLICT_STATUS = 409;
const HTTP_NOT_FOUND_STATUS = 404;

/** The answer for the store's lifecycle refusals (`ExecutorDefaultProtectedError`, `ExecutorIdentityError`); null for any other error. */
export interface LifecycleRefusal {
    code: ErrorCode;
    message: string;
    status: number;
}

export function lifecycleRefusal(error: unknown): LifecycleRefusal | null {
    if (error instanceof ExecutorDefaultProtectedError) {
        return { code: ERROR_CODES.EXECUTOR_IS_DEFAULT, message: error.message, status: HTTP_EXECUTOR_IS_DEFAULT };
    }
    if (error instanceof ExecutorIdentityError) {
        return { code: ERROR_CODES.BAD_BODY, message: error.message, status: HTTP_BAD_IDENTITY };
    }
    // A replacement the store could not use: not an active organization executor of this organization.
    if (error instanceof ExecutorDefaultNotFoundError) {
        return { code: ERROR_CODES.NOT_FOUND, message: error.message, status: HTTP_NOT_FOUND_STATUS };
    }
    if (error instanceof ExecutorSuspendedError) {
        return { code: ERROR_CODES.EXECUTOR_SUSPENDED, message: error.message, status: HTTP_CONFLICT_STATUS };
    }
    // The connection or the row moved under a save that kept retrying: the member reloads and saves again.
    if (error instanceof OwnConfigStaleError) {
        return { code: ERROR_CODES.EXECUTOR_CHANGED, message: STALE_SAVE_MESSAGE, status: HTTP_CONFLICT_STATUS };
    }
    // The claim's own config checks, applied to content the member newly wrote (executor-own-config.ts).
    if (error instanceof ExecutorConfigRefusedError) {
        return { code: ERROR_CODES.BAD_BODY, message: error.message, status: HTTP_BAD_IDENTITY };
    }
    return null;
}

const STALE_SAVE_MESSAGE =
    'The executor or its provider connection was changed by someone else while you saved; reload and try again.';

/** A runner-class refusal answers 422: the body is well formed, the class is not one this board offers. */
export const HTTP_UNPROCESSABLE = 422;

/** The refusal codes a `parseExecutorFields` message can name, in one map for both routes. */
export function executorFieldRefusal(message: string): ErrorCode {
    if (message.startsWith('at most')) return ERROR_CODES.TOO_MANY_EXECUTORS;
    if (message.startsWith('unknown executor type')) return ERROR_CODES.BAD_EXECUTOR_TYPE;
    if (message.startsWith('gateFixRounds')) return ERROR_CODES.BAD_EXECUTOR_ROUNDS;
    if (message.startsWith('runnerClass')) return ERROR_CODES.BAD_RUNNER_CLASS;
    if (message.startsWith('providerConnectionId')) return ERROR_CODES.BAD_BODY;
    if (message === CLOUD_CREDENTIAL_MESSAGE) return ERROR_CODES.CLOUD_CREDENTIAL_REFUSED;
    if (isCredentialRedirectMessage(message)) return ERROR_CODES.CREDENTIAL_REDIRECT_REFUSED;
    return ERROR_CODES.BAD_BODY;
}

/**
 * One entry's gate-repair round limit: optional, a whole number in 0..10, the code
 * default when absent. A refusal message starts with `gateFixRounds` so the code mapping can name
 * it — the same prefix convention the executor-type refusal uses.
 */
function parseGateFixRounds(item: { name?: unknown; gateFixRounds?: unknown }): number | string {
    if (item.gateFixRounds === undefined) return DEFAULT_GATE_FIX_ROUNDS;
    const rounds = item.gateFixRounds;
    if (typeof rounds !== 'number' || !Number.isInteger(rounds) || rounds < 0 || rounds > MAX_GATE_FIX_ROUNDS) {
        return `gateFixRounds for "${item.name}" must be a whole number between 0 and ${MAX_GATE_FIX_ROUNDS}`;
    }
    return rounds;
}

/**
 * One entry's connection id, which every executor needs; or the refusal. `carriedBack` (the personal list's entry
 * naming a stored row by id) also admits null: the store accepts it only for a migration-suspended row, unchanged.
 */
function parseConnectionId(
    item: { name?: unknown; providerConnectionId?: unknown },
    carriedBack: boolean
): string | null | { refusal: string } {
    const id = item.providerConnectionId;
    if (id === null && carriedBack) return null;
    if (typeof id === 'string' && UUID.test(id)) return id;
    return { refusal: `providerConnectionId for "${item.name}" is required and must be a connection id` };
}

/**
 * The optional fields: the runner class (absent meaning null, the driver's default class; the route decides which
 * names it takes) and the provider connection id, or the refusal message.
 */
function parseOptionalFields(
    item: {
        name?: unknown;
        runnerClass?: unknown;
        description?: unknown;
        providerConnectionId?: unknown;
    },
    carriedBack: boolean
): Pick<PersonalExecutorFields, 'runnerClass' | 'description' | 'providerConnectionId'> | string {
    const raw = item.description ?? '';
    const description = typeof raw === 'string' ? raw.trim() : null;
    if (description === null || description.length > EXECUTOR_DESCRIPTION_LIMIT) {
        return `description for "${item.name}" must be text of at most ${EXECUTOR_DESCRIPTION_LIMIT} characters`;
    }
    const runnerClass = item.runnerClass ?? null;
    if (runnerClass !== null && typeof runnerClass !== 'string') {
        return `runnerClass for "${item.name}" must be a runner class name or null`;
    }
    const connection = parseConnectionId(item, carriedBack);
    if (typeof connection === 'object' && connection !== null) return connection.refusal;
    return { runnerClass, description, providerConnectionId: connection };
}

/** The status a `parseExecutorFields` refusal answers with: 422 for a runner class, 400 otherwise. */
export function executorFieldStatus(message: string): number | undefined {
    return message.startsWith('runnerClass') ? HTTP_UNPROCESSABLE : undefined;
}

/**
 * The org routes' runner-class rule: null, or a class this board declares (RUNNER_CLASSES). A refusal
 * names the field and the declared classes; a board declaring none refuses every class.
 */
export function orgRunnerClassRefusal(
    runnerClass: string | null,
    declared: readonly { name: string }[]
): string | null {
    if (runnerClass === null || declared.some((option) => option.name === runnerClass)) return null;
    const names = declared.map((option) => option.name).join(', ');
    return `runnerClass "${runnerClass}" is not a runner class this board declares (${names ? `declared: ${names}` : 'it declares none'})`;
}

/** The personal route's rule: a runner class is an organization admin's choice, on organization profiles only. */
export function personalRunnerClassRefusal(runnerClass: string | null): string | null {
    return runnerClass === null
        ? null
        : 'runnerClass is set on organization profiles only, by an organization admin; a personal profile runs in the default class';
}

/**
 * The fields every executor payload entry carries: the name/type/config shape, the known type and
 * the round limit — and, in cloud mode, no Claude subscription OAuth token anywhere in `config` unless
 * the org may hold one (`subscriptionAllowed`), and no redirect of the deployment's model credential without the member's own key beside it.
 * A string return is the refusal message; the caller stops at the first.
 */
export function parseExecutorFields(
    entry: unknown,
    deploymentMode: DeploymentMode,
    subscriptionAllowed: boolean
): ExecutorFields | string;
export function parseExecutorFields(
    entry: unknown,
    deploymentMode: DeploymentMode,
    subscriptionAllowed: boolean,
    carriedBack: true
): PersonalExecutorFields | string;
export function parseExecutorFields(
    entry: unknown,
    deploymentMode: DeploymentMode,
    subscriptionAllowed: boolean,
    carriedBack = false
): PersonalExecutorFields | string {
    const item = entry as {
        name?: unknown;
        type?: unknown;
        config?: unknown;
        gateFixRounds?: unknown;
        runnerClass?: unknown;
        description?: unknown;
        providerConnectionId?: unknown;
    };
    if (typeof item?.name !== 'string' || typeof item?.type !== 'string') {
        return 'each entry must be { name: string, type: string, config: object }';
    }
    if (typeof item.config !== 'object' || item.config === null || Array.isArray(item.config)) {
        return `config for "${item.name}" must be a JSON object`;
    }
    if (!(EXECUTOR_TYPES as readonly string[]).includes(item.type)) {
        return `unknown executor type "${item.type}" (known: ${EXECUTOR_TYPES.join(', ')})`;
    }
    // A carried-back migration row is judged by the store against the stored row, which it must equal: the content
    // rules are for what a member newly writes, and a row the migration suspended may still hold what they refuse.
    const carried =
        carriedBack && item.providerConnectionId === null && typeof (entry as { id?: unknown }).id === 'string';
    if (!carried && !subscriptionAllowed && forbiddenCredentialIn(undefined, item.config) !== null) {
        return CLOUD_CREDENTIAL_MESSAGE;
    }
    const redirect =
        !carried && deploymentMode === CLOUD ? redirectsPlatformCredential(undefined, item.config, item.type) : null;
    if (redirect !== null) return credentialRedirectMessage(redirect);
    const gateFixRounds = parseGateFixRounds(item);
    if (typeof gateFixRounds === 'string') return gateFixRounds;
    const optional = parseOptionalFields(
        item,
        carried || (carriedBack && typeof (entry as { id?: unknown }).id === 'string')
    );
    if (typeof optional === 'string') return optional;
    return {
        name: item.name,
        type: item.type,
        config: item.config as Record<string, unknown>,
        gateFixRounds,
        ...optional,
    };
}

/**
 * The connections the member may see (their own and the organization's), keyed by id: what an executor row's connection
 * fields are read from. A board with no connection store answers none, so a row's reference reads as hidden.
 */
export async function visibleConnections(
    store: ProviderConnectionStore | undefined,
    userId: string
): Promise<ReadonlyMap<string, ProviderConnectionMeta>> {
    if (!store) return new Map();
    return new Map((await store.listFor(userId)).map((connection) => [connection.id, connection]));
}

/**
 * The 409 a refused connection selection answers: `PROVIDER_CONNECTION_REFUSED`, or `PROVIDER_UNAVAILABLE` with the
 * provider `reason` when the connection cannot run (deactivated, not allowed).
 */
export function connectionRefusedReply(reply: FastifyReply, error: ExecutorConnectionRefusedError): FastifyReply {
    const reason = error instanceof ExecutorProviderUnavailableError ? { reason: error.cantRun } : {};
    return reply.code(HTTP_CONNECTION_REFUSED).send({ error: error.message, code: error.code, ...reason });
}

/** The answer for a selection the store refused: a target the owner may not select is a 404, a suspended one a 409. */
export function selectionRefusal(reply: FastifyReply, error: unknown, what: string): FastifyReply | null {
    if (error instanceof ExecutorSuspendedError) {
        return bad(
            reply,
            ERROR_CODES.EXECUTOR_SUSPENDED,
            `${what} is suspended; resume it before making it the default`,
            HTTP_CONFLICT_STATUS
        );
    }
    if (isConnectionRefusal(error)) return connectionRefusedReply(reply, error);
    if (error instanceof ExecutorDefaultNotFoundError) {
        return bad(reply, ERROR_CODES.NOT_FOUND, `${what} is not available to you`, HTTP_NOT_FOUND_STATUS);
    }
    return null;
}

/**
 * The explicit word on the selections naming an organization executor that is being deleted or demoted: `clearDefaults`
 * clears them, `replaceDefaultsWith` re-points them at another organization executor. Read from the query of a DELETE
 * or the body of the scope route; absent is `undefined` (the write refuses while any selection names the executor),
 * and both at once, or a malformed id, is the refusal message.
 */
export function parseDefaultResolution(source: {
    clearDefaults?: unknown;
    replaceDefaultsWith?: unknown;
}): DefaultResolution | undefined | { refusal: string } {
    const clear = source.clearDefaults === true || source.clearDefaults === 'true';
    const replacement = source.replaceDefaultsWith;
    if (replacement === undefined) return clear ? { clear: true } : undefined;
    if (clear) return { refusal: 'clearDefaults and replaceDefaultsWith are exclusive' };
    if (typeof replacement === 'string' && UUID.test(replacement)) return { replaceWith: replacement };
    return { refusal: 'replaceDefaultsWith must be an organization executor id' };
}
