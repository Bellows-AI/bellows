/**
 * `GET /api/jobs/:id/tree`: every task below one, what each waits for, the open questions of the whole tree and the
 * tokens it used, read in ONE repeatable-read snapshot. Titles, questions and answers are member content: nothing here
 * logs them. Open and finished are decided here, once (docs/task-tree.md).
 */
import { displayTitle, ORCHESTRATION_ANCESTOR_LIMIT, type TaskTitleOrigin } from '@factory-ai/core/contract';
import type { Fragment, Sql, TransactionSql } from 'postgres';
import type { JobStoreContext } from './job-store-context.js';
import type { JobStatus } from './job-store-job-types.js';
import { openQuestionsBelow, questionOpen, type JobQuestion } from './job-store-questions.js';
import { waitLateralFragment } from './job-store-rows.js';
import { awaitedAnsweredFragment, readStatusFragment, threadWaitsFragment } from './job-store-thread-state.js';

export const TREE_TASKS_MAX = 200;
export const TREE_QUESTIONS_MAX = 50;
/** The characters of a task id a fallback title shows. */
const SHORT_ID_LENGTH = 8;

export interface TaskTreeWait {
    mode: 'all' | 'any';
    deadlineAt: string;
    /** `taskId` is null when the awaited task was removed. */
    requests: { taskId: string | null; answered: boolean }[];
}

export interface TaskTreeNode {
    taskId: string;
    /** Null only for the task itself. */
    parentTaskId: string | null;
    title: string;
    kind: 'task' | 'subtask';
    repo: string | null;
    agent: string | null;
    executor: string | null;
    headRunId: string;
    status: JobStatus;
    cancelRequestedAt: string | null;
    doneAt: string | null;
    archivedAt: string | null;
    waitReason: string | null;
    waitTerminalReason: string | null;
    needsAnswer: boolean;
    open: boolean;
    waits: TaskTreeWait[];
    /** Null: nothing reported, which is not zero. */
    tokens: number | null;
}

export interface TreeQuestion {
    taskId: string;
    title: string;
    jobId: string;
    question: JobQuestion;
}

export interface TaskTree {
    taskId: string;
    above: { taskId: string; title: string }[];
    total: number;
    counts: { open: number; questions: number; failed: number; finished: number };
    tasks: TaskTreeNode[];
    tokens: { used: number; reported: number };
    questions: { total: number; items: TreeQuestion[] };
}

interface TreeRow {
    id: string;
    parent: string | null;
    depth: number;
    title: string | null;
    title_origin: TaskTitleOrigin | null;
    command: string;
    is_subtask: boolean;
    repo: string | null;
    executor: string | null;
    agent_name: string | null;
    head_id: string;
    status: JobStatus;
    cancel_requested_at: Date | null;
    done_at: Date | null;
    archived_at: Date | null;
    wait_reason: string | null;
    wait_terminal_reason: string | null;
    needs_answer: boolean;
    open: boolean;
    tokens: string | null;
    walked: string;
    max_depth: number;
    open_n: string;
    questions_n: string;
    failed_n: string;
    tokens_sum: string | null;
    tokens_reported: string;
}

/**
 * The rule for an open task, written once for the task page and the task list (docs/task-tree.md): its newest run is
 * unfinished, a wait of either kind is pending or a question is open, or its newest run failed and it is neither done nor
 * archived. Everything else is finished. `a` aliases a row with `status`, `waits_for_tasks`, `needs_answer`,
 * `wait_reason`, `wait_terminal_reason`, `done_at` and `archived_at`.
 */
export function taskOpenFragment(q: Sql | TransactionSql, a: string): Fragment {
    const c = (column: string) => q.unsafe(`${a}.${column}`);
    return q`(${c('status')} in ('queued', 'running') or ${c('waits_for_tasks')} or ${c('needs_answer')}
        or (${c('wait_reason')} is not null and ${c('wait_terminal_reason')} is null)
        or (${c('status')} in ('failed', 'dead') and ${c('done_at')} is null and ${c('archived_at')} is null))`;
}

/** A count or sum the database answered as text: a value that is not a safe integer fails the read. */
function safeInt(value: string | number | null, what: string): number {
    const n = typeof value === 'number' ? value : value === null ? 0 : Number(value);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error(`the tree's ${what} is not a safe integer`);
    return n;
}

/** The title a task shows, from the root row's columns; never empty, and never the command itself. */
function titleOf(id: string, task: { title: string | null; titleOrigin: TaskTitleOrigin | null; command: string }) {
    const text = displayTitle(task).text;
    return text === '' ? `Task #${id.slice(0, SHORT_ID_LENGTH)}` : text;
}

/** The tree of the thread `id` belongs to, or null when the organization has no such task; a failed read throws. */
export async function treeOf(ctx: JobStoreContext, id: string, callerRootId: string | null): Promise<TaskTree | null> {
    return ctx.sql.begin('isolation level repeatable read, read only', (tx) =>
        readTree(tx, ctx.orgId, id, callerRootId)
    );
}

