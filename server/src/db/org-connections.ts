import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import type { JiraServiceAccountProbe } from '../integrations/jira-service-account.js';
import type {
    SecretDiagnostic,
    SecretIdentity,
    SecretRef,
    SecretStore,
    SecretVersion,
} from '../secrets/secret-store.js';
import { recordAudit, userActor } from './audit-log.js';
import { toView, type ConnectionView } from './connection-store.js';
import { EnvSecretError, readSecretValues, type RetiredEnvSecret } from './env-secrets.js';
import {
    mintConnectionSecret,
    releaseConnectionSecrets,
    retireConnectionSecrets,
    type ProviderConnectionSecretDeps,
} from './provider-connection-secrets.js';

export type OrgConnectionFailure =
    | 'bad-site'
    | 'site-unknown'
    | 'token-rejected'
    | 'exists'
    | 'unavailable'
    | 'not-found';
export type OrgConnectionAnswer = { ok: true; view: ConnectionView } | { ok: false; reason: OrgConnectionFailure };

export interface OrgConnectionStore {
    create(input: { site: string; email: string; token: string; actorUserId: string }): Promise<OrgConnectionAnswer>;
    rotate(id: string, input: { email: string; token: string; actorUserId: string }): Promise<OrgConnectionAnswer>;
    /** False when no active organization connection has this id. */
    remove(id: string, actor: { actorUserId: string }): Promise<boolean>;
    /** Whether `id` is an active organization connection: the delete route's admin check. */
    isOrgConnection(id: string): Promise<boolean>;
}

const SECRET_DEADLINE_MS = 10_000;
const UNIQUE_VIOLATION = '23505';

/** Rebuilt from the row on every call, never stored (the provider-connection rule). */
export const orgConnectionSecretIdentity = (orgId: string, connectionId: string): SecretIdentity => ({
    owner: { kind: 'organization', orgId },
    scope: { type: 'organization', id: orgId },
    purpose: 'connection-grant',
    owningRecord: { type: 'connector-connection', id: connectionId },
});

/** The stored token, fail-closed: throws on anything but a confirmed value of `version`. */
export async function readOrgConnectionToken(
    secrets: SecretStore,
    slot: { orgId: string; connectionId: string; ref: string; version: string }
): Promise<string> {
    const values = await readSecretValues(secrets, [
        {
            name: slot.connectionId,
            ref: slot.ref,
            version: slot.version,
            identity: orgConnectionSecretIdentity(slot.orgId, slot.connectionId),
        },
    ]);
    return values[0]!;
}

/** Marks the connection rejected only while it still holds `usedRef`: a stale answer after a rotation is a no-op. */
export async function markOrgConnectionRejected(
    sql: Sql,
    slot: { orgId: string; connectionId: string; usedRef: string }
): Promise<void> {
    await sql`
        update connector_connection set rejected_at = now()
        where org_id = ${slot.orgId} and id = ${slot.connectionId} and credential = 'service_account'
          and status = 'active' and secret_ref = ${slot.usedRef} and rejected_at is null
    `;
}

interface Deps {
    sql: Sql;
    orgId: string;
    ready: Promise<unknown>;
    secrets: SecretStore;
    secretLog: (diagnostic: SecretDiagnostic) => void;
    probe: JiraServiceAccountProbe;
    /** The site host a raw site names, or null; injected so the db layer never imports the integrations layer. */
    siteHostOf: (raw: unknown) => string | null;
}

interface StoredSlot {
    site: string;
    cloud_id: string;
    secret_ref: string;
    secret_version: string;
}

