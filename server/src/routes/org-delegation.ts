import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyPluginAsync } from 'fastify';
import { callerOf } from '../auth/plugin.js';
import { guard } from '../error-handler.js';
import type { OrgRegistry } from '../orgs.js';
import { bad } from './helpers.js';

/**
 * `GET /api/org/delegation`: whether repository-free tasks of the caller's organization may start other tasks (any
 * member reads it); `PUT` sets it (class `none`, role `admin`, like the other writes under `/api/org`: an administrator's session, personal token or full-access API token reaches it, a scoped grant or a task token does not: `route-class.ts`). A failed read is a 503,
 * never a value.
 */

const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_UNAVAILABLE = 503;

export const orgDelegationRoutes =
    ({ orgs }: { orgs: OrgRegistry }): FastifyPluginAsync =>
    async (app) => {
        const delegationOf = async (orgId: string) => (await orgs.for(orgId))?.delegation;
        const unavailable = (reply: Parameters<typeof bad>[0]) =>
            bad(
                reply,
                ERROR_CODES.WORKSPACE_UNAVAILABLE,
                'No delegation setting for this organization',
                HTTP_UNAVAILABLE
            );

        app.get('/api/org/delegation', async (request, reply) => {
            const caller = callerOf(request);
            if (!caller) return bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
            const delegation = await delegationOf(caller.org.id);
            if (!delegation) return unavailable(reply);
            const read = await guard(
                reply,
                (e) => request.log.error({ err: e }, 'delegation read failed'),
                () => delegation.enabled()
            );
            if (!read.ok) return reply;
            return reply.send({ enabled: read.value });
        });

        app.put('/api/org/delegation', async (request, reply) => {
            const caller = callerOf(request);
            if (!caller) return bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
            const enabled = (request.body as { enabled?: unknown } | null)?.enabled;
            if (typeof enabled !== 'boolean') {
                return bad(reply, ERROR_CODES.BAD_BODY, 'enabled must be true or false', HTTP_BAD_REQUEST);
            }
            const delegation = await delegationOf(caller.org.id);
            if (!delegation) return unavailable(reply);
            const set = await guard(
                reply,
                (e) => request.log.error({ err: e }, 'delegation write failed'),
                () => delegation.set(caller.user.id, enabled)
            );
            if (!set.ok) return reply;
            return reply.send({ enabled: set.value.enabled });
        });
    };
