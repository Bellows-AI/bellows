/**
 * Replays, the store half. A replay is a root job row of its own thread (`id` = `root_job_id`, as a task's root is)
 * that re-runs a source task's root turn from the same git state. `createReplay` validates the source, resolves the
 * commit the run starts from, and inserts the root through `insertJobInTx` with the source's inputs, the request's
 * overrides, the requester as creator and execution user, and no connection. The claim sees an ordinary queued root;
 * `is_replay` is what every later query filters on, and the trigger in the replay migration gives it to every later
 * row of the thread. The identifiers say `Replay`, never bare `replay` (`job-store-idempotency.ts` owns that word).
 */

import {
    ERROR_CODES,
    USER_SCOPE,
    WORKFLOW_MODE,
    type ExecutorScope,
    type JobSubagent,
    type ReplayOverrides,
} from '@factory-ai/core/contract';
import type { TransactionSql } from 'postgres';
import type { ParamValues, WorkflowDefinition } from '../workflows/workflow-schema.js';
import type { CreateTarget } from './job-store-action-types.js';
import type { JobStoreContext } from './job-store-context.js';
import { refuseAtReplayCap } from './job-store-replay-cap.js';
import { insertJobInTx } from './job-store-thread-actions.js';

/** The start commit sources the board cannot read itself; the API layer supplies both. A rejection is inconclusive. */
export interface ReplayStartReaders {
    /** The base sha in the earliest checkpoint header of the source root, or null when it has none. */
    checkpointBase(rootJobId: string): Promise<string | null>;
    /** The merge-base of the source root's recorded pull request, or null when GitHub has none. */
    prMergeBase(pr: { repo: string; number: number }): Promise<string | null>;
}

export interface ReplayRequest {
    /** The source task's root row id. */
    source: string;
    /** Who asks: the replay's creator and the user it runs as. */
    requesterId: string;
    overrides: ReplayOverrides;
    /** The scope `overrides.executor` names; absent is the personal scope, as a task create reads it. */
    executorScope?: ExecutorScope | undefined;
}

export type CreateReplayResult =
    | { result: 'created'; id: string; startRevision: string; startExact: boolean }
    | { result: 'missing' }
    | {
          result: 'refused';
          code:
              | typeof ERROR_CODES.REPLAY_SOURCE_INVALID
              | typeof ERROR_CODES.REPLAY_SOURCE_SUBTASK
              | typeof ERROR_CODES.REPLAY_SOURCE_UNAVAILABLE;
      };

/** Replays of tasks, over the org-bound context. */
export interface JobReplayStore {
    /** Creates a replay of the source root's turn; see `createReplayFor`. */
    createReplay(request: ReplayRequest, readers: ReplayStartReaders): Promise<CreateReplayResult>;
}

export interface ReplayStart {
    revision: string;
    /** True when the source's first starting claim recorded the commit, false when it was derived. */
    exact: boolean;
}

interface SourceRow {
    id: string;
    root_job_id: string;
    review_of: string | null;
    is_replay: boolean;
    repo: string | null;
    command: string;
    executor: string | null;
    executor_scope: string | null;
    agent_model: string | null;
    skills: string[];
    base_branch: string | null;
    mode: string;
    workflow_id: string | null;
    workflow_name: string | null;
    workflow_node: string | null;
    workflow_snapshot: WorkflowDefinition | null;
    workflow_params: ParamValues | null;
    start_revision: string | null;
    gate_fix_rounds: number;
    source_root_job_id: string | null;
    subagent: JobSubagent | null;
}

const REVISION = /^[0-9a-f]{40,64}$/;

/** A reader's answer, or null for none; a malformed one is inconclusive and throws. */
function confirmed(answer: string | null): string | null {
    if (answer === null) return null;
    if (!REVISION.test(answer)) throw new Error('replay start reader answered a malformed revision');
    return answer;
}

/**
 * The commit a replay of the source starts from: the root's recorded `start_revision` (exact), else the checkpoint
 * reader's base (approximate), else the merge-base of the source's recorded PR (approximate), else null. A reader
 * that rejects or answers a malformed revision throws: only a confirmed absence answers null.
 */
export async function resolveReplayStart(
    ctx: Pick<JobStoreContext, 'sql' | 'orgId'>,
    source: Pick<SourceRow, 'id' | 'start_revision'>,
    readers: ReplayStartReaders
): Promise<ReplayStart | null> {
    if (source.start_revision !== null) return { revision: source.start_revision, exact: true };
    const fromCheckpoint = confirmed(await readers.checkpointBase(source.id));
    if (fromCheckpoint !== null) return { revision: fromCheckpoint, exact: false };
    const [pr] = await ctx.sql<{ repo: string; pr_number: number }[]>`
        select repo, pr_number from job_pr where org_id = ${ctx.orgId} and root_job_id = ${source.id}
    `;
    if (!pr) return null;
    const fromPr = confirmed(await readers.prMergeBase({ repo: pr.repo, number: pr.pr_number }));
    return fromPr === null ? null : { revision: fromPr, exact: false };
}

