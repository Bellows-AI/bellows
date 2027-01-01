import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyPluginAsync } from 'fastify';
import { mintInviteToken } from '../auth/invite-store.js';
import { callerOf } from '../auth/plugin.js';
import type { AuthStore } from '../auth/store.js';
import type { AuthConfig } from '../config.js';
import { guard } from '../error-handler.js';
import { bad } from './helpers.js';

const HTTP_CREATED = 201;
const HTTP_UNAUTHORIZED = 401;
/** 30 days. */
const INVITE_TTL_MS = 2_592_000_000;

/**
 * `POST /api/operator/invites` mints a one-time sign-up link (docs/api.md), shown this once. An `operator` row in
 * ROUTE_CLASSES, so the auth hook refuses anyone `OPERATOR_GITHUB_IDS` does not name before this runs.
 */
export const operatorInviteRoutes =
    ({ store, auth }: { store: AuthStore; auth: AuthConfig }): FastifyPluginAsync =>
    async (app) => {
        if (auth.mode !== 'github') return;
        app.post('/api/operator/invites', async (request, reply) => {
            const caller = callerOf(request);
            if (!caller) return bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
            const token = mintInviteToken();
            const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
            const done = await guard(
                reply,
                (e) => request.log.error(e),
                async () => {
                    await store.createInvite(token, caller.user.id, expiresAt);
                    return true;
                }
            );
            if (!done) return reply;
            const url = `${auth.publicUrl}/api/auth/github?invite=${token}`;
            return reply.code(HTTP_CREATED).send({ url, expiresAt: expiresAt.toISOString() });
        });
    };
