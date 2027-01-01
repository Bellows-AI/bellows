/**
 * `GET /api/tasks?view=tree`: the task list as trees, a task with the tasks below it inside its row. Two statements in ONE
 * repeatable-read snapshot: the trees (state, counts, previews, the page, the trees that ask) over the organization's
 * threads, then the lines of the trees they chose. Titles are member content: nothing here logs them or the search.
 * The rules are in docs/task-tree.md.
 */
import { displayTitle, ORCHESTRATION_ANCESTOR_LIMIT, type TaskTitleOrigin } from '@factory-ai/core/contract';
import type { Fragment, Sql, TransactionSql } from 'postgres';
import { decodeCursor, encodeCursor, type TaskCursor } from '../task-summary.js';
import type { JobStoreContext } from './job-store-context.js';
import type { JobStatus } from './job-store-job-types.js';
import type { TaskListFilters, TaskSummary } from './job-store-reads.js';
import { stampOf, toTask, type TaskRow } from './job-store-rows.js';
import { taskAuthorWhere, taskQWhere, taskRepoWhere, taskSetFragment } from './job-store-task-set.js';
import { taskOpenFragment } from './job-store-tree.js';

/** Nested lines sent per tree. */
export const TREE_LINES_MAX = 30;
/** Trees sent under "Needs answer". */
export const ASKING_TREES_MAX = 50;
const SHORT_ID_LENGTH = 8;
/** The characters of a command a line reads: a title is its first line, cut at 80 characters. */
const COMMAND_READ_MAX = 2000;

/** The task page that is open: its tree and the task itself are named in the navigation. */
export type TaskTreeFilters = TaskListFilters & { open?: string | undefined };

export type TaskTreeState = 'running' | 'review' | 'past' | 'archived';

export interface TaskTreeListResponse {
    navigation: {
        counts: { running: number; review: number; past: number; archived: number };
        running: TaskTreeItem[];
        review: TaskTreeItem[];
        open: { tree: TaskTreeItem; line: TaskTreeLine | null } | null;
    };
    /** First page only: every tree with an open question that passes state and filters; null when read with a cursor. */
    asking: { total: number; items: TaskTreeRow[] } | null;
    page: { items: TaskTreeRow[]; nextCursor: string | null };
}

/** The top task itself, as in the flat list, and the state of its whole tree. */
export interface TaskTreeItem extends TaskSummary {
    state: TaskTreeState;
    asks: boolean;
    treeActivityAt: string;
}

export interface TaskTreeRow extends TaskTreeItem {
    below: { total: number; finished: number; asking: number; lines: TaskTreeLine[] };
}

export interface TaskTreeLine {
    id: string;
    parentTaskId: string;
    title: string;
    repo: string | null;
    status: JobStatus;
    cancelRequestedAt: string | null;
    doneAt: string | null;
    archivedAt: string | null;
    waitReason: string | null;
    waitTerminalReason: string | null;
    waitsForTasks: boolean;
    needsAnswer: boolean;
    activityAt: string;
    /** Behind "Show N finished": nothing in its branch is open or a shown match. */
    finished: boolean;
}

interface TreeItemRow extends TaskRow {
    state: TaskTreeState;
    asks: boolean;
    tree_activity_at: Date | string;
}

interface Statement1 {
    counts: { running: number; review: number; past: number; archived: number } | null;
    running_preview: TreeItemRow[] | null;
    review_preview: TreeItemRow[] | null;
    asking_total: string | null;
    asking: TreeItemRow[] | null;
    page: TreeItemRow[] | null;
    open_task: string | null;
    open_tree: TreeItemRow | null;
}

