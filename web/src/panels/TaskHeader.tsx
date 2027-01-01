import type { JobSubagent } from '@factory-ai/core/contract';
import { Menu, MenuButton, MenuItem, MenuItems } from '@headlessui/react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useDownwardAnchor } from '../anchor.js';
import { AGENT_SOURCE_LABELS, agentSourceUrlOf } from '../api/agent-ops.js';
import { isTerminal, type Job, type JobAgent, waitsForTasks } from '../api/useJobs.js';
import { PRODUCT_NAME } from '../brand.js';
import { Icon } from '../components/Icon.js';
import { PageHeader } from '../components/PageHeader.js';
import { RelativeTime } from '../components/RelativeTime.js';
import { TaskStatus } from '../components/TaskStatus.js';
import { runDuration, wallClock } from '../format.js';
import { taskTitleText } from '../task-title.js';
import {
    type FollowUpEligibility,
    type FollowUpViewer,
    failedGateNames,
    followUpEligibility,
    gateCounts,
    isWaitingForReview,
    threadOwnerOf,
} from '../task-outcome.js';
import { type TaskTone, taskStatusLabel, taskSummary, taskTone, threadNeedsAnswer } from '../task-tree.js';

/** The composer's field — Ask for another pass lands the caret there instead of sending anything. */
export const FOLLOW_UP_INPUT_ID = 'follow-up-command';

/** Ask for another pass, wherever it is offered: the caret lands in the composer, nothing is sent. */
export const focusFollowUp = (): void => document.getElementById(FOLLOW_UP_INPUT_ID)?.focus();

/**
 * A failure the member can answer with another pass — the run's own, or a failed gate — on a task
 * nobody has closed and no wait holds (an open wait is the workflow's, or the tasks', to settle).
 */
export function needsAnotherPass(latest: Job): boolean {
    if (!isTerminal(latest.status) || latest.doneAt !== null || isWaitingForReview(latest) || waitsForTasks(latest)) {
        return false;
    }
    return latest.status === 'failed' || latest.status === 'dead' || gateCounts(latest.gates).failed > 0;
}

/** Why the viewer gets no composer on another member's task — one sentence, said the same everywhere. */
export const notAuthorMessage = (latest: Job): string =>
    `Only ${threadOwnerOf(latest)?.login ?? 'the task author'} can continue this session. You can still mark it done.`;

/**
 * A task's state as the one status the header and the outcome rail share — the same
 * `taskTone` precedence the inbox row and the sidebar dot read, so the four never disagree.
 * `live` makes it the page's one polite live region — the header's; a poll that lands the same
 * text announces nothing, and a second live copy would announce every change twice.
 */
export function ThreadStatus({ jobs, live = false }: { jobs: Job[]; live?: boolean }) {
    const latest = jobs[jobs.length - 1]!;
    const job = { ...latest, needsAnswer: threadNeedsAnswer(jobs), waitsForTasks: waitsForTasks(latest) };
    // Always the word: the page has no list around it to explain a bare dot, and "· 30m" would follow nothing.
    const { label, tone } = withFailedChecks(
        { label: taskStatusLabel(job), tone: taskTone(job) },
        failedGateNames(job.gates)
    );
    return (
        <span aria-live={live ? 'polite' : undefined}>
            <TaskStatus label={label} tone={tone} />
        </span>
    );
}

/**
 * Failed checks folded into the one status, never a second mark beside it. A run that finished
 * without failing is a failure of its checks ("Failed: lint"); a failed run says which check;
 * any other state — still running, queued, waiting — keeps its own word and notes the checks after
 * it, so a task that never finished never wears the failed wording.
 */
function withFailedChecks(
    status: { label: string; tone: TaskTone },
    names: string[]
): { label: string; tone: TaskTone } {
    if (names.length === 0) return status;
    const list = names.join(', ');
    if (status.tone === 'review') return { label: `Failed: ${list}`, tone: 'failed' };
    if (status.label === 'Failed') return { ...status, label: `Failed: ${list}` };
    return { ...status, label: `${status.label} · ${list} failed` };
}

