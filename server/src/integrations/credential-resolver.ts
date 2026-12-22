import {
    jiraScopesFor,
    type Credential,
    type IntegrationOutcome,
    type UnavailableReason,
} from '@factory-ai/core/integrations';
import type { Sql } from 'postgres';
import { grantless, grantStanding } from '../db/binding-standing.js';
import { grantSecretIdentity } from '../db/connection-grants.js';
import { markOrgConnectionRejected, readOrgConnectionToken } from '../db/org-connections.js';
import type { SecretRef, SecretStore, SecretVersion } from '../secrets/secret-store.js';
import { authorityScopes, decodeGrantPayload, type GrantPayload } from './grant-credentials.js';
import type { GrantLineage } from './grant-lineage.js';
import { jiraBasicCredential } from './jira-service-account.js';
import type { OAuthProviderLookup } from './oauth-provider.js';
import { isTrustedContext, type TrustedIntegrationContext } from './trusted-context.js';

/**
 * A frozen binding becomes a short-lived credential, or a closed outcome. The read that decides runs twice: once
 * before the SecretStore is touched, so a disconnect blocks resolution at once, and once more after a secret read
 * or a refresh, so a disconnect that landed meanwhile never hands out a token. An answer that is not a confirmed
 * value (a thrown query or read, a version mismatch, a payload that does not decode) is `unavailable`, never
 * "missing": absence is only what a successful query of the binding says.
 */
export type ResolveResult =
    | {
          ok: true;
          credential: Credential;
          /** The authorization scheme; Bearer when absent. */
          scheme?: 'Basic';
          /** Present for an organization connection: marks it rejected, guarded by the secret reference this answer used. */
          markRejected?: () => Promise<void>;
          /** The binding's selected resource, as labelled when it was chosen; null when none was. Not enforced here. */
          resource: string | null;
          /** What the holder may do with the token: server-side facts the portable `Credential` does not carry. */
          lifecycle: { refreshable: boolean; revocable: boolean };
      }
    | { ok: false; outcome: IntegrationOutcome };

export interface CredentialResolverDeps {
    sql: Sql;
    orgId: string;
    secrets: SecretStore;
    lineage: GrantLineage;
    /** Tells a token's lifecycle: whether the provider can refresh it and revoke it by token. */
    providers?: OAuthProviderLookup | undefined;
    /** A token expiring within this window is refreshed first. */
    skewMs?: number;
    readDeadlineMs?: number;
    now?: () => number;
}

export interface ResolveRequest {
    rootJobId: string;
    connectionId: string;
}

interface BindingRow {
    provider: string;
    b_resource: string | null;
    b_grant_id: string | null;
    b_authority: unknown;
    c_status: string | null;
    c_credential: string | null;
    c_principal: string | null;
    c_grant_id: string | null;
    delegated: boolean;
    g_id: string | null;
    g_principal: string | null;
    g_provider: string | null;
    g_status: string | null;
    g_version: string | null;
    g_authority: unknown;
    g_secret_ref: string | null;
    g_secret_version: string | null;
    b_access: string | null;
    c_access: string | null;
    c_email: string | null;
    c_secret_ref: string | null;
    c_secret_version: string | null;
    c_rejected: boolean;
}

type Refusal = { ok: false; outcome: IntegrationOutcome };

type Checked =
    | {
          ok: true;
          grant: { id: string; provider: string; ref: string; version: string; scopes: string[]; principal: string };
          resource: string | null;
      }
    | {
          ok: true;
          account: { ref: string; version: string; email: string; access: 'read' | 'write' };
          resource: string | null;
      }
    | { ok: false; outcome: IntegrationOutcome };

const DEFAULT_SKEW_MS = 60_000;
const DEFAULT_READ_DEADLINE_MS = 5_000;

const unavailable = (reason: UnavailableReason): { ok: false; outcome: IntegrationOutcome } => ({
    ok: false,
    outcome: { outcome: 'unavailable', reason, retryable: true },
});
const required = (reason: 'missing' | 'reconnect', provider: string): { ok: false; outcome: IntegrationOutcome } => ({
    ok: false,
    outcome: { outcome: 'integration_required', reason, provider },
});
const forbidden = (reason: 'principal-mismatch' | 'service-principal-unsupported' | 'binding-ceiling-exceeded') => ({
    ok: false as const,
    outcome: { outcome: 'forbidden', reason } satisfies IntegrationOutcome,
});

type Settings = Required<Pick<CredentialResolverDeps, 'skewMs' | 'readDeadlineMs' | 'now'>> & CredentialResolverDeps;