export function createOrgConnectionStore(deps: Deps): OrgConnectionStore {
    const { sql, orgId, probe } = deps;
    const secretDeps: ProviderConnectionSecretDeps = {
        orgId,
        secrets: deps.secrets,
        secretLog: deps.secretLog,
        referencedRefs: () =>
            sql<{ secret_ref: string | null }[]>`
                select secret_ref from connector_connection where org_id = ${orgId} and secret_ref is not null
            `,
        writeDeadlineMs: SECRET_DEADLINE_MS,
        cleanupDeadlineMs: SECRET_DEADLINE_MS,
    };
    const retiredOf = (id: string, slot: StoredSlot): RetiredEnvSecret => ({
        ref: slot.secret_ref as SecretRef,
        version: slot.secret_version as SecretVersion,
        identity: orgConnectionSecretIdentity(orgId, id),
    });
    const mint = async (id: string, token: string) => {
        try {
            return await mintConnectionSecret(secretDeps, orgConnectionSecretIdentity(orgId, id), token);
        } catch (error) {
            if (error instanceof EnvSecretError) return null;
            throw error;
        }
    };
    const viewOf = async (id: string): Promise<ConnectionView> => {
        const [row] = await sql<Parameters<typeof toView>[0][]>`
            select c.id, c.provider, c.credential, c.site, c.email, c.access, c.status, c.created_at,
                   (c.rejected_at is not null) as needs_reconnect,
                   u.github_login as created_by_login, u.display_name as created_by_name
            from connector_connection c
            left join app_user u on u.id = c.created_by
            where c.org_id = ${orgId} and c.id = ${id}
        `;
        return toView(row!);
    };

    return {
        async create({ site: rawSite, email, token, actorUserId }) {
            await deps.ready;
            const site = deps.siteHostOf(rawSite);
            if (site === null) return { ok: false, reason: 'bad-site' };
            const cloud = await probe.cloudIdOf(site);
            if (!cloud.ok) return { ok: false, reason: cloud.reason };
            const account = await probe.accountOf(cloud.cloudId, email, token);
            if (!account.ok) return { ok: false, reason: account.reason };
            const id = randomUUID();
            const created = await mint(id, token);
            if (!created) return { ok: false, reason: 'unavailable' };
            try {
                await sql.begin(async (tx) => {
                    await tx`
                        insert into connector_connection
                            (id, org_id, provider, credential, site, cloud_id, email, external_account_id, access,
                             status, secret_ref, secret_version, created_by)
                        values (${id}, ${orgId}, 'jira', 'service_account', ${site}, ${cloud.cloudId}, ${email},
                                ${account.accountId}, 'write', 'active', ${created.ref}, ${created.version},
                                ${actorUserId})
                    `;
                    await recordAudit(tx, {
                        orgId,
                        actor: userActor(actorUserId),
                        action: 'connection.connect',
                        target: id,
                        detail: { ownership: 'organization', site },
                    });
                });
            } catch (error) {
                await releaseConnectionSecrets(secretDeps, [created]);
                if ((error as { code?: string }).code === UNIQUE_VIOLATION) return { ok: false, reason: 'exists' };
                throw error;
            }
            return { ok: true, view: await viewOf(id) };
        },

        async rotate(id, { email, token, actorUserId }) {
            await deps.ready;
            const [row] = await sql<StoredSlot[]>`
                select site, cloud_id, secret_ref, secret_version from connector_connection
                where org_id = ${orgId} and id = ${id} and credential = 'service_account' and status = 'active'
            `;
            if (!row) return { ok: false, reason: 'not-found' };
            const account = await probe.accountOf(row.cloud_id, email, token);
            if (!account.ok) return { ok: false, reason: account.reason };
            const created = await mint(id, token);
            if (!created) return { ok: false, reason: 'unavailable' };
            let old: StoredSlot | undefined;
            try {
                old = await sql.begin(async (tx) => {
                    const [locked] = await tx<StoredSlot[]>`
                        select site, cloud_id, secret_ref, secret_version from connector_connection
                        where org_id = ${orgId} and id = ${id} and credential = 'service_account'
                          and status = 'active'
                        for update
                    `;
                    if (!locked) return;
                    await tx`
                        update connector_connection
                        set email = ${email}, external_account_id = ${account.accountId},
                            secret_ref = ${created.ref}, secret_version = ${created.version}, rejected_at = null
                        where org_id = ${orgId} and id = ${id}
                    `;
                    await recordAudit(tx, {
                        orgId,
                        actor: userActor(actorUserId),
                        action: 'connection.access',
                        target: id,
                        detail: { ownership: 'organization', site: locked.site },
                    });
                    return locked;
                });
            } catch (error) {
                await releaseConnectionSecrets(secretDeps, [created]);
                throw error;
            }
            if (!old) {
                await releaseConnectionSecrets(secretDeps, [created]);
                return { ok: false, reason: 'not-found' };
            }
            await retireConnectionSecrets(secretDeps, [retiredOf(id, old)]);
            return { ok: true, view: await viewOf(id) };
        },

        async remove(id, { actorUserId }) {
            await deps.ready;
            const old = await sql.begin(async (tx) => {
                const [row] = await tx<StoredSlot[]>`
                    with prior as (
                        select id, secret_ref, secret_version from connector_connection
                        where org_id = ${orgId} and id = ${id} and credential = 'service_account'
                          and status = 'active'
                        for update
                    )
                    update connector_connection c
                    set status = 'disconnected', disconnected_at = now(), secret_ref = null, secret_version = null
                    from prior
                    where c.org_id = ${orgId} and c.id = prior.id
                    returning c.site, c.cloud_id, prior.secret_ref, prior.secret_version
                `;
                if (!row) return;
                await recordAudit(tx, {
                    orgId,
                    actor: userActor(actorUserId),
                    action: 'connection.disconnect',
                    target: id,
                    detail: { ownership: 'organization', site: row.site },
                });
                return row;
            });
            if (!old) return false;
            await retireConnectionSecrets(secretDeps, [retiredOf(id, old)]);
            return true;
        },

        async isOrgConnection(id) {
            await deps.ready;
            const rows = await sql`
                select 1 from connector_connection
                where org_id = ${orgId} and id = ${id} and credential = 'service_account' and status = 'active'
            `;
            return rows.length > 0;
        },
    };
}
