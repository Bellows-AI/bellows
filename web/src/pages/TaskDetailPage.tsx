import { ADMIN_ROLE, ORG_SCOPE } from '@factory-ai/core/contract';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import type { NavigateFunction } from 'react-router-dom';
import { useThread } from '../api/useJobs.js';
import { useTreeOfThread } from '../api/useTaskTree.js';
import type { Job } from '../api/useJobs.js';
import type { WorkspacePayload } from '../api/useWorkspace.js';
import { type ChipConnection, chipConnectionOf } from '../workspace/model-catalog.js';
import { useThreadActivity } from '../api/useJobActivity.js';
import type { SubmittedFiles } from '../api/taskWrites.js';
import type { UseTasks } from '../api/useTasks.js';
import { useComposerDraftStore } from '../composer-draft.js';
import { TaskBudgetNote } from '../components/TaskBudgetNote.js';
import { TaskDeletionNote } from '../components/TaskDeletionNote.js';
import { useArchivePreview } from '../api/useArchivePreview.js';
import { TaskArchiveDialog } from '../components/TaskArchiveDialog.js';
import { TaskRenameDialog } from '../components/TaskRenameDialog.js';
import { TaskControls, TaskHeader } from '../panels/TaskHeader.js';
import { listedTitle, taskTitleText } from '../task-title.js';
import { TaskDetail } from '../panels/TaskDetail.js';
import { QuestionsBelow } from '../panels/QuestionsBelow.js';
import { TasksBelow, TaskWaits } from '../panels/TasksBelow.js';
import type { OnAnswer } from '../panels/TaskRun.js';
import { useTasksPage } from './TasksLayout.js';
import { StateNote } from '../components/StateNote.js';

/**
 * The conversation-level actions: sending a follow-up, marking done, stopping — each guarded by
 * its own in-flight mark and by the generation counter, so a retired request from a previous
 * task id can never land on the one now on screen. Split out of `TaskDetailPage` so its own
 * line count stays under the limit.
 */
function useTaskConversationActions(
    id: string | null,
    tasks: UseTasks,
    detail: { jobs: Job[] | null; refresh: () => void },
    latest: Job | null
) {
    const [sending, setSending] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const [followUpError, setFollowUpError] = useState<string | null>(null);
    const [stoppingId, setStoppingId] = useState<string | null>(null);
    const [doneId, setDoneId] = useState<string | null>(null);
    // See the module-level note on the removal hook's generation ref — the same discipline,
    // scoped to this hook's own state.
    const generation = useRef(0);
    useEffect(() => {
        generation.current += 1;
        setActionError(null);
        setFollowUpError(null);
        setSending(false);
        setStoppingId(null);
        setDoneId(null);
        return () => {
            generation.current += 1;
        };
    }, [id]);

    const followUp = async (command: string, files?: SubmittedFiles, model?: string): Promise<string | null> => {
        if (latest === null) return 'No task to follow up on';
        const atStart = generation.current;
        setFollowUpError(null);
        setSending(true);
        try {
            // The adjustment continues the NEWEST run — it is the one that is finished and
            // carries the session the child inherits. No executor on the body: the board binds
            // the follow-up to the executor that ran the task; only its model may change.
            const result = await tasks.actions.followUp(latest.id, command, files, model);
            if (generation.current !== atStart) return result.error;
            if (result.error !== null) {
                // Said inside the composer, beside the draft it refused — a 403 FORBIDDEN too.
                setFollowUpError(result.error);
                return result.error;
            }
            // Same task, one message longer: the thread poll stopped when every run in it was
            // terminal, so it re-arms here to bring the queued adjustment in.
            detail.refresh();
            return null;
        } finally {
            // Only the current question releases the composer: a retired follow-up's settle
            // must not release task B's own in-flight send mid-request.
            if (generation.current === atStart) setSending(false);
        }
    };

    const doneTask = async (taskId: string) => {
        if (doneId !== null) return;
        const atStart = generation.current;
        setDoneId(taskId);
        try {
            setActionError(null);
            const message = await tasks.actions.markDone(taskId);
            if (generation.current !== atStart) return;
            if (message !== null) {
                setActionError(message);
                return;
            }
            // The thread poll stopped the moment every run went terminal — nothing in a finished
            // chain changes by itself — so the user's own verdict arrives only through a re-armed
            // poll. Without this the page would keep offering Done and the follow-up composer the
            // click just closed off.
            detail.refresh();
        } finally {
            if (generation.current === atStart) setDoneId(null);
        }
    };

    // The board settles the run at the worker's next heartbeat, so the button says "Stop" while
    // the request is in flight and "Stopping…" once the flag has landed but the run has not gone
    // yet — the polls repaint the header the moment the driver has parked it, and the row comes
    // back `stopped`: the turn ended, the composer below is open again.
    const stopTask = async (taskId: string) => {
        if (stoppingId !== null) return;
        const atStart = generation.current;
        setStoppingId(taskId);
        try {
            setActionError(null);
            const message = await tasks.actions.stop(taskId);
            if (generation.current !== atStart) return;
            if (message !== null) setActionError(message);
            // Success needs no navigation: re-arm the thread poll so the stamped run repaints
            // the header at once — otherwise the cleared guard would flash the clickable button
            // back on for up to one 2s tick before the poll carried the stamp in.
            else detail.refresh();
        } finally {
            if (generation.current === atStart) setStoppingId(null);
        }
    };

    return { sending, actionError, followUpError, stoppingId, doneId, followUp, doneTask, stopTask };
}

