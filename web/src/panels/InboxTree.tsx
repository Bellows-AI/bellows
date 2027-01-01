import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Link } from 'react-router-dom';
import type { TaskTreeLine, TaskTreeRow } from '../api/task-trees.js';
import type { InboxFilters, TaskSummary } from '../api/useTasks.js';
import { Avatar } from '../components/Avatar.js';
import { Icon } from '../components/Icon.js';
import { RelativeTime } from '../components/RelativeTime.js';
import { TaskStatus } from '../components/TaskStatus.js';
import { taskTitleText } from '../task-title.js';
import { isPlainSuccess, taskDotClass, taskStatusLabel, taskTone } from '../task-tree.js';
import type { TaskStatus as TaskState, TaskTone } from '../task-tree.js';

/**
 * One top task of the inbox with the tasks below it inside its row: the row as it always was, then a nested list of
 * slim lines, one each (docs/design-system/inbox.md). Open and failed tasks below are shown, finished ones sit behind
 * "Show N finished"; a number after the title folds the lot. Real nested lists, no `role="tree"`.
 */

/** Past and Archived start folded; the others open. */
const FOLDED_TABS: readonly InboxFilters['state'][] = ['past', 'archived'];
/** Nesting stops indenting past this level. */
const INDENT_LEVELS = 4;
const ARCHIVED_LABEL = 'Archived';

/** What a person folded or unfolded, by task id: it survives a poll and a move under another heading. */
export interface TreeMemory {
    open: Readonly<Record<string, boolean>>;
    finished: Readonly<Record<string, boolean>>;
    setOpen: (id: string, open: boolean) => void;
    setFinished: (id: string, shown: boolean) => void;
}

export function useTreeMemory(): TreeMemory {
    const [open, setOpenMap] = useState<Record<string, boolean>>({});
    const [finished, setFinishedMap] = useState<Record<string, boolean>>({});
    return {
        open,
        finished,
        setOpen: (id, value) => setOpenMap((prev) => ({ ...prev, [id]: value })),
        setFinished: (id, value) => setFinishedMap((prev) => ({ ...prev, [id]: value })),
    };
}

const statusOf = (task: {
    status: TaskState['status'];
    cancelRequestedAt: string | null;
    doneAt: string | null;
    waitReason: string | null;
    waitTerminalReason: string | null;
    needsAnswer: boolean;
    waitsForTasks?: boolean;
}): TaskState => ({
    status: task.status,
    cancelRequestedAt: task.cancelRequestedAt,
    doneAt: task.doneAt,
    waitReason: task.waitReason,
    waitTerminalReason: task.waitTerminalReason,
    needsAnswer: task.needsAnswer,
    waitsForTasks: task.waitsForTasks === true,
});

/** The row's leading mark: a question's speech bubble, else the status dot, else nothing. */
function RowMark({ tone, dot }: { tone: TaskTone; dot: string }) {
    if (tone === 'answer') return <Icon name="message-square" />;
    return dot !== '' ? <span className={`sidenav-dot ${dot}`} /> : null;
}

/** The line under the title: what a running task is doing, or what a finished one said. A
 * queued or parked task has neither, and a stale line would lie about a run no longer going. */
function rowSummary(task: TaskSummary): string | null {
    const line = task.status === 'running' ? task.activity : task.status === 'queued' ? null : task.summary;
    return line !== null && line.trim() !== '' ? line : null;
}

function Author({ author }: { author: TaskSummary['author'] }) {
    if (author === null) {
        return (
            <span className="inbox-author">
                <span className="avatar avatar-fallback" aria-hidden="true">
                    ?
                </span>
                <span className="inbox-cell-text">Unknown author</span>
            </span>
        );
    }
    return (
        <span className="inbox-author">
            <Avatar author={author} size={28} />
            <span className="inbox-cell-text" title={author.login}>
                {author.login}
            </span>
        </span>
    );
}

interface LineNode {
    line: TaskTreeLine;
    kids: LineNode[];
}

/** The lines to draw as nested nodes: open and failed ones, and the finished ones when they are shown. */
function lineNodes(row: TaskTreeRow, showFinished: boolean): LineNode[] {
    const byParent = new Map<string, TaskTreeLine[]>();
    for (const line of row.below.lines) {
        if (line.finished && !showFinished) continue;
        byParent.set(line.parentTaskId, [...(byParent.get(line.parentTaskId) ?? []), line]);
    }
    const build = (id: string): LineNode[] => (byParent.get(id) ?? []).map((line) => ({ line, kids: build(line.id) }));
    return build(row.id);
}

const lineStatus = (line: TaskTreeLine) => statusOf(line);