interface LineRow {
    id: string;
    parent: string | null;
    top: string;
    depth: number;
    title: string | null;
    title_origin: TaskTitleOrigin | null;
    command: string;
    repo: string | null;
    status: JobStatus;
    cancel_requested_at: Date | null;
    done_at: Date | null;
    archived_at: Date | null;
    wait_reason: string | null;
    wait_terminal_reason: string | null;
    waits_for_tasks: boolean;
    needs_answer: boolean;
    activity_at: Date;
    created_at: Date;
    asks_below: boolean;
    finished: boolean;
    rn: string;
    total: string;
    finished_n: string;
    asking_n: string;
}

/** A count the database answered as text: a value that is not a safe integer fails the read. */
function safeInt(value: string | number | null, what: string): number {
    const n = typeof value === 'number' ? value : value === null ? 0 : Number(value);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error(`the task list's ${what} is not a safe integer`);
    return n;
}

function itemOf(row: TreeItemRow): TaskTreeItem {
    return { ...toTask(row), state: row.state, asks: row.asks, treeActivityAt: stampOf(row.tree_activity_at)! };
}

function treeStateWhere(sql: Sql, state: TaskListFilters['state']): Fragment {
    return state === 'attention' ? sql`state in ('running', 'review')` : sql`state = ${state}`;
}

function treeCursorWhere(sql: Sql, cursor: TaskCursor | null, newest: boolean): Fragment {
    if (cursor === null) return sql``;
    return newest
        ? sql`and (tree_activity_at, id) < (${cursor.activityAt}::timestamptz, ${cursor.rootId}::uuid)`
        : sql`and (tree_activity_at, id) > (${cursor.activityAt}::timestamptz, ${cursor.rootId}::uuid)`;
}

/** The task filters of one task: search, repository and author hold on the SAME task. */
function matchFragment(sql: Sql, filters: TaskListFilters): Fragment {
    // Always true or false: a task without a repository or an author compares null, which is neither.
    return sql`coalesce(true ${taskQWhere(sql, filters.q)} ${taskRepoWhere(sql, filters.repo)} ${taskAuthorWhere(sql, filters.author)}, false)`;
}

function treeCursorOf(filters: TaskTreeFilters): TaskCursor | null {
    if (filters.cursor === undefined) return null;
    const cursor = decodeCursor(filters.cursor, { ...filters, view: 'tree' });
    if (cursor === null) throw new Error('invalid task cursor');
    return cursor;
}

export async function listTaskTreesOf(ctx: JobStoreContext, filters: TaskTreeFilters): Promise<TaskTreeListResponse> {
    return ctx.sql.begin('isolation level repeatable read, read only', async (tx) => {
        // The planner prices the shared task set high, so the default JIT spends seconds compiling a query that runs
        // in a fraction of that (docs/limits.md): this read, and only this read, does without it.
        await tx`select set_config('jit', 'off', true)`;
        const first = await treesOf(ctx, tx, filters);
        const ids = chosenTrees(first);
        const lines = ids.length === 0 ? [] : await linesOf(ctx, tx, filters, { ids, openTask: first.open_task });
        return assemble(filters, first, lines);
    });
}

function chosenTrees(first: Statement1): string[] {
    const ids = new Set<string>();
    for (const row of [...(first.page ?? []), ...(first.asking ?? [])]) ids.add(row.id);
    if (first.open_tree !== null) ids.add(first.open_tree.id);
    return [...ids];
}

