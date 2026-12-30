import type { AgentAccess, JobMode } from '@factory-ai/core/contract';
import type { TransactionSql } from 'postgres';
import { effectiveAttachments } from './job-store-attachments.js';
import type { HiddenSkill, PinnedSkill } from './job-store-skill-pin.js';
import type { Claim } from './job-store-claim-types.js';
import { firstClaimAt } from './job-store-provenance.js';
import { mintGatewayToken } from '../gateway-token.js';

/** The claimed row as the acquisition's RETURNING reads it (`job-store-claim.ts`): what `buildClaimResult` turns into a `Claim`. */
export interface ClaimCandidateRow {
    id: string;
    agent_model: string | null;
    command: string;
    attempts: number;
    max_attempts: number;
    claim_seq: string;
    lease_token: string;
    ingest_token: string;
    lease_expires_at: Date;
    /** Whether this claim adopts a running attempt (a takeover), whose runner still holds the earlier claim's key. */
    takeover: boolean;
    /** The thread root's `execution_user_id`: who the row runs as, whoever queued it. */
    run_as: string | null;
    session_id: string | null;
    repo: string | null;
    parent_job_id: string | null;
    executor: string | null;
    follow_up: boolean;
    workflow_node: string | null;
    workflow_name: string | null;
    mode: JobMode;
    root_command: string;
    /** The thread ROOT's selected skills (055), read in the claim's RETURNING. */
    skills: string[];
    /** This row's own pin of the org and workspace skills (129): resolved when the row was made, never the root's. */
    skill_pin: PinnedSkill[];
    /** This row's own visibility decision (132), read in the same RETURNING: what its CLI must not list. */
    skill_hidden: HiddenSkill[];
    /** The providers the thread ROOT holds a live binding for (094), read in the same RETURNING. */
    live_providers: string[];
    /** The branch the thread's root was created with, read in the same RETURNING; null when it named none. */
    base_branch: string | null;
    /** The thread root's frozen round cap (163), read in the same RETURNING; null only where the schema was bypassed. */
    finish_rounds: number | null;
    /** The thread root's `replay_start_revision` (a replay's start commit), read in the same RETURNING; null for an ordinary task. */
    replay_start_revision: string | null;
    /** The thread root's recorded start commit (190); null until the first starting sync reports it. */
    start_revision: string | null;
    /** Whether the run may be offered the board's MCP tools (the rule of `board-access.ts`); a non-boolean fails the claim. */
    board_tools: boolean;
    /** The thread the root reads the volume of (204), read in the same RETURNING; null for any run that is no subtask. */
    source_root_job_id: string | null;
    /** The run that asked, when this claim uses its slot (212); null for every other run. */
    asker_slot_of: string | null;
    /** The source volume's identity the driver reported (204); null until its first mount is recorded. */
    source_identity: string | null;
    /** The source thread's repository, null for none; meaningful only while `source_found` (a coordinator has none). */
    source_repo: string | null;
    /** Whether the source thread's root row was read: a source that is not found is no "no repository". */
    source_found: boolean;
    /** The thread root's access (199), read in the same RETURNING: `read` is a run that may write nothing outside. */
    access: AgentAccess;
    /** Whether another task asked for the run's request (205), read from the request's first run in the same RETURNING. */
    asked_by_task: boolean;
    /** Whether this attempt's loss retires the job: attempts and interruption budget spent. */
    last_attempt: boolean;
    /** Whether this claim continues, in its session, the interrupted attempt it supersedes. */
    resumes_interrupted: boolean;
    /** Whether `session_id` was minted by this row's own attempt rather than inherited from an earlier row (`claimRules`). */
    own_session: boolean;
}

/** The claim fields read from the thread root's row: each is present only where the root holds a value. */
/** What `resolveClaimWorkflow` reads of the claimed row. */
export type ClaimWorkflowRow = Pick<
    ClaimCandidateRow,
    | 'workflow_node'
    | 'workflow_name'
    | 'mode'
    | 'skills'
    | 'command'
    | 'repo'
    | 'replay_start_revision'
    | 'access'
    | 'asked_by_task'
>;

export const rootRowClaimFields = (
    row: ClaimCandidateRow
): Pick<
    Claim,
    'finishRounds' | 'replayStartRevision' | 'startRevision' | 'access' | 'sourceVolume' | 'boardTools' | 'askerSlotOf'
> => ({
    boardTools: boardToolsOf(row),
    ...(row.finish_rounds !== null ? { finishRounds: row.finish_rounds } : {}),
    ...(row.replay_start_revision !== null ? { replayStartRevision: row.replay_start_revision } : {}),
    ...(row.start_revision !== null ? { startRevision: row.start_revision } : {}),
    // A read-only claim always says which commit, an explicit null while none is recorded.
    ...(row.access === 'write' ? {} : { access: row.access, startRevision: row.start_revision }),
    // Present only for a subtask: its absence is how the driver knows the run reads no other volume.
    ...(row.source_root_job_id === null ? {} : { sourceVolume: sourceVolumeOf(row, row.source_root_job_id) }),
    // Present only for a subtask that uses its asker's slot (212).
    ...(row.asker_slot_of === null ? {} : { askerSlotOf: row.asker_slot_of }),
});

/** The claim's `boardTools`: a read that did not answer true or false is no answer, and fails the claim. */
function boardToolsOf(row: ClaimCandidateRow): boolean {
    if (typeof row.board_tools !== 'boolean')
        throw new Error(`the board's tools for job ${row.id} could not be decided`);
    return row.board_tools;
}

/** The claim's source: null `repo` means the source has no repository, so a row that was not found fails the claim. */
function sourceVolumeOf(row: ClaimCandidateRow, rootJobId: string): NonNullable<Claim['sourceVolume']> {
    if (!row.source_found) throw new Error(`the source thread ${rootJobId} of job ${row.id} was not found`);
    return { rootJobId, identity: row.source_identity, repo: row.source_repo };
}

/**
 * Try, never wait, the thread root's ROW for a member candidate: the cancellation fence locks it while the
 * claim holds the advisory lock, and a thread writer holds it before waiting on that lock. A root candidate is its own
 * row, already held. Busy or gone both answer false, which is no answer about the row.
 */
export async function rootRowFree(tx: TransactionSql, orgId: string, id: string, rootJobId: string): Promise<boolean> {
    if (id === rootJobId) return true;
    const rows =
        await tx`select id from job where org_id = ${orgId} and id = ${rootJobId} for no key update skip locked`;
    return rows.length > 0;
}

/**
 * The claim with the files its run carries, read inside the claim transaction. A read that throws fails the claim (it is
 * retried): a claim never goes out with a manifest that is silently empty. Every claim, a review claim included,
 * passes through here, so this is the one place a claim's token is minted.
 */
export async function withClaimAttachments(
    tx: TransactionSql,
    orgId: string,
    claim: Omit<Claim, 'attachments' | 'gatewayToken'>
): Promise<Claim> {
    const runStartedAt = await firstClaimAt(tx, orgId, claim.id);
    const gatewayToken = await mintGatewayToken(tx, orgId, claim.id);
    return { ...claim, runStartedAt, gatewayToken, attachments: await effectiveAttachments(tx, orgId, claim.id) };
}