/**
 * The clock beside the status. A task whose runs ended and that waits for tasks shows how long it has waited, from the
 * end of its last run; when the board does not know that, nothing is shown (no separator, no dash). Any other task, a
 * running one with a registered wait included, shows its wall clock, a dash where nothing was banked.
 */
export function taskClock(latest: Job, now: Date = new Date()): { text: string; title: string } | null {
    if (isTerminal(latest.status) && waitsForTasks(latest) && latest.doneAt === null) {
        const waited = runDuration(latest.finishedAt, null, now);
        return waited === '—' ? null : { text: waited, title: 'Waiting since its last run ended' };
    }
    return {
        text: wallClock(latest.taskWallClockMs, latest.status === 'running' ? latest : null, now),
        title: 'Wall clock',
    };
}

/** The one primary action the matrix (plan §3.2) gives the newest run. */
export type PrimaryAction = 'stop' | 'stopping' | 'ask' | 'mark-done' | 'none';

/**
 * The action matrix as data: a live run is stopped (or is stopping, once this click or the
 * board's own stamp says so); a task that ended but waits for tasks is stopped too (Stop task: it ends the wait and the board's cascade stops the tasks below it), unless
 * it is closed; a closed task has no primary; a failure — the run's own, or a
 * failed gate — asks for another pass when the viewer may send one and no review wait holds the
 * task; every other terminal task is marked done.
 */
export function primaryAction(latest: Job, stoppingId: string | null, eligibility: FollowUpEligibility): PrimaryAction {
    if (!isTerminal(latest.status)) {
        return stoppingId === latest.id || latest.cancelRequestedAt !== null ? 'stopping' : 'stop';
    }
    if (latest.doneAt !== null) return 'none';
    if (waitsForTasks(latest)) return stoppingId === latest.id ? 'stopping' : 'stop';
    return needsAnotherPass(latest) && eligibility === 'eligible' ? 'ask' : 'mark-done';
}

/** The closure's attribution, never a disabled control: who closed it, and when. */
function ClosedBy({ latest }: { latest: Job }) {
    return (
        <p className="muted task-closed">
            {latest.doneBy !== null ? `Closed by ${latest.doneBy.login}` : 'Closed'} ·{' '}
            <RelativeTime at={latest.doneAt} />
        </p>
    );
}

/** The one primary control the matrix picked — or, on a closed task, the closure in words. */
function PrimaryControl({
    latest,
    primary,
    marking,
    onStop,
    onDone,
}: {
    latest: Job;
    primary: PrimaryAction;
    marking: boolean;
    onStop: (id: string) => Promise<void>;
    onDone: (id: string) => Promise<void>;
}) {
    switch (primary) {
        case 'stop':
            return (
                <button type="button" className="chat-resume chat-stop" onClick={() => void onStop(latest.id)}>
                    {isTerminal(latest.status) ? 'Stop task' : 'Stop run'}
                </button>
            );
        case 'stopping':
            // This click in flight and the board's landed stamp read the same: busy, not clickable.
            return (
                <button type="button" className="chat-resume chat-stop" disabled aria-busy="true">
                    Stopping…
                </button>
            );
        case 'ask':
            // No send: the caret lands in the composer, and the member says what the pass is for.
            return (
                <button type="button" className="primary" onClick={focusFollowUp}>
                    Ask for another pass
                </button>
            );
        case 'mark-done':
            return (
                <button type="button" className="primary" disabled={marking} onClick={() => void onDone(latest.id)}>
                    {marking ? 'Marking done…' : 'Mark done'}
                </button>
            );
        case 'none':
            return <ClosedBy latest={latest} />;
    }
}

/**
 * The **More task actions** overflow: Mark done while the primary is Ask for another pass or Stop task, Rename
 * task for its author or an admin, and Archive task (Unarchive task once archived). Archive stops a
 * running task first, so the page asks before it; Unarchive undoes it and asks nothing. Never null: every
 * task can be archived or unarchived.
 */