/** Statement 1: the trees. Open and finished, the state of a tree and the keyset order are decided here, once. */
async function treesOf(ctx: JobStoreContext, tx: TransactionSql, filters: TaskTreeFilters): Promise<Statement1> {
    const { orgId, taskPreviewColumns } = ctx;
    const sql = tx as unknown as Sql;
    const cursor = treeCursorOf(filters);
    const newest = filters.sort === 'newest';
    const order = newest ? sql`tree_activity_at desc, id desc` : sql`tree_activity_at asc, id asc`;
    const stateWhere = treeStateWhere(sql, filters.state);
    const columns = sql`${taskPreviewColumns}, state, asks, tree_activity_at`;
    const withAsking = cursor === null;
    const [row] = await tx<Statement1[]>`
        with recursive ${taskSetFragment(sql, orgId, filters.within, undefined)},
        link as materialized (
            -- The parent links of listed threads, linked rows only (job_orchestrator_idx holds just those). Joined to
            -- the set by its key, so the planner knows how many there are: a nested loop over them is minutes.
            select r.id, r.orchestrator_root_job_id as parent
            from job r join task t on t.id = r.id
            where r.org_id = ${orgId} and r.orchestrator_root_job_id is not null
        ),
        linked as (
            select l.id from link l where l.parent in (select id from task)
        ),
        tops as (
            -- A task whose parent is not listed (a replay, a broken link) is a top of its own: it never disappears.
            select t.id from task t where t.id not in (select id from linked)
        ),
        below (id, top, depth) as (
            select l.id, l.parent, 1 from link l join tops on tops.id = l.parent
            union all
            select l.id, b.top, b.depth + 1 from below b join link l on l.parent = b.id
            where b.depth <= ${ORCHESTRATION_ANCESTOR_LIMIT + 1}
        ),
        member as (
            select t.id, coalesce(b.top, t.id) as top, coalesce(b.depth, 0) as depth, t.activity_at, t.archived_at,
                   t.terminal, t.done_at, t.needs_answer, ${taskOpenFragment(sql, 't')} as open,
                   ${matchFragment(sql, filters)} as matches
            from task t left join below b on b.id = t.id
        ),
        tree as (
            select m.top as id, max(m.activity_at) as tree_activity_at, bool_or(m.needs_answer) as asks,
                   bool_or(m.matches) as listed,
                   case when bool_and(m.archived_at is not null) then 'archived'
                        when bool_or(m.archived_at is null and not m.terminal) then 'running'
                        when bool_or(m.depth = 0 and m.archived_at is null and m.done_at is null)
                             or bool_or(m.depth > 0 and m.open) then 'review'
                        else 'past' end as state
            from member m group by m.top
        ),
        tt as (
            select task.*, tree.state, tree.asks, tree.tree_activity_at, tree.listed
            from tree join task on task.id = tree.id
        ),
        asked as (
            select * from tt where listed and ${stateWhere} and asks
        ),
        open_root as (
            select j.root_job_id as id from job j where j.org_id = ${orgId} and j.id = ${filters.open ?? null}::uuid
        )
        select
            (select json_build_object(
                        'running', count(*) filter (where state = 'running'),
                        'review', count(*) filter (where state = 'review'),
                        'past', count(*) filter (where state = 'past'),
                        'archived', count(*) filter (where state = 'archived'))
             from tree) as counts,
            (select coalesce(json_agg(p), '[]'::json)
             from (select ${columns} from tt where state = 'running'
                   order by asks desc, tree_activity_at desc, id desc limit 3) p) as running_preview,
            (select coalesce(json_agg(p), '[]'::json)
             from (select ${columns} from tt where state = 'review'
                   order by asks desc, tree_activity_at desc, id desc limit 5) p) as review_preview,
            ${
                withAsking
                    ? sql`(select count(*)::text from asked) as asking_total,
                          (select coalesce(json_agg(p), '[]'::json)
                           from (select ${columns} from asked order by ${order} limit ${ASKING_TREES_MAX}) p) as asking,`
                    : sql`null::text as asking_total, null::json as asking,`
            }
            (select coalesce(json_agg(p), '[]'::json)
             from (select ${columns} from tt
                   where listed and ${stateWhere} ${treeCursorWhere(sql, cursor, newest)}
                   order by ${order} limit ${filters.limit + 1}) p) as page,
            (select m.id::text from member m join open_root o on o.id = m.id) as open_task,
            (select row_to_json(p)
             from (select ${columns} from tt
                   where id = (select m.top from member m join open_root o on o.id = m.id)) p) as open_tree
    `;
    if (row === undefined) throw new Error('the task list answered no row');
    return row;
}

