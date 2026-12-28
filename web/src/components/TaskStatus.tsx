import { type TaskTone, toneDotClass } from '../task-tree.js';

/** The only tones whose label is emphasized, and the only ones `quiet` may never hide. */
const EMPHASIS: Partial<Record<TaskTone, string>> = { failed: 'is-failed', answer: 'is-answer' };

/**
 * A task's status as a dot and plain text — the one grammar the inbox, the task header and the
 * recent-tasks table share. Status never rides on color alone: the label always renders. `quiet`
 * (lists only — the task page always writes the word) moves a plain success's label out of sight for screen readers only; a failure and a question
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
            {dot ? <span className={`sidenav-dot ${toneDotClass(tone)}`.trim()} aria-hidden="true" /> : null}
            <span className={classes === '' ? undefined : classes}>{label}</span>
        </span>
    );
}
