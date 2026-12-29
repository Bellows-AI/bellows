/**
 * PR operations (`088_job_pr_operation.sql`): one row per managed publish operation of an
 * attempt, written by the driver under its lease when the operation ran. Idempotent on the operation
 * id the driver minted, so a replayed write adds nothing.
 */

import { lockRunningAttempt } from './job-store-rows.js';
import type { JobStoreContext } from './job-store-context.js';
import { threadAccess } from './job-store-read-only.js';

export const PR_OPERATIONS = ['created', 'reused'] as const;
export type PrOperationKind = (typeof PR_OPERATIONS)[number];

/** One operation as the driver records it. */
export interface PrOperationWrite {
    operationId: string;
    operation: PrOperationKind;
    repo: string;
    prNumber: number;
    prUrl: string;
    branch: string;
}

/** The store half the board's PR-operation route calls; `JobStore` extends it. */
export interface PrOperationStore {
    /**
     * Records one operation under the attempt's lease. Idempotent on `operationId`: the first write
     * wins and a replay changes nothing. `read_only`: the run may publish nothing, so there is none to record.
     */
    writePrOperation(
        id: string,
        leaseToken: string,
        operation: PrOperationWrite
    ): Promise<{ result: 'ok' | 'lost' | 'missing' | 'read_only' }>;
}

export async function writePrOperation(
    ctx: JobStoreContext,
    attempt: { id: string; leaseToken: string },
    op: PrOperationWrite
): ReturnType<PrOperationStore['writePrOperation']> {
    const { sql, orgId } = ctx;
    const { id, leaseToken } = attempt;
    return sql.begin(async (tx) => {
        const row = await lockRunningAttempt(tx, orgId, id, leaseToken);
        if ('result' in row) return row;
        if ((await threadAccess(tx, orgId, row.root_job_id)) !== 'write') return { result: 'read_only' };
        await tx`
            insert into job_pr_operation (org_id, job_id, operation_id, claim_seq, operation, repo, pr_number, pr_url, branch)
            values (
                ${orgId}, ${id}, ${op.operationId}, ${row.claim_seq}, ${op.operation}, ${op.repo},
                ${op.prNumber}, ${op.prUrl}, ${op.branch}
            )
            on conflict (org_id, job_id, operation_id) do nothing
        `;
        return { result: 'ok' };
    });
}

/** The PR-operation slice of the store. */
export function prOperationMethods(ctx: JobStoreContext): PrOperationStore {
    return {
        async writePrOperation(id, leaseToken, operation) {
            return writePrOperation(ctx, { id, leaseToken }, operation);
        },
    };
}
