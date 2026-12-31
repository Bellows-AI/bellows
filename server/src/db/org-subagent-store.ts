import type { Sql } from 'postgres';
import { waitAdvisoryXactLock } from './pool.js';

/** An organization subagent (215) as the board stores it: the file itself, and who saved the version shown. */
export interface OrgSubagentRecord {
    readonly id: string;
    readonly name: string;
    readonly enabled: boolean;
    readonly version: number;
    /** The whole Markdown file of `version`. */
    readonly content: string;
    readonly updatedAt: string;
    /** The login of who saved `version`; null once that account is gone. */
    readonly updatedBy: string | null;
}

export interface OrgSubagentVersion {
    readonly version: number;
    readonly content: string;
    readonly createdAt: string;
    readonly createdBy: string | null;
}

/** An organization holds at most this many, so a list stays readable for a running task. */
export const MAX_ORG_SUBAGENTS = 100;

/** `versions` answers this many at a time. */
export const ORG_SUBAGENT_VERSIONS_PAGE = 20;

export interface OrgSubagentStore {
    /** Every one of the organization by name, switched off ones too. A failed read throws, never "none". */
    list(): Promise<OrgSubagentRecord[]>;
    /**
     * One page of its versions, the newest first: the newest ORG_SUBAGENT_VERSIONS_PAGE, only those below `before` when
     * given. Null when there is nothing to show.
     */
    versions(id: string, before?: number): Promise<OrgSubagentVersion[] | null>;
    create(input: { name: string; content: string; by: string | null }): Promise<{ id: string } | 'exists' | 'full'>;
    /**
     * Saves the file as the version after `base`. `stale` when another one was saved since, `renamed` when the file
     * names another subagent.
     */
    save(
        id: string,
        input: { name: string; content: string; base: number; by: string | null }
    ): Promise<'ok' | 'missing' | 'renamed' | 'stale'>;
    setEnabled(id: string, enabled: boolean): Promise<'ok' | 'missing'>;
    remove(id: string): Promise<'ok' | 'missing'>;
}

export function createOrgSubagentStore({ sql, orgId }: { sql: Sql; orgId: string }): OrgSubagentStore {
    return {
        async list() {
            const rows = await sql<
                {
                    id: string;
                    name: string;
                    enabled: boolean;
                    version: number;
                    content: string;
                    updated_at: Date;
                    login: string | null;
                }[]
            >`
                select s.id, s.name, s.enabled, s.version, v.content, s.updated_at, u.github_login as login
                from org_subagent s
                join org_subagent_version v on v.org_id = s.org_id and v.subagent_id = s.id and v.version = s.version
                left join app_user u on u.id = v.created_by
                where s.org_id = ${orgId}
                order by s.name
            `;
            return rows.map(({ updated_at, login, ...row }) => ({
                ...row,
                updatedAt: new Date(updated_at).toISOString(),
                updatedBy: login,
            }));
        },

        async versions(id, before) {
            const rows = await sql<{ version: number; content: string; created_at: Date; login: string | null }[]>`
                select v.version, v.content, v.created_at, u.github_login as login
                from org_subagent_version v left join app_user u on u.id = v.created_by
                where v.org_id = ${orgId} and v.subagent_id = ${id}
                    and (${before ?? null}::int is null or v.version < ${before ?? null}::int)
                order by v.version desc
                limit ${ORG_SUBAGENT_VERSIONS_PAGE}
            `;
            // A subagent always has its first version, so no row means there is nothing to show.
            if (rows.length === 0) return null;
            return rows.map(({ version, content, created_at, login }) => ({
                version,
                content,
                createdAt: new Date(created_at).toISOString(),
                createdBy: login,
            }));
        },

        create: ({ name, content, by }) =>
            sql.begin(async (tx) => {
                // Two creates at once never both take the last place.
                await waitAdvisoryXactLock(tx, `org-subagent:${orgId}`);
                const [count] = await tx<{ n: number }[]>`
                    select count(*)::int as n from org_subagent where org_id = ${orgId}
                `;
                const [made] = await tx<{ id: string }[]>`
                    insert into org_subagent (org_id, name)
                    select ${orgId}, ${name} where ${count!.n < MAX_ORG_SUBAGENTS}
                    on conflict (org_id, name) do nothing
                    returning id
                `;
                if (!made) return count!.n < MAX_ORG_SUBAGENTS ? ('exists' as const) : ('full' as const);
                await tx`
                    insert into org_subagent_version (org_id, subagent_id, version, content, created_by)
                    values (${orgId}, ${made.id}, 1, ${content}, ${by})
                `;
                return { id: made.id };
            }),

        save: (id, { name, content, base, by }) =>
            sql.begin(async (tx) => {
                const [row] = await tx<{ name: string; version: number }[]>`
                    select name, version from org_subagent where org_id = ${orgId} and id = ${id} for update
                `;
                if (!row) return 'missing' as const;
                if (row.name !== name) return 'renamed' as const;
                if (row.version !== base) return 'stale' as const;
                const version = row.version + 1;
                await tx`
                    insert into org_subagent_version (org_id, subagent_id, version, content, created_by)
                    values (${orgId}, ${id}, ${version}, ${content}, ${by})
                `;
                await tx`
                    update org_subagent set version = ${version}, updated_at = now()
                    where org_id = ${orgId} and id = ${id}
                `;
                return 'ok' as const;
            }),

        async setEnabled(id, enabled) {
            const rows = await sql`
                update org_subagent set enabled = ${enabled} where org_id = ${orgId} and id = ${id} returning id
            `;
            return rows.length > 0 ? 'ok' : 'missing';
        },

        async remove(id) {
            const rows = await sql`delete from org_subagent where org_id = ${orgId} and id = ${id} returning id`;
            return rows.length > 0 ? 'ok' : 'missing';
        },
    };
}