/**
 * Statement 2: the lines of the chosen trees. The walk goes down from their ids over `job_orchestrator_idx`; flags go up
 * to the ancestors, so the cut keeps a branch with a match, a question or open work, and a listed line has its parent
 * listed. Counts are taken before the cut. The open task's line is always sent, cut or not.
 */
async function linesOf(
    ctx: JobStoreContext,
    tx: TransactionSql,
    filters: TaskTreeFilters,
    { ids, openTask }: { ids: string[]; openTask: string | null }
): Promise<LineRow[]> {
    const { orgId } = ctx;
    const sql = tx as unknown as Sql;
    return tx<LineRow[]>`
        with recursive walk (id, parent, top, depth, path) as (
            select t, null::uuid, t, 0, array[t] from unnest(${ids}::uuid[]) as t
            union all
            select j.id, w.id, w.top, w.depth + 1, w.path || j.id
            from walk w
            join job j on j.org_id = ${orgId} and j.orchestrator_root_job_id = w.id and j.id = j.root_job_id
                      and j.review_of is null and not j.is_replay
            where w.depth <= ${ORCHESTRATION_ANCESTOR_LIMIT + 1} and not j.id = any(w.path)
        ),
        ${taskSetFragment(sql, orgId, undefined, sql`select id from walk`)},
        node as (
            select w.id, w.parent, w.top, w.depth, w.path, t.title, t.title_origin, left(t.command, ${COMMAND_READ_MAX}) as command, t.repo, t.status,
                   t.cancel_requested_at, t.done_at, t.archived_at, t.wait_reason, t.wait_terminal_reason,
                   t.waits_for_tasks, t.needs_answer, t.activity_at, t.created_at,
                   ${taskOpenFragment(sql, 't')} as open, ${matchFragment(sql, filters)} as matches
            from walk w join task t on t.id = w.id
        ),
        shown as (
            -- A match is shown when a search is given, or when the top task itself does not match.
            select n.*, (n.matches and (${filters.q !== undefined} or not tp.matches)) as shown_match
            from node n join node tp on tp.id = n.top and tp.depth = 0
        ),
        flags as (
            select a.id, bool_or(s.shown_match) as match_below, bool_or(s.needs_answer) as asks_below,
                   bool_or(s.open) as open_below
            from shown s cross join lateral unnest(s.path) as a (id)
            group by a.id
        ),
        lines as (
            select s.id, s.parent, s.top, s.depth, s.title, s.title_origin, s.command, s.repo, s.status,
                   s.cancel_requested_at, s.done_at, s.archived_at, s.wait_reason, s.wait_terminal_reason,
                   s.waits_for_tasks, s.needs_answer, s.activity_at, s.created_at, f.asks_below,
                   not (f.open_below or f.match_below) as finished,
                   row_number() over (partition by s.top, s.depth > 0
                                      order by f.match_below desc, f.asks_below desc, f.open_below desc,
                                               s.depth, s.created_at, s.id) as rn
            from shown s join flags f on f.id = s.id
        ),
        counted as (
            -- The totals are taken over every task of the tree, before the cut below.
            select l.*,
                   (count(*) filter (where l.depth > 0) over (partition by l.top))::text as total,
                   (count(*) filter (where l.depth > 0 and l.finished) over (partition by l.top))::text as finished_n,
                   (count(*) filter (where l.depth > 0 and l.needs_answer) over (partition by l.top))::text as asking_n
            from lines l
        )
        select c.* from counted c
        where c.depth = 0 or c.rn <= ${TREE_LINES_MAX} or c.id = ${openTask}::uuid
        order by c.top, c.depth, c.created_at, c.id
    `;
}

function titleOf(
    id: string,
    task: { title: string | null; titleOrigin: TaskTitleOrigin | null; command: string }
): string {
    const text = displayTitle(task).text;
    return text === '' ? `Task #${id.slice(0, SHORT_ID_LENGTH)}` : text;
}