/**
 * The source row held `for share`, `missing`, `invalid` for a replay, a reviewer or a non-root, or `subtask`.
 * The lock lasts to the end of the caller's transaction: the insert transaction reads the row it copies under it.
 */
async function readSource(
    tx: TransactionSql,
    orgId: string,
    id: string
): Promise<SourceRow | 'missing' | 'invalid' | 'subtask'> {
    const [row] = await tx<SourceRow[]>`
        select id, root_job_id, review_of, is_replay, repo, command, executor, executor_scope, agent_model, skills,
               base_branch, mode, workflow_id, workflow_name, workflow_node, workflow_snapshot, workflow_params,
               start_revision, gate_fix_rounds, source_root_job_id, subagent
        from job where org_id = ${orgId} and id = ${id} for share
    `;
    if (!row) return 'missing';
    if (row.review_of !== null || row.is_replay || row.root_job_id !== row.id) return 'invalid';
    // A subtask reads another thread's volume, whose files are not kept as its first run saw them (204).
    if (row.source_root_job_id !== null) return 'subtask';
    return row;
}

/** The create target of the replay: the source's inputs, the request's overrides over them, no agent, no connection. */
function targetOf(source: SourceRow, request: ReplayRequest): CreateTarget {
    const { overrides } = request;
    const executor = overrides.executor;
    return {
        repo: source.repo,
        executor: executor ?? source.executor,
        executorScope:
            executor === undefined
                ? ((source.executor_scope ?? USER_SCOPE) as ExecutorScope)
                : (request.executorScope ?? USER_SCOPE),
        agentModel: overrides.model ?? source.agent_model,
        skills: overrides.skills ?? source.skills,
        baseBranch: source.base_branch,
        // A copied command holds the subagent's instructions, so the replay says whose they are; another prompt does not.
        subagent: overrides.prompt === undefined ? (source.subagent ?? undefined) : undefined,
        workflow:
            source.mode === WORKFLOW_MODE
                ? {
                      id: source.workflow_id!,
                      name: source.workflow_name!,
                      node: source.workflow_node!,
                      snapshot: source.workflow_snapshot!,
                      params: source.workflow_params ?? {},
                  }
                : null,
    };
}

const refused = (code: Extract<CreateReplayResult, { result: 'refused' }>['code']): CreateReplayResult => ({
    result: 'refused',
    code,
});

/**
 * Creates a replay of the source root's turn. The source is read and validated, the start commit resolved by
 * `resolveReplayStart` (outside any transaction: the readers do network and storage reads), then the source row is
 * read again `for share` and the replay root inserted from that row. Exempt from the queued cap and the token
 * allowance by construction (neither is passed); the inactive-organization refusal still applies. Throws what the
 * readers throw and what `insertJobInTx` throws (`OrgInactiveError`); nothing is written then.
 */
export async function createReplayFor(
    ctx: JobStoreContext,
    request: ReplayRequest,
    readers: ReplayStartReaders
): Promise<CreateReplayResult> {
    const { sql, orgId } = ctx;
    const source = await sql.begin((tx) => readSource(tx, orgId, request.source));
    if (source === 'missing') return { result: 'missing' };
    if (source === 'invalid') return refused(ERROR_CODES.REPLAY_SOURCE_INVALID);
    if (source === 'subtask') return refused(ERROR_CODES.REPLAY_SOURCE_SUBTASK);
    const start = await resolveReplayStart(ctx, source, readers);
    if (start === null) return refused(ERROR_CODES.REPLAY_SOURCE_UNAVAILABLE);
    const created = await sql.begin(async (tx) => {
        const held = await readSource(tx, orgId, request.source);
        if (typeof held === 'string') return held;
        await refuseAtReplayCap(tx, orgId, ctx.replayMaxActivePerOrg);
        return insertJobInTx(tx, ctx, {
            command: request.overrides.prompt ?? held.command,
            createdBy: request.requesterId,
            target: targetOf(held, request),
            deploymentMode: ctx.deploymentMode,
            replayInsert: {
                of: held.id,
                overrides: request.overrides,
                startRevision: start.revision,
                startExact: start.exact,
                gateFixRounds: held.gate_fix_rounds,
            },
        });
    });
    if (created === 'missing') return { result: 'missing' };
    if (created === 'invalid') return refused(ERROR_CODES.REPLAY_SOURCE_INVALID);
    if (created === 'subtask') return refused(ERROR_CODES.REPLAY_SOURCE_SUBTASK);
    return { result: 'created', id: created.id, startRevision: start.revision, startExact: start.exact };
}

/** The replay slice of the store. */
export function replayMethods(ctx: JobStoreContext): JobReplayStore {
    return { createReplay: (request, readers) => createReplayFor(ctx, request, readers) };
}