/** The first of the messages that is set: one banner, whichever action failed. */
const firstMessage = (...messages: (string | null)[]): string | null => messages.find((m) => m !== null) ?? null;

/**
 * The archive confirmation's own state: the header's menu item only opens the dialog, the
 * dialog's Archive task is the one thing that mutates (it stops a running task first), and a refusal
 * stays inside it. Success is the one navigation — the task left the active list, and the inbox is
 * where the task list lives. Unarchive undoes it from the archived task's own page, with no
 * confirmation: it stops nothing, and its failure is the page's action error. Split out of
 * `TaskDetailPage` for the same reason as `useTaskConversationActions`.
 *
 * One page instance serves every `/tasks/:id`, so a refusal earned on task A would sit above
 * task B after a sidenav jump — the generation counter is what keeps a RETIRED request from
 * haunting the new task: every action captures it at start, and after each await its tail
 * (error, refresh, navigation, mark clearing) acts only while its own generation is still
 * current. Monotonic, so navigating back to A still counts as a new question, and the effect's
 * cleanup invalidates in-flight actions again on unmount.
 */
function useTaskArchive({
    id,
    tasks,
    latest,
    navigate,
    refresh,
}: {
    id: string | null;
    tasks: UseTasks;
    latest: Job | null;
    navigate: NavigateFunction;
    refresh: () => void;
}) {
    const [archivingId, setArchivingId] = useState<string | null>(null);
    const [archiveOpen, setArchiveOpen] = useState(false);
    const [archiveError, setArchiveError] = useState<string | null>(null);
    const [unarchiveError, setUnarchiveError] = useState<string | null>(null);
    const archivePreview = useArchivePreview(latest?.id ?? null, archiveOpen);
    const generation = useRef(0);
    useEffect(() => {
        generation.current += 1;
        setArchivingId(null);
        setArchiveOpen(false);
        setArchiveError(null);
        setUnarchiveError(null);
        return () => {
            generation.current += 1;
        };
    }, [id]);

    const openArchive = () => {
        setArchiveError(null);
        setArchiveOpen(true);
    };
    const closeArchive = () => setArchiveOpen(false);

    const archiveTask = async () => {
        if (latest === null || archivingId !== null) return;
        const taskId = latest.id;
        const atStart = generation.current;
        setArchivingId(taskId);
        try {
            setArchiveError(null);
            const message = await tasks.actions.archive(taskId);
            // A retired archive must not yank the reader off the task they navigated to.
            if (generation.current !== atStart) return;
            if (message !== null) {
                setArchiveError(message);
                // The answer may have been lost after the board archived: the page reads the task again.
                refresh();
                return;
            }
            // Discarded on purpose: the route change is the last thing this does, and the
            // `finally` below must not wait on the transition to clear the pending flag.
            void navigate('/tasks');
        } finally {
            if (generation.current === atStart) setArchivingId(null);
        }
    };

    const unarchiveTask = async () => {
        if (latest === null) return;
        const atStart = generation.current;
        setUnarchiveError(null);
        const message = await tasks.actions.unarchive(latest.id);
        if (generation.current !== atStart) return;
        if (message !== null) setUnarchiveError(message);
        else refresh();
    };

    return {
        archivingId,
        archiveOpen,
        archivePreview,
        archiveError,
        unarchiveError,
        openArchive,
        closeArchive,
        archiveTask,
        unarchiveTask,
    };
}

