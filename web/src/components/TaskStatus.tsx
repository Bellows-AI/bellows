import type { TaskTone } from '../task-tree.js';

/** Each tone's dot token, the one map: the failure lamp, the accent for your turn, the run lamp, muted ink for the rest. */
const DOT_COLOR: Record<TaskTone, string> = {
    failed: 'var(--lamp-stop)',
    answer: 'var(--accent)',
    review: 'var(--accent)',
    running: 'var(--lamp-run)',
    stopping: 'var(--ink-muted)',
    queued: 'var(--ink-muted)',
    waiting: 'var(--ink-muted)',
    stopped: 'var(--ink-muted)',
    done: 'var(--ink-muted)',
    none: 'var(--ink-muted)',
};

/** The only tones whose label is emphasized, and the only ones `quiet` may never hide. */
const EMPHASIS: Partial<Record<TaskTone, string>> = { failed: 'is-failed', answer: 'is-answer' };

/**
 * A task's status as a dot and plain text — the one grammar the inbox, the task header and the
 * recent-tasks table share. Status never rides on color alone: the label always renders. `quiet`
 * moves a plain success's label out of sight for screen readers only; a failure and a question
 * ignore it. `dot={false}` is for a row that already leads with its own mark.
 */
export function TaskStatus({
    label,
    tone,
    quiet = false,
    dot = true,
}: {
    label: string;
    tone: TaskTone;
    quiet?: boolean;
    dot?: boolean;
}) {
    const emphasis = EMPHASIS[tone];
    const hidden = quiet && emphasis === undefined;
    const classes = [emphasis, hidden ? 'visually-hidden' : undefined].filter(Boolean).join(' ');
    return (
        <span className="task-status">
            {dot ? (
                <span className="task-status-dot" style={{ background: DOT_COLOR[tone] }} aria-hidden="true" />
            ) : null}
            <span className={classes === '' ? undefined : classes}>{label}</span>
        </span>
    );
}