function MoreMenu({
    markDone,
    marking,
    archived,
    onDone,
    onArchiveRequest,
    onUnarchive,
    onRenameRequest,
}: {
    markDone: boolean;
    marking: boolean;
    archived: boolean;
    onDone: () => void;
    onArchiveRequest: () => void;
    onUnarchive: () => void;
    onRenameRequest: (() => void) | null;
}) {
    // Downward-only (issue 224): Headless UI's `anchor` prop always adds a `flip` middleware
    // with no way to disable it, so it is bypassed in favor of `useDownwardAnchor`.
    const { setReference, setFloating, floatingStyles } = useDownwardAnchor('end');
    return (
        <Menu>
            <MenuButton ref={setReference} className="chat-resume" aria-label="More task actions">
                More
                <Icon name="chevron-down" size={14} />
            </MenuButton>
            {/* Focus lands back on this trigger — the menu restores it on close, and the dialogs
            Rename and Archive open restore it to the element focused before they captured the caret. */}
            <MenuItems ref={setFloating} style={floatingStyles} portal className="popover">
                {markDone ? (
                    <MenuItem>
                        <button type="button" className="popover-option" disabled={marking} onClick={onDone}>
                            {marking ? 'Marking done…' : 'Mark done'}
                        </button>
                    </MenuItem>
                ) : null}
                {onRenameRequest !== null ? (
                    <MenuItem>
                        <button type="button" className="popover-option" onClick={onRenameRequest}>
                            Rename task
                        </button>
                    </MenuItem>
                ) : null}
                <MenuItem>
                    {archived ? (
                        <button type="button" className="popover-option" onClick={onUnarchive}>
                            Unarchive task
                        </button>
                    ) : (
                        <button type="button" className="popover-option chat-remove" onClick={onArchiveRequest}>
                            Archive task
                        </button>
                    )}
                </MenuItem>
            </MenuItems>
        </Menu>
    );
}

/** Where the subagent came from: its file and commit, or the organization's version. */
const subagentOrigin = ({ path, revision }: JobSubagent): string =>
    path === null ? `Organization, ${revision}` : `${path} at ${revision.slice(0, SHORT_ID_LENGTH)}`;

/** `Agent <name> via <source>`: the agent links to its page, the source to where the run came from when that is known. */
function AgentProvenance({ agent }: { agent: JobAgent }) {
    const label = agent.source === null ? null : AGENT_SOURCE_LABELS[agent.source];
    const url = agentSourceUrlOf(agent);
    return (
        <span>
            Agent <Link to={`/settings/agents/${agent.id}`}>{agent.name}</Link>
            {label === null ? null : (
                <>
                    {' via '}
                    {url === null ? (
                        label
                    ) : (
                        <a href={url} target="_blank" rel="noreferrer">
                            {label}
                        </a>
                    )}
                </>
            )}
        </span>
    );
}

const NOTHING_ABOVE: readonly { taskId: string; title: string }[] = [];

/** A task id is a uuid; the head names it by its first block, with the whole id on hover. */
const SHORT_ID_LENGTH = 8;

/**
 * The page-level head of `/tasks/:id`, derived from the loaded thread: the task's name — its stored
 * title, else the root command's first line (`taskTitleText`) — as the page's one `h1`, and
 * `#id · Opened …` beneath it. Who opened it, the repo, the state and the actions are the right
 * column's (`TaskControls`, `TaskActivity`), never repeated here.
 */
