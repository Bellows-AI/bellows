import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { TaskTree, TreeNode, TreeWait } from '../api/useTaskTree.js';
import { ScrollRegion } from '../components/ScrollRegion.js';
import { Skeleton } from '../components/Skeleton.js';
import { StateNote } from '../components/StateNote.js';
import { TaskStatus } from '../components/TaskStatus.js';
import { int, taskTime, tokens } from '../format.js';
import { type TaskStatus as TaskState, taskStatusLabel, taskTone } from '../task-tree.js';
import { askAnchorId, focusAsk } from './QuestionsBelow.js';
import { TaskSection } from './TaskSection.js';

type TabKey = 'open' | 'questions' | 'failed' | 'finished';

const TAB_LABEL: Record<TabKey, string> = {
    open: 'Open',
    questions: 'Questions',
    failed: 'Failed',
    finished: 'Finished',
};
const TAB_ORDER: readonly TabKey[] = ['open', 'questions', 'failed', 'finished'];

export const NOT_READ_AGAIN = 'This could not be read again. What follows may have changed.';
export const NOT_LISTED = 'a task that is not listed';
export const REMOVED_TASK = 'a removed task';

const isFailedNode = (node: TreeNode): boolean =>
    node.open &&
    (node.status === 'failed' || node.status === 'dead') &&
    !node.needsAnswer &&
    node.waits.length === 0 &&
    !(node.waitReason !== null && node.waitTerminalReason === null);

const MEMBERS: Record<TabKey, (node: TreeNode) => boolean> = {
    open: (node) => node.open,
    questions: (node) => node.needsAnswer,
    failed: isFailedNode,
    finished: (node) => !node.open,
};

const statusOf = (node: TreeNode): TaskState => ({
    status: node.status,
    cancelRequestedAt: node.cancelRequestedAt,
    doneAt: node.doneAt,
    waitReason: node.waitReason,
    waitTerminalReason: node.waitTerminalReason,
    needsAnswer: node.needsAnswer,
    waitsForTasks: node.waits.length > 0,
});

/** The word a task's status takes in this tree: its own, with a wait for tasks read from `waits`. */
export const nodeStatus = (node: TreeNode): { label: string; tone: ReturnType<typeof taskTone> } => ({
    label: taskStatusLabel(statusOf(node)),
    tone: taskTone(statusOf(node)),
});

const sameUtcDay = (a: Date, b: Date): boolean => a.toISOString().slice(0, 10) === b.toISOString().slice(0, 10);

/** A deadline as "18:40 UTC" the day it falls on, else with its date; the app reads every stamp in UTC. */
function untilOf(deadlineAt: string, now: Date): string {
    const at = new Date(deadlineAt);
    if (Number.isNaN(at.getTime())) return 'a time that could not be read';
    const stamp = taskTime(deadlineAt);
    return sameUtcDay(at, now) ? `${stamp.slice(-'HH:MM'.length)} UTC` : `${stamp} UTC`;
}

/** The tasks the list does not hold, said once and with a number, after the ones that can be named. */
function unlistedWords(count: number, finished: number): string | null {
    if (count === 0) return null;
    const what = count === 1 ? NOT_LISTED : `${count} tasks that are not listed`;
    return finished === 0 ? what : `${what} (${finished} finished)`;
}

/**
 * What a task waits for, in words: "Waiting for all of: A (finished), B. Until 18:40 UTC." A task is named by its title
 * from the list, else "a task that is not listed"; one the board no longer holds is "a removed task".
 */
export function waitWords(wait: TreeWait, titles: ReadonlyMap<string, string>, now: Date = new Date()): string {
    const named: string[] = [];
    const unlisted = { all: 0, finished: 0 };
    for (const request of wait.requests) {
        if (request.taskId !== null && !titles.has(request.taskId)) {
            unlisted.all += 1;
            if (request.answered) unlisted.finished += 1;
            continue;
        }
        const name = request.taskId === null ? REMOVED_TASK : titles.get(request.taskId)!;
        named.push(request.answered ? `${name} (finished)` : name);
    }
    const rest = unlistedWords(unlisted.all, unlisted.finished);
    if (rest !== null) named.push(rest);
    return `Waiting for ${wait.mode} of: ${named.join(', ')}. Until ${untilOf(wait.deadlineAt, now)}.`;
}

