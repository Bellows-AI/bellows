import type { TransactionSql } from 'postgres';

/**
 * A result the agent submitted (205) goes on with its conversation. A claim that supersedes another and continues the same
 * agent conversation (a takeover that is refunded, an adopted runner, a hand-back that resumes) carries the earlier claim's
 * submission over in the claim's own transaction, so the new claim answers for it: an infrastructure loss between the
 * submission and the end of the run never loses it. A later submission of the new claim still replaces it. A claim that
 * starts a new conversation (a takeover that spends an attempt) carries nothing, and the old claim's late write stays refused:
 * a submission is written only on the claim the run holds.
 */
export async function carrySubmission(
    tx: TransactionSql,
    claim: { orgId: string; row: { id: string; claim_seq: string; takeover_refunded: boolean | null }; queued: boolean }
): Promise<void> {
    // A claim of a queued row resumes its own conversation; a takeover does when the budgets refund it (an attempt not spent).
    if (!claim.queued && claim.row.takeover_refunded !== true) return;
    const run = { orgId: claim.orgId, jobId: claim.row.id, claimSeq: claim.row.claim_seq };
    await tx`
        insert into result_submission (org_id, job_id, claim_seq, schema, payload, size_bytes)
        select org_id, job_id, ${run.claimSeq}::bigint, schema, payload, size_bytes
        from result_submission
        where org_id = ${run.orgId} and job_id = ${run.jobId} and claim_seq = ${run.claimSeq}::bigint - 1
        on conflict (org_id, job_id, claim_seq) do nothing
    `;
}