/**
 * The rename dialog's own state. Saving sends the revision the page rendered; a stale answer keeps
 * the dialog open on the board's current title and retries on ITS revision. A saved rename re-arms the thread
 * poll — a terminal task's poll has stopped, so without that refetch its header would keep the old name.
 * Reset per task by the same generation rule as `useTaskRemoval`.
 */
function useTaskRename(id: string | null, tasks: UseTasks, root: Job | null, refreshThread: () => void) {
    const [open, setOpen] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [staleRevision, setStaleRevision] = useState<number | null>(null);
    const generation = useRef(0);
    useEffect(() => {
        generation.current += 1;
        setOpen(false);
        setSaving(false);
        setError(null);
        setStaleRevision(null);
        return () => {
            generation.current += 1;
        };
    }, [id]);

    const openRename = () => {
        setError(null);
        setStaleRevision(null);
        setOpen(true);
    };
    const save = async (title: string) => {
        if (root === null || saving) return;
        const atStart = generation.current;
        setSaving(true);
        try {
            const outcome = await tasks.actions.rename(root.id, title, staleRevision ?? root.titleRevision);
            if (generation.current !== atStart) return;
            if (outcome.state === 'saved') {
                setOpen(false);
                refreshThread();
            } else if (outcome.state === 'stale') {
                setStaleRevision(outcome.revision);
                setError(
                    `The title was changed to \u201C${outcome.title}\u201D while you edited. Save again to replace it.`
                );
                refreshThread();
            } else {
                setError(outcome.error);
            }
        } finally {
            if (generation.current === atStart) setSaving(false);
        }
    };

    return {
        renameOpen: open,
        renaming: saving,
        renameError: error,
        openRename,
        closeRename: () => setOpen(false),
        save,
    };
}

/**
 * `/tasks/:id`, one task — the WHOLE follow-up chain, from the root command to the newest
 * adjustment, as one conversation. Any member's id resolves to the same view, and a follow-up
 * does NOT navigate away: the board records it as a new row (an audit record of what ran), the
 * thread refetches, and the adjustment appears as the newest message of the task it continues.
 *
 * The page header (status, wall clock, activity, the task's actions) and the conversation panel
 * both read the same polled chain. The composer and the Done verdict act on the NEWEST run — the
 * only one that is finished and not yet closed — so the page reads it off the polled chain
 * rather than off the URL.
 */
/** The thread's executor row off the workspace poll (suspended rows too); null while unknown. */
function threadExecutorOf(latest: Job | null, workspace: WorkspacePayload | null) {
    if (latest === null) return null;
    const rows = latest.executorScope === ORG_SCOPE ? workspace?.orgExecutors : workspace?.executors;
    return rows?.find((row) => row.name === latest.executor) ?? null;
}

/** The agent a thread runs, which a follow-up never changes: its executor's type; null while unknown. */
const threadAgentOf = (latest: Job | null, workspace: WorkspacePayload | null): string | null =>
    threadExecutorOf(latest, workspace)?.type ?? null;

/** The connection the thread's executor selects, read off the workspace poll when the caller may see it. */
function threadConnectionOf(latest: Job | null, workspace: WorkspacePayload | null): ChipConnection | null {
    const row = threadExecutorOf(latest, workspace);
    return row === null ? null : chipConnectionOf(row);
}