export function TaskHeader({
    jobs,
    above = NOTHING_ABOVE,
    knownTitle = null,
}: {
    /** The task's whole chain, oldest first — null until the thread poll lands. */ jobs: Job[] | null;
    /** The tasks above this one, top first, from the tree read; empty while it is loading, failed or this is a top task. */
    above?: readonly { taskId: string; title: string }[] | undefined;
    /** The name the task list already shows for this task, for the time the thread takes to land. */
    knownTitle?: string | null;
}) {
    if (jobs === null || jobs.length === 0) {
        // The detail poll has not landed: the list's name for the task, or nothing to name.
        if (knownTitle === null) return <PageHeader title="Tasks" />;
        return <PageHeader title={knownTitle} titleClassName="task-heading" titleTooltip={knownTitle} />;
    }
    const rootTask = jobs[0]!;
    const displayName = taskTitleText(rootTask);
    return (
        <>
            <PageHeader
                title={displayName}
                titleClassName="task-heading"
                titleTooltip={displayName}
                description={
                    <span className="task-meta-line">
                        <span title={rootTask.id}>#{rootTask.id.slice(0, SHORT_ID_LENGTH)}</span>
                        <span aria-hidden="true">·</span>
                        <span>
                            Opened <RelativeTime at={rootTask.createdAt} />
                        </span>
                        {rootTask.agent ? (
                            <>
                                <span aria-hidden="true">·</span>
                                <AgentProvenance agent={rootTask.agent} />
                            </>
                        ) : null}
                        {rootTask.subagent ? (
                            <>
                                <span aria-hidden="true">·</span>
                                <span title={subagentOrigin(rootTask.subagent)}>Subagent {rootTask.subagent.name}</span>
                            </>
                        ) : null}
                        {rootTask.orchestratorRootJobId && above.length === 0 ? (
                            <>
                                <span aria-hidden="true">·</span>
                                <span>
                                    Started by task{' '}
                                    <Link
                                        to={`/tasks/${rootTask.orchestratorRootJobId}`}
                                        title={rootTask.orchestratorRootJobId}
                                    >
                                        #{rootTask.orchestratorRootJobId.slice(0, SHORT_ID_LENGTH)}
                                    </Link>
                                </span>
                            </>
                        ) : null}
                    </span>
                }
            />
            {above.length > 0 ? <StartedBy above={above} /> : null}
        </>
    );
}

/** The way back up: every task above this one by its title, top first, on a line of its own under the id line. */
function StartedBy({ above }: { above: readonly { taskId: string; title: string }[] }) {
    return (
        <nav className="task-path" aria-label="Started by">
            Started by{' '}
            {above.map((step, index) => (
                <span key={step.taskId}>
                    {index > 0 ? <span aria-hidden="true"> › </span> : null}
                    <Link to={`/tasks/${step.taskId}`} title={step.title}>
                        {step.title}
                    </Link>
                </span>
            ))}
        </nav>
    );
}

/** The line a task held by its executor's provider says; a rejected key or a used-up budget says so and links to the fix. */
function ProviderHoldNote({ hold }: { hold: NonNullable<Job['providerHold']> }) {
    return (
        <p className="muted task-wait" role="status">
            {hold.reason === 'key_rejected' ? (
                <>
                    <b>Provider key rejected.</b> {hold.message}. It starts once the key is replaced under{' '}
                    <Link to="/settings/providers">Providers and executors</Link>.
                </>
            ) : hold.reason === 'budget_exhausted' ? (
                <>
                    <b>Provider out of budget.</b> {hold.message}. It starts once the key is checked again after the
                    provider’s budget resets, or replaced, under{' '}
                    <Link to="/settings/providers">Providers and executors</Link>.
                </>
            ) : (
                `${hold.message}. It starts once the provider is back or its executor moves.`
            )}
        </p>
    );
}

/**
 * The right column's first tile: the task's wall clock, its state pill (the page's one live
 * region), the live summary, a review wait in words, and one small primary action plus the
 * overflow. The pill is `taskStatusLabel` / `taskTone` of the newest run — the one precedence the
 * inbox and sidebar share. The actions follow `primaryAction`; Stop, Mark done and Archive carry no
 * author restriction — only a follow-up does (`followUpEligibility`), because only the board's
 * follow-up route checks the author. Prop-driven: the mutations and dialogs live in the page.
 */