/** A wait's key: its mode and deadline and the tasks it names, so two waits of one task never collide. */
const waitKey = (wait: TreeWait): string =>
    `${wait.mode}:${wait.deadlineAt}:${wait.requests.map((request) => request.taskId ?? 'removed').join(',')}`;

/** The titles of every listed task of a tree, by task id. */
export const titlesOf = (tree: TaskTree): ReadonlyMap<string, string> =>
    new Map(tree.tasks.map((node) => [node.taskId, node.title]));

/** The wait of the task itself, one line each; null while it waits for nothing. */
export function TaskWaits({ tree, now }: { tree: TaskTree | null; now?: Date | undefined }) {
    const waits = tree?.tasks[0]?.waits ?? [];
    if (tree === null || waits.length === 0) return null;
    const titles = titlesOf(tree);
    return (
        <>
            {waits.map((wait) => (
                <p key={waitKey(wait)} className="muted task-wait">
                    {waitWords(wait, titles, now)}
                </p>
            ))}
        </>
    );
}

function Tokens({ value }: { value: number | null }) {
    if (value === null) {
        return (
            <span className="tasks-below-tokens" title="No tokens reported yet">
                <span aria-hidden="true">—</span>
                <span className="visually-hidden">No tokens reported yet</span>
            </span>
        );
    }
    return (
        <span className="tasks-below-tokens" title={`${int(value)} tokens`}>
            <span aria-hidden="true">{tokens(value)}</span>
            <span className="visually-hidden">{int(value)} tokens</span>
        </span>
    );
}

/** The status at the right end of a row; a task that asks says so with a link to its question. */
function RowStatus({ node, asked }: { node: TreeNode; asked: boolean }) {
    const { label, tone } = nodeStatus(node);
    if (tone !== 'answer') return <TaskStatus label={label} tone={tone} />;
    return asked ? (
        <a
            className="tasks-below-needs"
            href={`#${askAnchorId(node.taskId)}`}
            onClick={(event) => {
                event.preventDefault();
                focusAsk(node.taskId);
            }}
        >
            {label}
        </a>
    ) : (
        <Link className="tasks-below-needs" to={`/tasks/${node.taskId}`}>
            {label}
        </Link>
    );
}

function RowFacts({ node }: { node: TreeNode }) {
    const parts = [
        node.agent ?? node.executor,
        node.repo,
        node.kind === 'subtask' ? 'subtask' : null,
        node.archivedAt === null ? null : 'Archived',
    ];
    return (
        <span className="tasks-below-facts">{parts.filter((part): part is string => part !== null).join(' · ')}</span>
    );
}

interface RowContext {
    asked: ReadonlySet<string>;
    titles: ReadonlyMap<string, string>;
    topId: string;
    now: Date | undefined;
}

/** One task: its title and status, then its agent, repository and tokens, and what it waits for. */
function TaskRow({ node, context, below }: { node: TreeNode; context: RowContext; below: boolean }) {
    const parentId = node.parentTaskId;
    // The row (not the list item, which holds the tasks nested below) opens its task from anywhere through the title link,
    // stretched over it; "Needs answer" and the parent link keep their own clicks (`.row-link` in primitives.css).
    return (
        <div className="tasks-below-row row-link">
            <div className="tasks-below-line">
                <Link className="tasks-below-title row-link-target" to={`/tasks/${node.taskId}`} title={node.title}>
                    {node.title}
                </Link>
                <RowStatus node={node} asked={context.asked.has(node.taskId)} />
            </div>
            <div className="tasks-below-line tasks-below-meta">
                <RowFacts node={node} />
                <Tokens value={node.tokens} />
            </div>
            {below && parentId !== null && parentId !== context.topId ? (
                <p className="tasks-below-parent">
                    Below{' '}
                    {context.titles.has(parentId) ? (
                        <Link to={`/tasks/${parentId}`}>{context.titles.get(parentId)}</Link>
                    ) : (
                        NOT_LISTED
                    )}
                </p>
            ) : null}
            {node.waits.map((wait) => (
                <p key={waitKey(wait)} className="tasks-below-wait">
                    {waitWords(wait, context.titles, context.now)}
                </p>
            ))}
        </div>
    );
}

/** The ids of `nodes` that satisfy `own`, and of every listed ancestor of one that does (the parents come first in `nodes`). */
function withAncestors(nodes: readonly TreeNode[], own: (node: TreeNode) => boolean): Set<string> {
    const marked = new Set<string>();
    for (const node of [...nodes].reverse()) {
        if (!own(node) && !marked.has(node.taskId)) continue;
        marked.add(node.taskId);
        if (node.parentTaskId !== null) marked.add(node.parentTaskId);
    }
    return marked;
}