/** The word a line says: "Archived" for a task archived by itself, else its status; a plain success keeps it for screen readers only. */
function LineStatus({ line }: { line: TaskTreeLine }) {
    if (line.archivedAt !== null) return <TaskStatus label={ARCHIVED_LABEL} tone="stopped" dot={false} />;
    const status = lineStatus(line);
    return (
        <TaskStatus
            label={taskStatusLabel(status)}
            tone={taskTone(status)}
            quiet={isPlainSuccess(status)}
            dot={false}
        />
    );
}

function Line({ line }: { line: TaskTreeLine }) {
    const status = lineStatus(line);
    // An archived task says "Archived" and wears nothing of its last run, as the top row does.
    const tone = line.archivedAt !== null ? 'stopped' : taskTone(status);
    const hot = tone === 'answer' || tone === 'failed';
    return (
        <div className="inbox-line row-link">
            <span className="inbox-mark" aria-hidden="true">
                <RowMark tone={tone} dot={line.archivedAt !== null ? '' : taskDotClass(status)} />
            </span>
            <span className="inbox-title">
                <Link
                    className={hot ? 'row-link-target is-hot' : 'row-link-target'}
                    to={`/tasks/${line.id}`}
                    title={line.title}
                >
                    {line.title}
                </Link>
            </span>
            <span className="inbox-state">
                <LineStatus line={line} />
            </span>
            <span className="inbox-repo">
                <span className="inbox-repo-name">
                    <span className="inbox-cell-text">{line.repo ?? '—'}</span>
                </span>
            </span>
            <span className="inbox-when">
                <RelativeTime at={line.activityAt} />
            </span>
        </div>
    );
}

/** The nested lists below the first one: indented by CSS, and not past the fourth level. */
function Nested({ nodes, level }: { nodes: LineNode[]; level: number }) {
    return (
        <ul className={level >= INDENT_LEVELS ? 'inbox-nested is-flat' : 'inbox-nested'}>
            {nodes.map(({ line, kids }) => (
                <li key={line.id}>
                    <Line line={line} />
                    {kids.length > 0 ? <Nested nodes={kids} level={level + 1} /> : null}
                </li>
            ))}
        </ul>
    );
}

/** The number after the title: how many tasks are below, and the fold. A folded tree still says it asks. */
function Fold({
    row,
    name,
    open,
    controls,
    onToggle,
    buttonRef,
}: {
    row: TaskTreeRow;
    name: string;
    open: boolean;
    controls: string;
    onToggle: () => void;
    buttonRef: RefObject<HTMLButtonElement | null>;
}) {
    const { total, asking } = row.below;
    const label = `${total} ${total === 1 ? 'task' : 'tasks'} below ${name}${asking > 0 ? `, ${asking} ${asking === 1 ? 'needs' : 'need'} an answer` : ''}`;
    return (
        <button
            ref={buttonRef}
            type="button"
            className={open ? 'inbox-fold is-open' : 'inbox-fold'}
            aria-expanded={open}
            aria-controls={open ? controls : undefined}
            aria-label={label}
            onClick={onToggle}
        >
            <Icon name="chevron-right" size={14} />
            <span aria-hidden="true">{total}</span>
        </button>
    );
}

/** Whether a tree opens by itself: not in Past and Archived, unless a search or filter matched below. */
function startsOpen(row: TaskTreeRow, state: InboxFilters['state']): boolean {
    return !FOLDED_TABS.includes(state) || row.below.lines.some((line) => !line.finished);
}

/** How much of the shown kind the server did not send: the last line then links to the task. */
function missingLines(
    row: TaskTreeRow,
    showFinished: boolean,
    nodes: LineNode[]
): { shown: number; total: number } | null {
    const count = (list: LineNode[]): number => list.reduce((sum, node) => sum + 1 + count(node.kids), 0);
    const shown = count(nodes);
    const total = showFinished ? row.below.total : row.below.total - row.below.finished;
    return shown < total ? { shown, total } : null;
}

/** What a tree's controls and lines need: its own state and what is on the screen of it. */
interface TreeShape {
    open: boolean;
    showFinished: boolean;
    /** The finished tasks stand there directly, without the button. */
    direct: boolean;
    nodes: LineNode[];
    missing: { shown: number; total: number } | null;
    listId: string;
}

function treeShape(row: TaskTreeRow, memory: TreeMemory, state: InboxFilters['state']): TreeShape {
    const open = memory.open[row.id] ?? startsOpen(row, state);
    const direct = FOLDED_TABS.includes(state) && !row.below.lines.some((line) => !line.finished);
    const showFinished = direct || memory.finished[row.id] === true;
    const nodes = lineNodes(row, showFinished);
    return {
        open,
        showFinished,
        direct,
        nodes,
        missing: missingLines(row, showFinished, nodes),
        listId: `inbox-below-${row.id}`,
    };
}