/** The binding, its connection and its grant, validated field by field. */
async function check(deps: Settings, ctx: TrustedIntegrationContext, request: ResolveRequest): Promise<Checked> {
    const executionUser = ctx.principal.kind === 'user' ? ctx.principal.userId : null;
    const rows = await deps.sql<BindingRow[]>`
        select b.provider, b.resource as b_resource, b.grant_id as b_grant_id, b.authority as b_authority,
               c.status as c_status, c.credential as c_credential, c.principal_user_id as c_principal,
               c.grant_id as c_grant_id,
               exists (select 1 from agent_connection_delegation d join agent a on a.org_id = d.org_id and a.id = d.agent_id where d.org_id = c.org_id and d.connection_id = c.id and a.bot_user_id = ${executionUser}::uuid) as delegated,
               g.id as g_id, g.principal_user_id as g_principal, g.provider as g_provider, g.status as g_status,
               g.version as g_version, g.authority as g_authority, g.secret_ref as g_secret_ref,
               g.secret_version as g_secret_version,
               b.access as b_access, c.access as c_access, c.email as c_email, c.secret_ref as c_secret_ref,
               c.secret_version as c_secret_version, (c.rejected_at is not null) as c_rejected
        from job_connection_binding b
        left join connector_connection c on c.id = b.connection_id and c.org_id = b.org_id
        left join integration_grant g on g.id = c.grant_id and g.org_id = c.org_id
        where b.org_id = ${deps.orgId} and b.root_job_id = ${request.rootJobId}
          and b.connection_id = ${request.connectionId}
        limit 1
    `;
    const row = rows[0];
    if (!row) return required('missing', '');
    if (row.c_credential === 'service_account') return accountOf(row, ctx);
    return refusal(row, ctx) ?? grantOf(row);
}

/** An organization connection: any execution user of the organization, a bot included; refused once Jira rejected it. */
function accountOf(row: BindingRow, ctx: TrustedIntegrationContext): Checked {
    if (row.c_status !== 'active') return required('missing', row.provider);
    if (ctx.principal.kind !== 'user') return forbidden('service-principal-unsupported');
    if (row.c_rejected) return required('reconnect', row.provider);
    if (!row.c_secret_ref || !row.c_secret_version || !row.c_email) return unavailable('secret-unavailable');
    const access = (row.b_access ?? row.c_access) === 'read' ? 'read' : 'write';
    return {
        ok: true,
        account: { ref: row.c_secret_ref, version: row.c_secret_version, email: row.c_email, access },
        resource: row.b_resource,
    };
}

/** Who may use this binding, and whether its connection and grant still stand. */
function refusal(row: BindingRow, ctx: TrustedIntegrationContext): Refusal | null {
    const provider = row.provider;
    if (grantless(row)) return required('missing', provider);
    if (ctx.principal.kind !== 'user') return forbidden('service-principal-unsupported');
    // 181: an agent's bot also holds a connection its admin delegated; the grant (and its secret) stays the owner's.
    const own = row.c_principal === ctx.principal.userId && row.g_principal === ctx.principal.userId;
    const lent = row.delegated && row.c_principal !== null && row.c_principal === row.g_principal;
    if (!own && !lent) {
        return forbidden('principal-mismatch');
    }
    const standing = grantStanding(row);
    return standing === 'usable' ? null : required(standing, provider);
}

/** The grant a request may use: a stored credential, and an authority inside the binding's frozen ceiling. */
function grantOf(row: BindingRow): Checked {
    if (!row.g_id || !row.g_secret_ref || !row.g_secret_version) return unavailable('credential-pending');
    const scopes = authorityScopes(row.g_authority);
    const ceiling = authorityScopes(row.b_authority);
    if (!scopes || !ceiling) return unavailable('secret-unavailable');
    if (scopes.some((scope) => !ceiling.includes(scope))) return forbidden('binding-ceiling-exceeded');
    return {
        ok: true,
        grant: {
            id: row.g_id,
            provider: row.g_provider ?? row.provider,
            ref: row.g_secret_ref,
            version: row.g_secret_version,
            scopes,
            principal: row.g_principal as string,
        },
        resource: row.b_resource,
    };
}

async function read(
    deps: Settings,
    grant: Extract<Checked, { grant: unknown }>['grant'],
    signal: AbortSignal | undefined
): Promise<{ ok: true; payload: GrantPayload } | { ok: false }> {
    const bound = AbortSignal.timeout(deps.readDeadlineMs);
    try {
        const result = await deps.secrets.readActive({
            identity: grantSecretIdentity({ id: grant.id, orgId: deps.orgId, principalUserId: grant.principal }),
            ref: grant.ref as SecretRef,
            signal: signal ? AbortSignal.any([signal, bound]) : bound,
        });
        if (!result.ok || (result.version as SecretVersion) !== grant.version) return { ok: false };
        return { ok: true, payload: decodeGrantPayload(result.value) };
    } catch {
        return { ok: false };
    }
}

