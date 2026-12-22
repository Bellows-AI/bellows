import { ADMIN_ROLE, ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { callerOf, orgOf } from '../auth/plugin.js';
import { UUID } from '../identifiers.js';
import type { OrgConnectionFailure } from '../db/org-connections.js';
import type { OrgRegistry } from '../orgs.js';
import { bad } from './helpers.js';
import { guard } from '../error-handler.js';

/**
 * Managed connector connections: which Jira sites an org's tasks may reach, and as whom. This file is who may list or
 * delete one; a connection is made by the OAuth authorization flow (`integrations.ts`) or, for the whole organization, by an admin here with a service account's token, what a task may do with it is
 * the gateway's (docs/gateway-connections.md), and the token is never in a response.
 */

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
const EMAIL_LIMIT = 320;
const TOKEN_LIMIT = 4096;
const HTTP_NO_CONTENT = 204;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;

const signInRequired = (reply: FastifyReply) =>
    reply.code(HTTP_UNAUTHORIZED).send({ error: 'Sign in required', code: ERROR_CODES.UNAUTHENTICATED });

/** Destroys the SecretStore secret of a grant a disconnect just revoked; the integration runtime supplies it. */
export type DestroyRevokedSecret = (orgId: string, grantId: string) => Promise<{ ok: boolean; reason?: string }>;

const ORG_REFUSALS: Record<OrgConnectionFailure, { status: number; code: string; error: string }> = {
    'bad-site': {
        status: HTTP_BAD_REQUEST,
        code: ERROR_CODES.BAD_BODY,
        error: 'site must be a <name>.atlassian.net host',
    },
    'site-unknown': {
        status: HTTP_UNPROCESSABLE,
        code: ERROR_CODES.JIRA_SITE_UNKNOWN,
        error: 'Jira does not know this site',
    },
    'token-rejected': {
        status: HTTP_UNPROCESSABLE,
        code: ERROR_CODES.JIRA_TOKEN_REJECTED,
        error: 'Jira refused this email and token',
    },
    exists: {
        status: HTTP_CONFLICT,
        code: ERROR_CODES.ORG_CONNECTION_EXISTS,
        error: 'The organization already has a connection for this site',
    },
    unavailable: {
        status: HTTP_UNAVAILABLE,
        code: ERROR_CODES.PROVIDER_UNAVAILABLE,
        error: 'Jira or the secret store did not answer; try again',
    },
    'not-found': { status: HTTP_NOT_FOUND, code: ERROR_CODES.NOT_FOUND, error: 'No such organization connection' },
};

/** The email and token of an organization connection body (and the site and provider on create), or null. */
function orgBody(body: unknown, create: boolean): { site: string; email: string; token: string } | null {
    if (typeof body !== 'object' || body === null) return null;
    const { provider, site, email, token } = body as Record<string, unknown>;
    if (create && (provider !== 'jira' || typeof site !== 'string')) return null;
    if (typeof email !== 'string' || email.length > EMAIL_LIMIT || !email.includes('@')) return null;
    if (typeof token !== 'string' || token === '' || token.length > TOKEN_LIMIT) return null;
    return { site: typeof site === 'string' ? site : '', email, token };
}

export interface ConnectionRoutesDeps {
    orgs: OrgRegistry;
    destroyRevokedSecret?: DestroyRevokedSecret | undefined;
}

/**
 * A delete that matched no personal connection may still name the organization's: only an admin removes it. True when
 * the id is an organization connection and the reply is sent.
 */
async function removeOrgConnection(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply,
    caller: NonNullable<ReturnType<typeof callerOf>>
): Promise<boolean> {
    const id = (request.params as { id: string }).id;
    const orgStore = (await orgs.for(orgOf(request)))?.orgConnections;
    if (!orgStore || !(await orgStore.isOrgConnection(id))) return false;
    if (caller.role !== ADMIN_ROLE) {
        bad(reply, ERROR_CODES.FORBIDDEN, 'Only an admin removes an organization connection', HTTP_FORBIDDEN);
        return true;
    }
    const ended = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'organization connection delete failed'),
        () => orgStore.remove(id, { actorUserId: caller.user.id })
    );
    if (!ended.ok) return true;
    if (!ended.value) return false;
    reply.code(HTTP_NO_CONTENT).send();
    return true;
}

/** An admin's write on the organization's connection: the caller, the store and the parsed body, or the refusal sent. */
async function orgWrite(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply, create: boolean) {
    const caller = callerOf(request);
    if (!caller) {
        await signInRequired(reply);
        return null;
    }
    if (caller.role !== ADMIN_ROLE) {
        bad(reply, ERROR_CODES.FORBIDDEN, 'Only an admin configures an organization connection', HTTP_FORBIDDEN);
        return null;
    }
    const parsed = orgBody(request.body, create);
    if (!parsed) {
        bad(
            reply,
            ERROR_CODES.BAD_BODY,
            create ? 'Body must be { provider: "jira", site, email, token }' : 'Body must be { email, token }'
        );
        return null;
    }
    const store = (await orgs.for(orgOf(request)))?.orgConnections;
    if (!store) {
        bad(reply, ERROR_CODES.CONNECTIONS_UNAVAILABLE, 'No connection store for this organization', HTTP_UNAVAILABLE);
        return null;
    }
    return { caller, store, parsed };
}