async function readTree(
    tx: TransactionSql,
    orgId: string,
    id: string,
    callerRootId: string | null
): Promise<TaskTree | null> {
    const [start] = await tx<
        { root_job_id: string }[]
    >`select root_job_id from job where org_id = ${orgId} and id = ${id}`;
    if (start === undefined) return null;
    const rootId = start.root_job_id;
    const rows = await walkOf(tx, orgId, rootId);
    const first = rows[0];
    if (first === undefined || first.id !== rootId) throw new Error('the tree of a task has no readable top');
    if (first.max_depth >= ORCHESTRATION_ANCESTOR_LIMIT + 2)
        throw new Error('the tree of a task is deeper than any chain');

    const waits = await waitsOf(
        tx,
        orgId,
        rows.map((row) => row.id)
    );
    const questions = await openQuestionsBelow(tx, orgId, rootId, TREE_QUESTIONS_MAX);
    const above = await pathUp(tx, orgId, rootId, callerRootId);

    const walked = safeInt(first.walked, 'size');
    const open = safeInt(first.open_n, 'open count');
    return {
        taskId: rootId,
        above,
        total: walked - 1,
        counts: {
            open,
            questions: safeInt(first.questions_n, 'question count'),
            failed: safeInt(first.failed_n, 'failed count'),
            finished: walked - 1 - open,
        },
        tasks: rows.map((row) => ({
            taskId: row.id,
            parentTaskId: row.parent,
            title: titleOf(row.id, { title: row.title, titleOrigin: row.title_origin, command: row.command }),
            kind: row.is_subtask ? 'subtask' : 'task',
            repo: row.repo,
            agent: row.agent_name,
            executor: row.executor,
            headRunId: row.head_id,
            status: row.status,
            cancelRequestedAt: row.cancel_requested_at?.toISOString() ?? null,
            doneAt: row.done_at?.toISOString() ?? null,
            archivedAt: row.archived_at?.toISOString() ?? null,
            waitReason: row.wait_reason,
            waitTerminalReason: row.wait_terminal_reason,
            needsAnswer: row.needs_answer,
            open: row.open,
            waits: waits.get(row.id) ?? [],
            tokens: row.tokens === null ? null : safeInt(row.tokens, 'task tokens'),
        })),
        tokens: {
            used: safeInt(first.tokens_sum, 'token sum'),
            reported: safeInt(first.tokens_reported, 'reported count'),
        },
        questions: {
            total: questions.total,
            items: questions.items.map((item) => ({
                taskId: item.taskId,
                title: titleOf(item.taskId, item),
                jobId: item.jobId,
                question: item.question,
            })),
        },
    };
}

/**
 * Statement 1: the walk over the parent links, bounded in depth, facts per task, and the order of the page. The totals
 * are window aggregates over the WHOLE walk, taken before the limit; the order puts a branch with a question first, then
 * the other open branches, then depth, so a listed task always has its parent listed and the cut drops finished work first.
 */
async function walkOf(tx: Sql | TransactionSql, orgId: string, rootId: string): Promise<TreeRow[]> {
    return tx<TreeRow[]>`
        with recursive walk (id, parent, depth, path) as (
            select r.id, null::uuid, 0, array[r.id] from job r
            where r.org_id = ${orgId} and r.id = ${rootId} and r.id = r.root_job_id
            union all
            select j.id, w.id, w.depth + 1, w.path || j.id
            from walk w
            join job j on j.org_id = ${orgId} and j.orchestrator_root_job_id = w.id and j.id = j.root_job_id
            where w.depth <= ${ORCHESTRATION_ANCESTOR_LIMIT + 1}
        ),
        facts as (
            select w.id, w.parent, w.depth, w.path, r.created_at, r.title, r.title_origin, r.command,
                   r.source_root_job_id is not null as is_subtask, r.repo, r.executor,
                   (select a.name from agent a where a.org_id = r.org_id and a.id = r.agent_id) as agent_name,
                   job.id as head_id, ${readStatusFragment(tx)} as status, job.cancel_requested_at,
                   th.done_at, th.archived_at, wl.wait_reason, wl.wait_terminal_reason,
                   exists (
                       select 1 from job_question q join job qj on qj.org_id = q.org_id and qj.id = q.job_id
                       where q.org_id = ${orgId} and qj.root_job_id = w.id and ${questionOpen(tx, 'q', 'qj')}
                   ) as needs_answer,
                   ${threadWaitsFragment(tx, orgId, 'w.id')} as waits_for_tasks,
                   tu.tokens
            from walk w
            join job r on r.org_id = ${orgId} and r.id = w.id
            join lateral (
                select n.* from job n where n.org_id = ${orgId} and n.root_job_id = w.id
                order by n.created_at desc, n.id desc limit 1
            ) job on true
            cross join lateral (
                select max(m.done_at) as done_at, max(m.archived_at) as archived_at
                from job m where m.org_id = ${orgId} and m.root_job_id = w.id
            ) th
            ${waitLateralFragment(tx as Sql, orgId)}
            left join task_token_usage tu on tu.org_id = ${orgId} and tu.root_job_id = w.id
        ),
        flagged as (
            select f.*,
                   ${taskOpenFragment(tx, 'f')} as open
            from facts f
        ),
        below as (
            select a.id, bool_or(f.needs_answer) as asks_below, bool_or(f.open) as open_below
            from flagged f cross join lateral unnest(f.path) as a (id)
            group by a.id
        )
        select f.id, f.parent, f.depth, f.title, f.title_origin, f.command, f.is_subtask, f.repo, f.executor, f.agent_name,
               f.head_id, f.status, f.cancel_requested_at, f.done_at, f.archived_at, f.wait_reason,
               f.wait_terminal_reason, f.needs_answer, f.open, f.tokens::text as tokens,
               count(*) over ()::text as walked, (max(f.depth) over ())::int as max_depth,
               (count(*) filter (where f.depth > 0 and f.open) over ())::text as open_n,
               (count(*) filter (where f.depth > 0 and f.needs_answer) over ())::text as questions_n,
               (count(*) filter (where f.depth > 0 and f.open and f.status in ('failed', 'dead')
                                       and not f.needs_answer and not f.waits_for_tasks
                                       and not (f.wait_reason is not null and f.wait_terminal_reason is null)) over ())::text as failed_n,
               (sum(f.tokens) over ())::text as tokens_sum, (count(f.tokens) over ())::text as tokens_reported
        from flagged f join below b on b.id = f.id
        order by b.asks_below desc, b.open_below desc, f.depth, f.created_at, f.id
        limit ${1 + TREE_TASKS_MAX}
    `;
}