export function TaskControls({
    jobs,
    viewer,
    stoppingId,
    doneId,
    onStop,
    onDone,
    onArchiveRequest,
    onUnarchive,
    onRenameRequest,
    waits = null,
}: {
    /** What the task waits for, in words, from the tree read; null while it is not read or waits for nothing. */
    waits?: ReactNode;
    /** The task's whole chain, oldest first; non-empty. */
    jobs: Job[];
    /** Who is looking — decides whether a failure asks for another pass or offers Mark done. */
    viewer: FollowUpViewer;
    /** The page's in-flight guards: a mutation mid-request relabels its control, once. */
    stoppingId: string | null;
    doneId: string | null;
    onStop: (id: string) => Promise<void>;
    onDone: (id: string) => Promise<void>;
    /** Opens the page's archive confirmation — the menu item never mutates by itself. */
    onArchiveRequest: () => void;
    /** Unarchives at once: it undoes the archive and stops nothing, so it asks nothing. */
    onUnarchive: () => void;
    /** Opens the page's rename dialog; offered only to the task's author or an admin. */
    onRenameRequest: () => void;
}) {
    // The newest member is the run the actions act on; the ROOT carries the author.
    const latestTask = jobs[jobs.length - 1]!;
    const rootTask = jobs[0]!;
    const primary = primaryAction(latestTask, stoppingId, followUpEligibility(latestTask, viewer));
    // The stamp rides every member; the root answers it.
    const archived = rootTask.archivedAt !== null;
    // The task's live summary — the newest run's activity line, while there is one.
    const summary = taskSummary(latestTask.id, jobs);
    const waiting = isWaitingForReview(latestTask);
    const clock = taskClock(latestTask);
    // The board checks the same: the task's author or an org admin renames (the viewer's role comes from the session).
    const canRename = !viewer.loading && (viewer.admin || (viewer.id !== null && rootTask.author?.id === viewer.id));
    const marking = doneId === latestTask.id;
    return (
        <section className="panel task-controls" aria-label="Task controls">
            {/* One line: the status (the page's one live region), then the overall wall clock —
            everything the board has banked for the task, plus the head run's live segment while it
            is going; the 2s poll is the ticker, so it stays outside the live region. A task that has
            never run says so with a dash, not a zero. */}
            <p className="task-controls-state">
                <ThreadStatus jobs={jobs} live />
                {clock === null ? null : (
                    <>
                        <span aria-hidden="true"> · </span>
                        <span className="task-clock" title={clock.title}>
                            {clock.text}
                        </span>
                    </>
                )}
            </p>
            {summary !== null ? <p className="task-summary">{summary}</p> : null}
            {latestTask.providerHold != null ? <ProviderHoldNote hold={latestTask.providerHold} /> : null}
            {waits}
            {waiting ? (
                <p className="muted task-wait">
                    {PRODUCT_NAME} is waiting for review — no executor is occupied while it waits. Waiting since{' '}
                    <RelativeTime at={latestTask.waitingSince} />.
                </p>
            ) : null}
            {archived ? (
                <p className="muted task-wait">
                    Archived <RelativeTime at={rootTask.archivedAt} />
                    {rootTask.archivedBy !== null ? ` by ${rootTask.archivedBy.login}` : ''}. Unarchive it to follow it
                    up or retry it.
                </p>
            ) : null}
            {!waiting && latestTask.waitTerminalReason !== null ? (
                <p className="muted task-wait">Review wait ended: {latestTask.waitTerminalReason}.</p>
            ) : null}
            <div className="task-actions">
                <PrimaryControl
                    latest={latestTask}
                    primary={primary}
                    marking={marking}
                    onStop={onStop}
                    onDone={onDone}
                />
                <MoreMenu
                    markDone={primary === 'ask' || (latestTask.doneAt === null && waitsForTasks(latestTask))}
                    marking={marking}
                    archived={archived}
                    onDone={() => void onDone(latestTask.id)}
                    onArchiveRequest={onArchiveRequest}
                    onUnarchive={onUnarchive}
                    onRenameRequest={canRename ? onRenameRequest : null}
                />
            </div>
        </section>
    );
}