function registerOrgRoutes(app: FastifyInstance, orgs: OrgRegistry): void {
    app.post('/api/connections/organization', async (request, reply) => {
        const ctx = await orgWrite(orgs, request, reply, true);
        if (!ctx) return reply;
        const answer = await guard(
            reply,
            (e) => request.log.error({ err: e }, 'organization connection create failed'),
            () => ctx.store.create({ ...ctx.parsed, actorUserId: ctx.caller.user.id })
        );
        if (!answer.ok) return reply;
        if (!answer.value.ok) {
            const refusal = ORG_REFUSALS[answer.value.reason];
            return bad(reply, refusal.code, refusal.error, refusal.status);
        }
        return reply.code(HTTP_CREATED).send({ connection: answer.value.view });
    });
    app.put('/api/connections/organization/:id', async (request, reply) => {
        const ctx = await orgWrite(orgs, request, reply, false);
        if (!ctx) return reply;
        const id = (request.params as { id: string }).id;
        if (!UUID.test(id)) return bad(reply, ERROR_CODES.BAD_ID, 'connection id must be a uuid');
        const answer = await guard(
            reply,
            (e) => request.log.error({ err: e }, 'organization connection rotate failed'),
            () =>
                ctx.store.rotate(id, {
                    email: ctx.parsed.email,
                    token: ctx.parsed.token,
                    actorUserId: ctx.caller.user.id,
                })
        );
        if (!answer.ok) return reply;
        if (!answer.value.ok) {
            const refusal = ORG_REFUSALS[answer.value.reason];
            return bad(reply, refusal.code, refusal.error, refusal.status);
        }
        return reply.code(HTTP_OK).send({ connection: answer.value.view });
    });
}

export function connectionRoutes({ orgs, destroyRevokedSecret }: ConnectionRoutesDeps): FastifyPluginAsync {
    /** The caller and their org's store, or the refusal already sent. */
    const resolve = async (request: FastifyRequest, reply: FastifyReply) => {
        const caller = callerOf(request);
        if (!caller) {
            await signInRequired(reply);
            return null;
        }
        const store = (await orgs.for(orgOf(request)))?.connections;
        if (!store) {
            bad(
                reply,
                ERROR_CODES.CONNECTIONS_UNAVAILABLE,
                'No connection store for this organization',
                HTTP_UNAVAILABLE
            );
            return null;
        }
        return { caller, store };
    };

    const remove = async (request: FastifyRequest, reply: FastifyReply) => {
        const ctx = await resolve(request, reply);
        if (!ctx) return reply;
        const id = (request.params as { id: string }).id;
        if (!UUID.test(id)) return bad(reply, ERROR_CODES.BAD_ID, 'connection id must be a uuid');
        const removed = await guard(
            reply,
            (e) => request.log.error({ err: e }, 'connection delete failed'),
            () => ctx.store.disconnect(id, { userId: ctx.caller.user.id })
        );
        if (!removed.ok) return reply;
        if (!removed.value.disconnected) {
            if (await removeOrgConnection(orgs, request, reply, ctx.caller)) return reply;
            return reply
                .code(HTTP_NOT_FOUND)
                .send({ error: 'No such connection you may delete', code: ERROR_CODES.NOT_FOUND });
        }
        const revoked = removed.value.revokedGrantId;
        if (revoked && destroyRevokedSecret) await destroyAfterCommit(request, orgOf(request), revoked);
        return reply.code(HTTP_NO_CONTENT).send();
    };

    /**
     * Best effort, after the disconnect committed: the answer is 204 whatever happens here, because the background
     * recovery pass destroys any revoked grant's secret that this call did not. Logs a closed code, never an error.
     */
    const destroyAfterCommit = async (request: FastifyRequest, orgId: string, grantId: string): Promise<void> => {
        try {
            const result = await destroyRevokedSecret?.(orgId, grantId);
            if (result && !result.ok)
                request.log.warn({ grantId, code: result.reason }, 'grant secret destroy deferred');
        } catch {
            request.log.warn({ grantId, code: 'destroy-threw' }, 'grant secret destroy deferred');
        }
    };

    return async (app) => {
        registerOrgRoutes(app, orgs);
        app.get('/api/connections', async (request, reply) => {
            const ctx = await resolve(request, reply);
            if (!ctx) return reply;
            const listed = await guard(
                reply,
                (e) => request.log.error({ err: e }, 'connection list failed'),
                () => ctx.store.list(ctx.caller.user.id)
            );
            if (!listed.ok) return reply;
            return reply.code(HTTP_OK).send({ connections: listed.value });
        });
        app.delete('/api/connections/:id', remove);
    };
}
