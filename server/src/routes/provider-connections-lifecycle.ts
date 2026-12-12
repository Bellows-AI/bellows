import { ERROR_CODES, PROVIDER_CANT_RUN_MESSAGE, subscriptionTokenAllowed } from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { createRateLimiter } from '../oauth/rate-limit.js';
import { orgOf } from '../auth/plugin.js';
import type { OrgRegistry } from '../orgs.js';
import { guard } from '../error-handler.js';
import { bad, body as jsonBody } from './helpers.js';
import {
    type Context,
    contextOf,
    discover,
    HTTP_CONFLICT,
    HTTP_FORBIDDEN,
    HTTP_OK,
    HTTP_TOO_MANY,
    HTTP_UNAVAILABLE,
    idParam,
    noSuchConnection,
    type ProviderConnectionRoutesDeps,
    refusal,
} from './provider-connections-shared.js';

/**
 * Provider connection lifecycle (docs/api.md): deactivating a connection (the key is kept) and moving its executors to
 * another connection while deleting it. Both are the connection's owner's act, or an admin's for an org row.
 */

/** Deactivation and reactivation: the owner's act, or an admin's for an org row. The key is kept either way. */
export async function handleDeactivation(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply,
    deactivate: boolean
) {
    const ctx = await contextOf(orgs, request, reply);
    if (!ctx) return reply;
    const id = idParam(request, reply);
    if (id === null) return reply;
    const existing = await guard(
        reply,
        (e) => request.log.error({ err: e }),
        () => ctx.store.forUser(ctx.caller.user.id, id)
    );
    if (!existing.ok) return reply;
    if (!existing.value) return noSuchConnection(reply);
    if (existing.value.scope === 'org' && !ctx.admin) {
        return bad(reply, ERROR_CODES.FORBIDDEN, 'Only an admin configures an organization connection', HTTP_FORBIDDEN);
    }
    const changed = await guard(
        reply,
        (e) => request.log.error({ err: e }),
        () =>
            ctx.store.setDeactivated(
                existing.value!.scope === 'org' ? null : ctx.caller.user.id,
                id,
                deactivate ? ctx.caller.user.id : null
            )
    );
    if (!changed.ok) return reply;
    if (!changed.value) return noSuchConnection(reply);
    return reply.code(HTTP_OK).send(changed.value);
}

/** The `{ targetId }` body of a move, or the refusal. */
function parseMove(raw: unknown): { targetId: string } | { error: string; code: string } {
    const fields = jsonBody(raw);
    const extra = Object.keys(fields).find((name) => name !== 'targetId');
    if (extra !== undefined) return refusal(`unknown field ${extra}`);
    if (typeof fields.targetId !== 'string' || fields.targetId === '') return refusal('targetId must be a string');
    return { targetId: fields.targetId };
}

/** The move's source and target, or null once the refusal is sent: the right to act on the source comes before any target key is unsealed. */
async function readMoveEnds(
    { ctx, request, reply }: { ctx: Context; request: FastifyRequest; reply: FastifyReply },
    id: string,
    targetId: string
) {
    const viewer = ctx.caller.user.id;
    const sourceRead = await guard(
        reply,
        (e) => request.log.error({ err: e }),
        () => ctx.store.forUser(viewer, id)
    );
    if (!sourceRead.ok) return null;
    const source = sourceRead.value;
    if (!source) {
        noSuchConnection(reply);
        return null;
    }
    if (source.scope === 'org' && !ctx.admin) {
        bad(reply, ERROR_CODES.FORBIDDEN, 'Only an admin configures an organization connection', HTTP_FORBIDDEN);
        return null;
    }
    const targetRead = await guard(
        reply,
        (e) => request.log.error({ err: e }),
        () => ctx.store.credentialFor(viewer, targetId)
    );
    if (!targetRead.ok) return null;
    const target = targetRead.value;
    if (!target) {
        noSuchConnection(reply);
        return null;
    }
    return { source, target };
}

/**
 * Move and remove: the executors selecting this connection move to the target and the connection is deleted, in one
 * transaction. The target's live models are read BEFORE it, through the discovery the models route uses: a failed read
 * answers 503 and moves nothing — never an empty list that would reset every model.
 */