export function TaskDetailPage() {
    const { tasks, session, sessionLoading, workspace } = useTasksPage();
    const navigate = useNavigate();
    const params = useParams();
    const id = params.id ?? null;
    const detail = useThread(id);
    const draftStore = useComposerDraftStore();

    // A different id is a different conversation — the NEWEST run is the one the composer and
    // the Done verdict act on, the only one that is finished and not yet closed.
    const latest =
        detail.jobs !== null && detail.jobs.length > 0 ? (detail.jobs[detail.jobs.length - 1] ?? null) : null;

    // The thread's per-run activity (issues 339, 530): fetched for every run by its own id —
    // any member's id resolves to this page — once live and once final, keyed off the thread
    // poll's own changes.
    const activity = useThreadActivity(detail.jobs);

    const { sending, actionError, followUpError, stoppingId, doneId, followUp, doneTask, stopTask } =
        useTaskConversationActions(id, tasks, detail, latest);
    // Who is looking: the task owner or an org admin may follow it up (the board checks the same).
    const viewer = { loading: sessionLoading, id: session?.user.id ?? null, admin: session?.role === ADMIN_ROLE };
    const {
        archivingId,
        archiveOpen,
        archivePreview,
        archiveError,
        unarchiveError,
        openArchive,
        closeArchive,
        archiveTask,
        unarchiveTask,
    } = useTaskArchive({ id, tasks, latest, navigate, refresh: detail.refresh });
    const rename = useTaskRename(id, tasks, detail.jobs?.[0] ?? null, detail.refresh);
    const { tree, answerBelow, belowKey, belowExpected } = useTreeOfThread({
        id,
        jobs: detail.jobs,
        refreshThread: detail.refresh,
        answerQuestion: tasks.actions.answerQuestion,
    });
    // A settled answer — ours, or the 409 that says what the board already holds — re-arms the
    // thread poll, so the stored answer, its author and its time replace the local overlay.
    const answerQuestion: OnAnswer = async (jobId, questionId, answers) => {
        const outcome = await tasks.actions.answerQuestion(jobId, questionId, answers);
        if (outcome.state !== 'failed') detail.refresh();
        return outcome;
    };

    return (
        <>
            {tasks.error ? <StateNote state="error">{tasks.error}</StateNote> : null}
            <TaskDetail
                key={id ?? 'none'}
                header={
                    <>
                        <TaskHeader jobs={detail.jobs} above={tree.data?.above} knownTitle={listedTitle(tasks, id)} />
                        <TaskBudgetNote jobs={detail.jobs} />
                        <TaskDeletionNote jobs={detail.jobs} />
                    </>
                }
                controls={
                    detail.jobs !== null && detail.jobs.length > 0 ? (
                        <TaskControls
                            jobs={detail.jobs}
                            viewer={viewer}
                            stoppingId={stoppingId}
                            doneId={doneId}
                            onStop={stopTask}
                            onDone={doneTask}
                            onArchiveRequest={openArchive}
                            onUnarchive={() => void unarchiveTask()}
                            onRenameRequest={rename.openRename}
                            waits={<TaskWaits tree={tree.data} />}
                        />
                    ) : null
                }
                below={
                    <TasksBelow tree={tree.data} error={tree.error} onRetry={tree.refresh} expected={belowExpected} />
                }
                questionsBelow={<QuestionsBelow tree={tree.data} onAnswer={answerBelow} />}
                belowKey={belowKey}
                jobs={detail.jobs}
                viewer={viewer}
                error={detail.error}
                onRetry={detail.refresh}
                actionError={firstMessage(actionError, unarchiveError)}
                followUpError={followUpError}
                sending={sending}
                onFollowUp={followUp}
                draftStore={draftStore}
                onAnswer={answerQuestion}
                onConnectionChange={detail.refresh}
                activity={activity}
                agent={threadAgentOf(latest, workspace.data)}
                connection={threadConnectionOf(latest, workspace.data)}
            />
            {detail.jobs !== null && detail.jobs.length > 0 ? (
                <TaskArchiveDialog
                    open={archiveOpen}
                    name={taskTitleText(detail.jobs[0]!)}
                    running={detail.jobs.some((job) => job.status === 'running')}
                    preview={archivePreview}
                    archiving={archivingId !== null}
                    error={archiveError}
                    onClose={closeArchive}
                    onConfirm={() => void archiveTask()}
                />
            ) : null}
            {detail.jobs !== null && detail.jobs.length > 0 ? (
                <TaskRenameDialog
                    open={rename.renameOpen}
                    initial={taskTitleText(detail.jobs[0]!)}
                    saving={rename.renaming}
                    error={rename.renameError}
                    onClose={rename.closeRename}
                    onSave={(title) => void rename.save(title)}
                />
            ) : null}
        </>
    );
}