function lineOf(row: LineRow): TaskTreeLine {
    return {
        id: row.id,
        parentTaskId: row.parent!,
        title: titleOf(row.id, { title: row.title, titleOrigin: row.title_origin, command: row.command }),
        repo: row.repo,
        status: row.status,
        cancelRequestedAt: stampOf(row.cancel_requested_at),
        doneAt: stampOf(row.done_at),
        archivedAt: stampOf(row.archived_at),
        waitReason: row.wait_reason,
        waitTerminalReason: row.wait_terminal_reason,
        waitsForTasks: row.waits_for_tasks,
        needsAnswer: row.needs_answer,
        activityAt: stampOf(row.activity_at)!,
        finished: row.finished,
    };
}

/** The lines of one tree in display order: branches that ask first among their siblings, then by creation. */
function ordered(rows: LineRow[]): LineRow[] {
    const children = new Map<string, LineRow[]>();
    for (const row of rows) {
        if (row.depth === 0 || row.parent === null) continue;
        children.set(row.parent, [...(children.get(row.parent) ?? []), row]);
    }
    const out: LineRow[] = [];
    const visit = (id: string) => {
        const kids = (children.get(id) ?? []).sort(
            (a, b) =>
                Number(b.asks_below) - Number(a.asks_below) ||
                a.created_at.getTime() - b.created_at.getTime() ||
                (a.id < b.id ? -1 : 1)
        );
        for (const kid of kids) {
            out.push(kid);
            visit(kid.id);
        }
    };
    const top = rows.find((row) => row.depth === 0);
    if (top !== undefined) visit(top.id);
    return out;
}

/** The tree of the open task page and, when the task is nested in it, its line. */
function openOf(first: Statement1, lines: LineRow[]): TaskTreeListResponse['navigation']['open'] {
    const { open_tree: tree, open_task: task } = first;
    if (tree === null) return null;
    if (task === null || task === tree.id) return { tree: itemOf(tree), line: null };
    const line = lines.find((row) => row.id === task);
    if (line === undefined) throw new Error('the open task has no line');
    return { tree: itemOf(tree), line: lineOf(line) };
}

function assemble(filters: TaskTreeFilters, first: Statement1, lines: LineRow[]): TaskTreeListResponse {
    const byTop = new Map<string, LineRow[]>();
    for (const row of lines) byTop.set(row.top, [...(byTop.get(row.top) ?? []), row]);
    const rowOf = (item: TreeItemRow): TaskTreeRow => {
        const own = byTop.get(item.id);
        const head = own?.find((row) => row.depth === 0);
        if (head === undefined) throw new Error('a chosen tree has no top row');
        const listed = ordered(own!).filter((row) => Number(row.rn) <= TREE_LINES_MAX);
        return {
            ...itemOf(item),
            below: {
                total: safeInt(head.total, 'size'),
                finished: safeInt(head.finished_n, 'finished count'),
                asking: safeInt(head.asking_n, 'question count'),
                lines: listed.map(lineOf),
            },
        };
    };
    const pageRows = first.page ?? [];
    const items = pageRows.slice(0, filters.limit).map(rowOf);
    const last = items[items.length - 1];
    const nextCursor =
        pageRows.length <= filters.limit || last === undefined
            ? null
            : encodeCursor({
                  sort: filters.sort,
                  state: filters.state,
                  view: 'tree',
                  q: filters.q,
                  repo: filters.repo,
                  author: filters.author,
                  activityAt: last.treeActivityAt,
                  rootId: last.id,
              });
    const counts = first.counts;
    if (counts === null) throw new Error('the task list answered no counts');
    return {
        navigation: {
            counts,
            running: (first.running_preview ?? []).map(itemOf),
            review: (first.review_preview ?? []).map(itemOf),
            open: openOf(first, lines),
        },
        asking:
            first.asking === null
                ? null
                : { total: safeInt(first.asking_total, 'question count'), items: first.asking.map(rowOf) },
        page: { items, nextCursor },
    };
}