export async function handleMoveAndRemove(
    deps: ProviderConnectionRoutesDeps,
    limiter: ReturnType<typeof createRateLimiter>,
    request: FastifyRequest,
    reply: FastifyReply
) {
    reply.header('cache-control', 'no-store');
    const ctx = await contextOf(deps.orgs, request, reply);
    if (!ctx) return reply;
    const id = idParam(request, reply);
    if (id === null) return reply;
    const parsed = parseMove(request.body);
    if ('error' in parsed) return bad(reply, parsed.code, parsed.error);
    if (parsed.targetId === id) return bad(reply, ERROR_CODES.BAD_BODY, 'the target must be another connection');
    const viewer = ctx.caller.user.id;
    const ends = await readMoveEnds({ ctx, request, reply }, id, parsed.targetId);
    if (!ends) return reply;
    const { source, target } = ends;
    // A used-up budget is not a refusal here: the executors move and show Can't run there until it clears.
    const { cantRun } = target.connection;
    if (cantRun && cantRun.reason !== 'budget_exhausted') return unavailable(reply, cantRun.reason);
    const verdict = limiter.hit(`${ctx.caller.org.id}:${viewer}`);
    if (!verdict.ok) {
        reply.header('retry-after', String(verdict.retryAfterSeconds));
        return bad(reply, ERROR_CODES.RATE_LIMITED, 'Too many requests; try again shortly', HTTP_TOO_MANY);
    }
    const models = await guard(
        reply,
        (e) => request.log.error({ err: e }),
        () => discover(deps, request, reply, target)
    );
    if (!models.ok) return reply;
    if (models.value.state === 'failed') {
        return bad(
            reply,
            ERROR_CODES.PROVIDER_CONNECTIONS_UNAVAILABLE,
            "The target's models could not be read, so nothing was moved. Try again.",
            HTTP_UNAVAILABLE
        );
    }
    const list = models.value;
    const moved = await guard(
        reply,
        (e) => request.log.error({ err: e }),
        () =>
            ctx.store.moveAndRemove({
                owner: source.scope === 'org' ? null : viewer,
                id,
                targetId: parsed.targetId,
                viewer,
                models: list.state === 'listed' ? list : { state: 'unsupported' },
            })
    );
    if (!moved.ok) return reply;
    const result = moved.value;
    switch (result.outcome) {
        case 'source-missing':
            return noSuchConnection(reply);
        case 'target-missing':
            return bad(
                reply,
                ERROR_CODES.PROVIDER_CONNECTION_REFUSED,
                'The target connection no longer exists or is not available to you; nothing was moved.',
                HTTP_CONFLICT
            );
        case 'target-unavailable':
            return unavailable(reply, result.reason);
        case 'refused':
            return reply.code(HTTP_CONFLICT).send({
                error: `${result.refusal.message} Nothing was moved.`,
                code: ERROR_CODES.PROVIDER_CONNECTION_REFUSED,
                reason: result.refusal.reason,
                executor: result.executor,
            });
        case 'removed':
            return reply.code(HTTP_OK).send({
                id,
                removed: true,
                targetId: parsed.targetId,
                moved: result.moved,
                otherMoved: result.otherMoved,
            });
    }
}

const unavailable = (reply: FastifyReply, reason: keyof typeof PROVIDER_CANT_RUN_MESSAGE) =>
    reply
        .code(HTTP_CONFLICT)
        .send({ error: PROVIDER_CANT_RUN_MESSAGE[reason], code: ERROR_CODES.PROVIDER_UNAVAILABLE, reason });

/**
 * The live check of a stored key (docs/api.md): the connection's key is spent against its provider once. A "refused"
 * answer marks the connection key-rejected with the provider's message, a pass clears the mark, and every other answer
 * (unreachable, unreadable, no credit, a subscription token with no read to make) changes nothing — only an explicit
 * refusal is evidence. The write is guarded by the key version the check read, so a rotation landing during the check
 * is never marked by the old key's answer. The owner's act, or an admin's for an org row, like deactivation.
 */
export async function handleVerifyConnection(
    deps: ProviderConnectionRoutesDeps,
    limiter: ReturnType<typeof createRateLimiter>,
    request: FastifyRequest,
    reply: FastifyReply
) {
    reply.header('cache-control', 'no-store');
    const ctx = await contextOf(deps.orgs, request, reply);
    if (!ctx) return reply;
    const id = idParam(request, reply);
    if (id === null) return reply;
    const verdict = limiter.hit(`${ctx.caller.org.id}:${ctx.caller.user.id}`);
    if (!verdict.ok) {
        reply.header('retry-after', String(verdict.retryAfterSeconds));
        return bad(reply, ERROR_CODES.RATE_LIMITED, 'Too many key checks; try again shortly', HTTP_TOO_MANY);
    }
    const found = await guard(
        reply,
        (e) => request.log.error({ err: e }),
        () => ctx.store.credentialFor(ctx.caller.user.id, id)
    );
    if (!found.ok) return reply;
    if (!found.value) return noSuchConnection(reply);
    const { connection, key, keyVersion } = found.value;
    if (connection.scope === 'org' && !ctx.admin) {
        return bad(reply, ERROR_CODES.FORBIDDEN, 'Only an admin configures an organization connection', HTTP_FORBIDDEN);
    }
    const abort = new AbortController();
    reply.raw.once('close', () => {
        if (!reply.raw.writableFinished) abort.abort();
    });
    const answer = await deps.providerKeys!.verify(
        {
            provider: connection.provider,
            key,
            baseUrl: connection.baseUrl ?? undefined,
            subscriptionAllowed: subscriptionTokenAllowed(deps, orgOf(request)),
        },
        abort.signal
    );
    const stored = await recordCheck({ store: ctx.store, reply, request }, { connection, id, keyVersion }, answer);
    if (!stored) return reply;
    const current = await guard(
        reply,
        (e) => request.log.error({ err: e }),
        () => ctx.store.forUser(ctx.caller.user.id, id)
    );
    if (!current.ok) return reply;
    if (!current.value) return noSuchConnection(reply);
    return reply.code(HTTP_OK).send({ ...answer, connection: current.value });
}

/**
 * Writes what a live check proved: a refusal marks, a pass clears, anything else is no evidence. A subscription token's
 * check is its format only (no provider answered), so it is none either way. False once a failure was answered.
 */
async function recordCheck(
    { store, reply, request }: { store: Context['store']; reply: FastifyReply; request: FastifyRequest },
    key: { connection: { provider: string }; id: string; keyVersion: string },
    answer: { ok: true } | { ok: false; code: string; message: string }
): Promise<boolean> {
    const refused = !answer.ok && answer.code === ERROR_CODES.INVALID_KEY;
    if (key.connection.provider === 'subscription' || !(answer.ok || refused)) return true;
    const written = await guard(
        reply,
        (e) => request.log.error({ err: e }),
        () => store.setKeyRejection(key.id, key.keyVersion, answer.ok ? null : answer.message)
    );
    return written.ok;
}
