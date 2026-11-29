import {
    ADMIN_ROLE,
    ERROR_CODES,
    type ProviderConnectionMeta,
    type ProviderConnectionModels,
    subscriptionTokenAllowed,
} from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerOf, orgOf } from '../auth/plugin.js';
import type { Caller } from '../auth/store.js';
import type { ProviderConnectionStore } from '../db/provider-connection-store.js';
import type { AppConfig } from '../config.js';
import type { OrgRegistry } from '../orgs.js';
import type { ProviderKeys, VerifyAnswer } from '../provider-keys/verify.js';
import { bad } from './helpers.js';

/** What the provider connection routes share: the caller's context, the discovery read, the refusal shapes. */

/** No payload past an id needs more than a control route's headroom. */
export const CONTROL_BODY_LIMIT = 4096;
export const HTTP_OK = 200;
export const HTTP_CREATED = 201;
export const HTTP_UNAUTHORIZED = 401;
export const HTTP_FORBIDDEN = 403;
export const HTTP_NOT_FOUND = 404;
export const HTTP_CONFLICT = 409;
export const HTTP_UNAVAILABLE = 503;
export const HTTP_TOO_MANY = 429;

export const refusal = (error: string, code: string = ERROR_CODES.BAD_BODY): { error: string; code: string } => ({
    error,
    code,
});

export interface Context {
    readonly store: ProviderConnectionStore;
    readonly caller: Caller;
    readonly admin: boolean;
}

/** The store and caller every route needs — or null once the refusal is sent. */
export async function contextOf(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply
): Promise<Context | null> {
    const caller = callerOf(request);
    if (!caller) {
        bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
        return null;
    }
    const rt = await orgs.for(orgOf(request));
    if (!rt?.providerConnections) {
        bad(
            reply,
            ERROR_CODES.PROVIDER_CONNECTIONS_UNAVAILABLE,
            'No provider connection store for this organization',
            HTTP_UNAVAILABLE
        );
        return null;
    }
    return { store: rt.providerConnections, caller, admin: caller.role === ADMIN_ROLE };
}

export const noSuchConnection = (reply: FastifyReply) =>
    reply.code(HTTP_NOT_FOUND).send({ error: 'No such provider connection' });

/** The `:id` path segment, or null once the BAD_ID refusal is sent. */
export function idParam(request: FastifyRequest, reply: FastifyReply): string | null {
    const { id } = request.params as { id?: string };
    if (typeof id !== 'string' || !id) {
        bad(reply, ERROR_CODES.BAD_ID, 'id must be a string');
        return null;
    }
    return id;
}

/**
 * Provider connection routes: the metadata list every member reads (own + org), the writes the
 * scope gates (personal any member, org an admin), and — with a checker wired — the discovery read
 * that spends a stored key against its provider.
 */
export interface ProviderConnectionRoutesDeps {
    readonly orgs: OrgRegistry;
    /** Cloud refuses a `subscription` connection at create, unless the org is in `cloudSubscriptionOrgIds`. */
    readonly deploymentMode: AppConfig['deploymentMode'];
    readonly cloudSubscriptionOrgIds: AppConfig['cloudSubscriptionOrgIds'];
    /** The provider key check behind discovery; absent, the models route does not exist. */
    readonly providerKeys: ProviderKeys | undefined;
    readonly now?: (() => number) | undefined;
}

/** Discovery's answer from the check's verdict: the catalog, the credit-only providers, or the failure. */
export function discoveryOf(verdict: VerifyAnswer): ProviderConnectionModels {
    if (!verdict.ok) return { state: 'failed', code: verdict.code, message: verdict.message };
    if (verdict.models !== undefined) return { state: 'listed', models: verdict.models };
    return {
        state: 'unsupported',
        ...(verdict.creditUsd !== undefined ? { creditUsd: verdict.creditUsd } : {}),
        ...(verdict.budget ? { budget: verdict.budget } : {}),
    };
}

/**
 * Discovery on a stored connection's key, the one read the models route and the move's reset share. A subscription
 * token has no read to make with it: no discovery, no provider call. The member going away ends the check: the
 * signal reaches the lookup and the request, and the check's own deadline bounds it.
 */
export async function discover(
    deps: ProviderConnectionRoutesDeps,
    request: FastifyRequest,
    reply: FastifyReply,
    { connection, key }: { connection: ProviderConnectionMeta; key: string }
): Promise<ProviderConnectionModels> {
    if (connection.provider === 'subscription') return { state: 'unsupported' };
    const abort = new AbortController();
    reply.raw.once('close', () => {
        if (!reply.raw.writableFinished) abort.abort();
    });
    const checked = await deps.providerKeys!.verify(
        {
            provider: connection.provider,
            key,
            baseUrl: connection.baseUrl ?? undefined,
            subscriptionAllowed: subscriptionTokenAllowed(deps, orgOf(request)),
        },
        abort.signal
    );
    return discoveryOf(checked);
}
