import type { Sql, TransactionSql } from 'postgres';

/**
 * The shared exec handle every method accepts: the pool, or a transaction the CALLER opened (the
 * verdict's `sql.begin` above all). A method called with the pool opens its own transaction when
 * it needs atomicity across statements; called with a transaction it reuses the caller's, so the
 * publication identity and the verdict commit — or roll back — together.
 */
export type PrExec = Sql | TransactionSql;

/** The structured publication identity, as the driver's completion report carries it. */
export interface StructuredPublication {
    repo: string;
    prNumber: number;
    prUrl: string;
    headBranch: string;
    baseBranch: string;
}

/** The same identity bound to the thread it belongs to — the `job_pr` row (036). */
export interface PublicationInput extends StructuredPublication {
    root: string;
}

export interface PrLifecycleStore {
    /**
     * Records — or overwrites — the thread's publication identity. Idempotent: a re-publish of
     * the same PR refreshes the row, a later publish replaces it, and the row exists only for
     * executions that actually published. Callers run it inside the verdict transaction.
     */
    recordPublication(input: PublicationInput, exec?: PrExec): Promise<void>;
    publicationOf(root: string, exec?: PrExec): Promise<PublicationState | null>;
}

/** The `job_pr` row in its read shape, with times resolved by the caller that needs them. */
export interface PublicationState {
    repo: string;
    prNumber: number;
    prUrl: string;
    headBranch: string;
    baseBranch: string;
}

export function createPrLifecycleStore({
    sql,
    orgId,
    ready,
}: {
    sql: Sql;
    orgId: string;
    ready?: Promise<unknown>;
}): PrLifecycleStore {
    const gate = async () => {
        if (ready) await ready;
    };
    const conn = (exec?: PrExec): Sql => (exec ?? sql) as Sql;

    return {
        async recordPublication(input, exec) {
            await gate();
            await conn(exec)`insert into job_pr (org_id, root_job_id, repo, pr_number, pr_url, head_branch, base_branch)
                       values (${orgId}, ${input.root}, ${input.repo}, ${input.prNumber}, ${input.prUrl}, ${input.headBranch}, ${input.baseBranch})
                       on conflict (org_id, root_job_id) do update set
                           repo = excluded.repo,
                           pr_number = excluded.pr_number,
                           pr_url = excluded.pr_url,
                           head_branch = excluded.head_branch,
                           base_branch = excluded.base_branch,
                           updated_at = now()`;
        },

        async publicationOf(root, exec) {
            await gate();
            const rows = await conn(exec)<
                { repo: string; pr_number: number; pr_url: string; head_branch: string; base_branch: string }[]
            >`
                select repo, pr_number, pr_url, head_branch, base_branch
                from job_pr
                where org_id = ${orgId} and root_job_id = ${root}
            `;
            const row = rows[0];
            if (!row) return null;
            return {
                repo: row.repo,
                prNumber: row.pr_number,
                prUrl: row.pr_url,
                headBranch: row.head_branch,
                baseBranch: row.base_branch,
            };
        },
    };
}