const isExpired = (deps: Settings, payload: GrantPayload): boolean =>
    payload.accessExpiresAt !== null && payload.accessExpiresAt - deps.skewMs <= deps.now();

interface Call {
    ctx: TrustedIntegrationContext;
    request: ResolveRequest;
    signal: AbortSignal | undefined;
}

/** Refreshable: a refresh token and a provider that can use it. Revocable: the provider revokes a single token. */
function lifecycleOf(
    deps: Settings,
    provider: string,
    payload: GrantPayload
): { refreshable: boolean; revocable: boolean } {
    const hooks = deps.providers?.(provider);
    return {
        refreshable: payload.refreshToken !== null && hooks !== undefined,
        revocable: hooks?.revokeScope === 'token',
    };
}

async function resolveAccount(
    deps: Settings,
    call: Call,
    before: Extract<Checked, { account: unknown }>
): Promise<ResolveResult> {
    const { connectionId } = call.request;
    let token: string;
    try {
        token = await readOrgConnectionToken(deps.secrets, {
            orgId: deps.orgId,
            connectionId,
            ref: before.account.ref,
            version: before.account.version,
        });
    } catch {
        return unavailable('secret-unavailable');
    }
    // A rotation or removal that landed during the read is seen here, before any token leaves.
    const after = await check(deps, call.ctx, call.request);
    if (!after.ok) return after;
    if (
        !('account' in after) ||
        after.account.ref !== before.account.ref ||
        after.account.version !== before.account.version
    ) {
        return unavailable('refresh-in-progress');
    }
    const usedRef = after.account.ref;
    return {
        ok: true,
        scheme: 'Basic',
        credential: {
            accessToken: jiraBasicCredential(after.account.email, token),
            expiresAt: null,
            authority: { scopes: jiraScopesFor(after.account.access) },
        },
        resource: after.resource,
        lifecycle: { refreshable: false, revocable: false },
        markRejected: () => markOrgConnectionRejected(deps.sql, { orgId: deps.orgId, connectionId, usedRef }),
    };
}

async function resolveOnce(deps: Settings, call: Call, mayRefresh: boolean): Promise<ResolveResult> {
    const { ctx, request, signal } = call;
    const before = await check(deps, ctx, request);
    if (!before.ok) return before;
    if ('account' in before) return resolveAccount(deps, call, before);
    const stored = await read(deps, before.grant, signal);
    if (!stored.ok) return unavailable('secret-unavailable');
    const { payload } = stored;
    if (isExpired(deps, payload)) {
        if (!mayRefresh) return unavailable('refresh-in-progress');
        const refreshed = await deps.lineage.refreshGrant(before.grant.id, { signal });
        // Whatever the refresh did, the binding and the stored credential are read again from the top.
        return refreshed.ok ? resolveOnce(deps, call, false) : refreshed;
    }
    // A disconnect that landed during the secret read is seen here, before any token leaves.
    const after = await check(deps, ctx, request);
    if (!after.ok) return after;
    if (!('grant' in after) || after.grant.version !== before.grant.version) return unavailable('refresh-in-progress');
    return {
        ok: true,
        credential: {
            accessToken: payload.accessToken,
            expiresAt: payload.accessExpiresAt,
            authority: { scopes: after.grant.scopes },
        },
        resource: after.resource,
        lifecycle: lifecycleOf(deps, after.grant.provider, payload),
    };
}

export function createCredentialResolver(deps: CredentialResolverDeps) {
    const settings: Settings = {
        ...deps,
        skewMs: deps.skewMs ?? DEFAULT_SKEW_MS,
        readDeadlineMs: deps.readDeadlineMs ?? DEFAULT_READ_DEADLINE_MS,
        now: deps.now ?? Date.now,
    };
    return {
        async resolveCredential(
            ctx: TrustedIntegrationContext,
            request: ResolveRequest,
            options: { signal?: AbortSignal | undefined } = {}
        ): Promise<ResolveResult> {
            if (!isTrustedContext(ctx) || ctx.orgId !== settings.orgId) return forbidden('principal-mismatch');
            try {
                return await resolveOnce(settings, { ctx, request, signal: options.signal }, true);
            } catch {
                // A thrown query or read is not an absence: the caller may retry.
                return unavailable('secret-unavailable');
            }
        },
    };
}

export type CredentialResolver = ReturnType<typeof createCredentialResolver>;