/** Statement 2: the pending waits of the listed tasks, each awaited task named, with whether it has answered. */
async function waitsOf(
    tx: Sql | TransactionSql,
    orgId: string,
    roots: readonly string[]
): Promise<Map<string, TaskTreeWait[]>> {
    const rows = await tx<
        {
            wait_id: string;
            root: string;
            mode: 'all' | 'any';
            deadline_at: Date;
            task_id: string | null;
            answered: boolean;
        }[]
    >`
        select t.id as wait_id, t.parent_root_job_id as root, t.mode, t.deadline_at, aj.root_job_id as task_id,
               ${awaitedAnsweredFragment(tx, 't', 'a.id')} as answered
        from task_wait t
        cross join lateral unnest(t.awaited) with ordinality as a (id, ord)
        left join job aj on aj.org_id = t.org_id and aj.id = a.id
        where t.org_id = ${orgId} and t.parent_root_job_id = any(${[...roots]}::uuid[]) and t.state = 'pending'
        order by t.created_at, t.id, a.ord
    `;
    const byWait = new Map<string, { root: string; wait: TaskTreeWait }>();
    for (const row of rows) {
        let entry = byWait.get(row.wait_id);
        if (entry === undefined) {
            entry = {
                root: row.root,
                wait: { mode: row.mode, deadlineAt: row.deadline_at.toISOString(), requests: [] },
            };
            byWait.set(row.wait_id, entry);
        }
        entry.wait.requests.push({ taskId: row.task_id, answered: row.answered });
    }
    const waits = new Map<string, TaskTreeWait[]>();
    for (const { root, wait } of byWait.values()) waits.set(root, [...(waits.get(root) ?? []), wait]);
    return waits;
}

/**
 * Statement 4: the tasks above `rootId`, top first, without it. The walk ends at a task without a parent or at
 * `callerRootId` (a task caller names nothing above its own thread); any other end throws, it is never "the top".
 */
async function pathUp(
    tx: Sql | TransactionSql,
    orgId: string,
    rootId: string,
    callerRootId: string | null
): Promise<{ taskId: string; title: string }[]> {
    const rows = await tx<
        {
            id: string;
            parent: string | null;
            depth: number;
            title: string | null;
            title_origin: TaskTitleOrigin | null;
            command: string;
        }[]
    >`
        with recursive up (id, parent, depth) as (
            select r.id, r.orchestrator_root_job_id, 0 from job r where r.org_id = ${orgId} and r.id = ${rootId}
            union all
            select j.id, j.orchestrator_root_job_id, u.depth + 1
            from up u join job j on j.org_id = ${orgId} and j.id = u.parent
            where u.depth <= ${ORCHESTRATION_ANCESTOR_LIMIT + 1} and u.id is distinct from ${callerRootId}::uuid
        )
        select up.id, up.parent, up.depth, r.title, r.title_origin, r.command
        from up join job r on r.org_id = ${orgId} and r.id = up.id
        order by up.depth
    `;
    const last = rows[rows.length - 1];
    const ended = last !== undefined && (callerRootId === null ? last.parent === null : last.id === callerRootId);
    if (!ended || rows.some((row, index) => row.depth !== index))
        throw new Error('the path above a task has no readable end');
    return rows
        .slice(1)
        .reverse()
        .map((row) => ({
            taskId: row.id,
            title: titleOf(row.id, { title: row.title, titleOrigin: row.title_origin, command: row.command }),
        }));
}