/** The last item of the list: "Show N finished" and, when lines were not sent, the way to the task. */
function More({
    row,
    shape,
    onToggle,
    onFocusChange,
}: {
    row: TaskTreeRow;
    shape: TreeShape;
    onToggle: () => void;
    onFocusChange: (focused: boolean) => void;
}) {
    const count = row.below.finished;
    const button =
        shape.direct || count === 0 ? null : (
            <button
                type="button"
                className="inbox-more"
                onClick={onToggle}
                onFocus={() => onFocusChange(true)}
                onBlur={() => onFocusChange(false)}
            >
                {shape.showFinished ? `Hide ${count} finished` : `Show ${count} finished`}
            </button>
        );
    if (button === null && shape.missing === null) return null;
    return (
        <li>
            {button}
            {shape.missing === null ? null : (
                <Link className="inbox-more" to={`/tasks/${row.id}`}>
                    Showing {shape.missing.shown} of {shape.missing.total}. Open the task to see the tasks below it.
                </Link>
            )}
        </li>
    );
}

/** One top task: the row as it always was, and, when tasks are below it, the number that folds them and their lines. */
export function InboxTreeItem({
    row,
    memory,
    state,
}: {
    row: TaskTreeRow;
    memory: TreeMemory;
    state: InboxFilters['state'];
}) {
    const status = statusOf(row);
    // A top task archived by itself under a tree that is not wholly archived says so.
    const archivedAlone = row.archivedAt != null && row.state !== 'archived';
    const tone = archivedAlone ? 'stopped' : taskTone(status);
    const label = archivedAlone ? ARCHIVED_LABEL : taskStatusLabel(status);
    const summary = rowSummary(row);
    const name = taskTitleText(row);
    const live = row.status === 'running' && summary !== null;
    const shape = treeShape(row, memory, state);
    const total = row.below.total;
    const foldRef = useRef<HTMLButtonElement>(null);
    const moreFocused = useRef(false);
    const finished = row.below.finished;
    // The last finished task went while its button had focus: the number takes it, focus is never dropped.
    useEffect(() => {
        if (finished === 0 && moreFocused.current) {
            moreFocused.current = false;
            foldRef.current?.focus();
        }
    }, [finished]);
    return (
        <li>
            <div className="inbox-row row-link">
                <span className="inbox-mark" aria-hidden="true">
                    <RowMark tone={tone} dot={taskDotClass(status)} />
                </span>
                <span className="inbox-title">
                    {/* One structure with or without tasks below: the title link keeps its place, and its focus, when
                        a poll adds the first task or takes the last one away. Only the number comes and goes. */}
                    <span className="inbox-head">
                        <Link className="row-link-target" to={`/tasks/${row.id}`} title={name}>
                            {name}
                        </Link>
                        {total > 0 ? (
                            <Fold
                                row={row}
                                name={name}
                                open={shape.open}
                                controls={shape.listId}
                                onToggle={() => memory.setOpen(row.id, !shape.open)}
                                buttonRef={foldRef}
                            />
                        ) : null}
                    </span>
                    {summary !== null ? (
                        <span className={live ? 'inbox-summary is-live' : 'inbox-summary'} title={summary}>
                            {summary}
                        </span>
                    ) : null}
                </span>
                <span className="inbox-state">
                    <TaskStatus
                        label={label}
                        tone={tone}
                        quiet={!archivedAlone && isPlainSuccess(status)}
                        dot={false}
                    />
                </span>
                <span className="inbox-repo">
                    <span className="inbox-repo-name">
                        <span className="inbox-cell-text">{row.repo ?? '—'}</span>
                    </span>
                </span>
                <Author author={row.author} />
                {/* The newest time of the whole tree: the time the row is sorted and grouped by. */}
                <span className="inbox-when">
                    <RelativeTime at={row.treeActivityAt} />
                </span>
            </div>
            {total > 0 && shape.open ? (
                <ul id={shape.listId} className="inbox-below" aria-label={`Tasks below ${name}`}>
                    {shape.nodes.map(({ line, kids }) => (
                        <li key={line.id}>
                            <Line line={line} />
                            {kids.length > 0 ? <Nested nodes={kids} level={1} /> : null}
                        </li>
                    ))}
                    <More
                        row={row}
                        shape={shape}
                        onToggle={() => memory.setFinished(row.id, !shape.showFinished)}
                        onFocusChange={(focused) => {
                            moreFocused.current = focused;
                        }}
                    />
                </ul>
            ) : null}
        </li>
    );
}