/**
 * The open tasks as a forest by parent: a finished task stays only while something below it is open, and the branch with a
 * question comes first among its siblings at every level (the board's creation order otherwise).
 */
export function openForest(tree: TaskTree): Map<string, TreeNode[]> {
    const below = tree.tasks.slice(1);
    const shown = withAncestors(below, (node) => node.open);
    const asking = withAncestors(below, (node) => node.needsAnswer);
    const children = new Map<string, TreeNode[]>();
    for (const node of below) {
        if (!shown.has(node.taskId) || node.parentTaskId === null) continue;
        children.set(node.parentTaskId, [...(children.get(node.parentTaskId) ?? []), node]);
    }
    for (const siblings of children.values()) {
        siblings.sort((a, b) => Number(asking.has(b.taskId)) - Number(asking.has(a.taskId)));
    }
    return children;
}

/** The open tasks as nested lists. */
function OpenTree({ tree, context }: { tree: TaskTree; context: RowContext }) {
    const children = openForest(tree);
    const branch = (parentId: string) => {
        const nodes = children.get(parentId) ?? [];
        if (nodes.length === 0) return null;
        return (
            <ul>
                {nodes.map((node) => (
                    <li key={node.taskId}>
                        <TaskRow node={node} context={context} below={false} />
                        {branch(node.taskId)}
                    </li>
                ))}
            </ul>
        );
    };
    return branch(tree.taskId) ?? <p className="muted">Every task below is finished.</p>;
}

function FlatList({ nodes, context }: { nodes: TreeNode[]; context: RowContext }) {
    return (
        <ul>
            {nodes.map((node) => (
                <li key={node.taskId}>
                    <TaskRow node={node} context={context} below />
                </li>
            ))}
        </ul>
    );
}

/** The counts the tabs carry; a tab with nothing in it is not shown, except Open. */
export function visibleTabs(tree: TaskTree): { key: TabKey; count: number }[] {
    return TAB_ORDER.map((key) => ({ key, count: tree.counts[key] })).filter(
        ({ key, count }) => key === 'open' || count > 0
    );
}

const plural = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`;

/** The tile's head aside: how many tasks, and how many questions are open in the whole tree. */
export const asideOf = (tree: TaskTree): string =>
    tree.questions.total > 0
        ? `${plural(tree.total, 'task')} · ${plural(tree.questions.total, 'question')}`
        : plural(tree.total, 'task');

function Sum({ tree }: { tree: TaskTree }) {
    // Nothing reported is not zero: no line at all, rather than "0 tokens" and a count of tasks that said none.
    if (tree.tokens.reported === 0) return null;
    const silent = tree.total + 1 - tree.tokens.reported;
    return (
        <p className="tasks-below-sum muted">
            <strong>{int(tree.tokens.used)}</strong> tokens in this task and all tasks below it.
            {silent > 0 ? ` ${silent} of them reported none yet.` : ''}
        </p>
    );
}

function Tabs({
    uid,
    tabs,
    active,
    onSelect,
}: {
    uid: string;
    tabs: { key: TabKey; count: number }[];
    active: TabKey;
    onSelect: (key: TabKey) => void;
}) {
    const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
        const keys = tabs.map((tab) => tab.key);
        const at = keys.indexOf(active);
        const next: Partial<Record<string, TabKey>> = {
            ArrowRight: keys[(at + 1) % keys.length]!,
            ArrowLeft: keys[(at - 1 + keys.length) % keys.length]!,
            Home: keys[0]!,
            End: keys[keys.length - 1]!,
        };
        const target = next[event.key];
        if (target === undefined) return;
        event.preventDefault();
        onSelect(target);
        event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-tab="${target}"]`)?.focus();
    };
    return (
        <div className="tabs tasks-below-tabs" role="tablist" aria-label="Tasks below">
            {tabs.map(({ key, count }) => (
                <button
                    key={key}
                    type="button"
                    role="tab"
                    id={`${uid}-tab-${key}`}
                    data-tab={key}
                    aria-selected={key === active}
                    aria-controls={`${uid}-panel`}
                    tabIndex={key === active ? 0 : -1}
                    onClick={() => onSelect(key)}
                    onKeyDown={onKeyDown}
                >
                    {TAB_LABEL[key]} {count > 0 ? <span className="tasks-below-count">{count}</span> : null}
                </button>
            ))}
        </div>
    );
}

