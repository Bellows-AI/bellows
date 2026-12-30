import type { ArchivePreviewState } from '../api/useArchivePreview.js';
import { ConfirmDialog } from './ConfirmDialog.js';

/**
 * The archive confirmation's copy, exported pure so the offline suite holds it: the title names
 * the task — the display title the page's h1 carries — and the body states what the board's archive
 * contract does. Nothing is deleted: the thread, runs, logs and pull request links stay readable under
 * Archived, and Unarchive undoes it, with the tasks that were archived with it, and starts no run again. A task still
 * running is stopped first, and the copy says so.
 */
export function archiveDialogTitle(name: string): string {
    return `Archive \u201C${name}\u201D?`;
}

export function archiveDialogBody(running: boolean): string {
    return (
        (running ? 'The running task is stopped first. ' : '') +
        'It leaves the task list, and its runs, logs and pull request links stay readable under Archived. ' +
        'Unarchive brings it back, with the tasks archived with it; no run starts again.'
    );
}

const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

/**
 * What the archive takes along, said before it is made. While the count loads, or when it could not be read, the
 * sentence says that the tasks below go too and that their number is not known: the archive is available either way.
 */
export function archivePreviewSentence(preview: ArchivePreviewState): string {
    if (preview === 'loading' || preview === 'unknown') {
        return 'The tasks it started are archived too, and their number is not known.';
    }
    const { below, running } = preview;
    if (below === 0) return 'No task it started is archived with it.';
    const head = `${below} ${plural(below, 'task it started is', 'tasks it started are')} archived too`;
    if (running === 0) return `${head}.`;
    return `${head}, ${running} of them ${plural(running, 'is', 'are')} running and will be stopped.`;
}

/**
 * The accessible face of Archive task: a presentational Headless UI `Dialog`. Focus trapping, Escape, the
 * backdrop and focus restoration to the menu trigger are the library's; `initialFocus` lands on Cancel.
 *
 * Mid-request the dialog is the whole world: `onClose` refuses (Escape and the backdrop included),
 * both buttons disable, and the confirm button reads Archiving… — a request in flight must not be
 * dismissable into a state nobody can see. A refusal keeps the dialog open and is announced once,
 * as an alert; the page navigates to the inbox only on success, so a failed archive leaves the
 * reader exactly where the decision was made.
 */
export function TaskArchiveDialog({
    open,
    name,
    running,
    preview,
    archiving,
    error,
    onClose,
    onConfirm,
}: {
    /** Controlled by the page — the menu item in the header opens this, never mutates. */
    open: boolean;
    /** The task's display title (`taskTitleText`) — the same name the page's h1 carries. */
    name: string;
    /** Whether a run is live: the archive stops it first. */
    running: boolean;
    /** The tasks below that go with it, as the board counted them. */
    preview: ArchivePreviewState;
    /** The page's in-flight guard: the mutation is one request, and it cannot be dismissed. */
    archiving: boolean;
    /** The board's refusal, announced once as an alert inside the open dialog. */
    error: string | null;
    onClose: () => void;
    onConfirm: () => void;
}) {
    return (
        <ConfirmDialog
            open={open}
            busy={archiving}
            title={archiveDialogTitle(name)}
            confirmClassName="chat-remove"
            confirmText={archiving ? 'Archiving\u2026' : 'Archive task'}
            onClose={onClose}
            onConfirm={onConfirm}
        >
            <p>{archiveDialogBody(running)}</p>
            <p className="archive-preview">{archivePreviewSentence(preview)}</p>
            {error !== null ? (
                <p className="status error" role="alert">
                    {error}
                </p>
            ) : null}
        </ConfirmDialog>
    );
}