/** The body of the tile before there is a tree to show: the failed read, with Retry. */
function UnreadBody({ error, onRetry }: { error: string; onRetry: () => void }) {
    return (
        <>
            <StateNote state="error">{error}</StateNote>
            <button type="button" onClick={onRetry}>
                Retry
            </button>
        </>
    );
}

/**
 * When a poll removes the selected tab, Open is selected. Focus moves to Open only if the removed tab held it (read in the
 * render before the commit, while the tab is still in the page), and is taken from nobody else.
 */
function useFallbackToOpen(uid: string, selected: TabKey, active: TabKey, select: (key: TabKey) => void): void {
    const focusOnSelected = useRef(false);
    if (typeof document !== 'undefined') {
        focusOnSelected.current =
            document.activeElement !== null &&
            document.activeElement === document.getElementById(`${uid}-tab-${selected}`);
    }
    useEffect(() => {
        if (active === selected) return;
        if (focusOnSelected.current) document.getElementById(`${uid}-tab-${active}`)?.focus();
        select(active);
    }, [active, selected, uid, select]);
}

/** The first read's stand-in, as tall as the tile it holds the place of. */
function TilePlace() {
    return (
        <section className="panel tasks-below-place">
            <Skeleton shape="card" size="form" label="Loading the tasks below…" />
        </section>
    );
}

/**
 * The right column's "Tasks below" tile, on every task page: on the top task the whole tree, on a nested one its own
 * part. Nothing while the first read runs or when nothing is below; a failed first read is an error with Retry and
 * "Not read", never "no tasks"; a failed later read keeps the last rows under its error. The chosen tab is held here, so
 * a poll keeps it and leaving the page ends it.
 */
export function TasksBelow({
    tree,
    error,
    onRetry,
    expected = false,
    now,
}: {
    tree: TaskTree | null;
    error: string | null;
    onRetry: () => void;
    /** The thread already says tasks are below: the first read holds the tile's place instead of pushing the page down when it lands. */
    expected?: boolean;
    now?: Date | undefined;
}) {
    const uid = useId();
    const [selected, setSelected] = useState<TabKey>('open');
    const tabs = tree === null ? [] : visibleTabs(tree);
    const active = tabs.some((tab) => tab.key === selected) ? selected : 'open';
    useFallbackToOpen(uid, selected, active, setSelected);

    // An empty tree whose last read succeeded draws nothing; one whose later read failed says so, never hiding it. The tile
    // is one element whether it shows the tree or the failed read, so its fold state survives the switch.
    if (tree === null || (tree.total === 0 && error !== null)) {
        if (error === null) return expected ? <TilePlace /> : null;
        return (
            <TaskSection title="Tasks below" aside="Not read" defaultOpen>
                <UnreadBody error={error} onRetry={onRetry} />
            </TaskSection>
        );
    }
    if (tree.total === 0) return null;

    // The tasks whose open question is in the conversation: their "Needs answer" moves focus there.
    const asked = new Set(tree.questions.items.map((item) => item.taskId));
    const context: RowContext = { asked, titles: titlesOf(tree), topId: tree.taskId, now };
    const members = tree.tasks.slice(1).filter(MEMBERS[active]);
    const listedAll = members.length;
    return (
        <TaskSection title="Tasks below" aside={asideOf(tree)} defaultOpen>
            {error === null ? null : <UnreadBody error={NOT_READ_AGAIN} onRetry={onRetry} />}
            <Tabs uid={uid} tabs={tabs} active={active} onSelect={setSelected} />
            <div role="tabpanel" id={`${uid}-panel`} aria-labelledby={`${uid}-tab-${active}`}>
                <ScrollRegion className="tasks-below-list" aria-label={`${TAB_LABEL[active]} tasks below`}>
                    {active === 'open' ? (
                        <OpenTree tree={tree} context={context} />
                    ) : (
                        <FlatList nodes={members} context={context} />
                    )}
                </ScrollRegion>
                {listedAll < tree.counts[active] ? (
                    <p className="muted tasks-below-cut">
                        Showing {listedAll} of {tree.counts[active]}. Open a task to see what is below it.
                    </p>
                ) : null}
            </div>
            <Sum tree={tree} />
        </TaskSection>
    );
}
