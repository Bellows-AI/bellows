import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { GateResult } from '@factory-ai/core/contract';
import { isTerminal, waitsForTasks, type GateCheck, type Job } from '../api/useJobs.js';
import type { AnswerOutcome } from '../api/answer-question.js';
import { Icon } from '../components/Icon.js';
import { clockText, elapsedSeconds, gateRanMs } from '../format.js';
import { FAILURE_KIND_LABEL, GATE_PILL, gateCounts, gateStatusLabel, inClosePhase } from '../task-outcome.js';
import type { FollowUpViewer } from '../task-outcome.js';
import { AttachmentHistory } from './AttachmentList.js';
import { TaskConnect } from './TaskConnect.js';
import { TaskQuestion } from './TaskQuestion.js';
import { TaskSection } from './TaskSection.js';
import { ScrollRegion } from '../components/ScrollRegion.js';
import { outputParts, paragraphsOf, plainOutput, type TextPart } from '../run-output.js';

/**
 * One output well: a clipped log a keyboard user can actually reach. The wrapping section names
 * the region; the `pre` carries the focus, because it is the element that scrolls — keyboard
 * scroll chains walk up from the focused element, never down into a descendant. `gate` is a
 * verification gate's variant: sunken, lines kept whole and scrolled.
 */
export function OutputWell({
    text,
    label,
    gate = false,
}: {
    text: string;
    label?: string;
    gate?: boolean;
}) {
    return (
        <section className="run-well" aria-label={label}>
            <ScrollRegion as="pre" className={gate ? 'chat-output gate-output' : 'chat-output'}>
                {text}
            </ScrollRegion>
        </section>
    );
}

function MoreButton({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
    return (
        <button type="button" className="run-more" aria-expanded={open} onClick={() => onOpenChange(!open)}>
            {open ? 'Show less' : 'Show more'}
        </button>
    );
}

/** Text parts as paragraphs; `end` sits inline after the last one. */
function TextParts({ parts, end }: { parts: TextPart[]; end?: ReactNode }) {
    return parts.map((part, index) => (
        <p key={part.at} className={part.kind === 'tool' ? 'run-tool' : undefined}>
            {part.text}
            {end && index === parts.length - 1 ? <> {end}</> : null}
        </p>
    ));
}

/** Nothing works on a queued run its provider holds, or whose thread waits for other tasks. */
const isHeld = (job: Job): boolean => job.status === 'queued' && (job.providerHold != null || waitsForTasks(job));

/**
 * A live run: one line with pulsing dots and what the agent does, which opens into everything written so far.
 * Only the phase is a live region; the activity changes too often to be read out.
 */
function LiveResponse({
    job,
    open,
    onOpenChange,
}: {
    job: Job;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    const checking = inClosePhase(job);
    const unfolded = open && job.output !== null;
    const activity = job.status === 'running' && !checking && !unfolded ? (job.runtime?.activity ?? null) : null;
    const phase = job.status === 'queued' ? 'Queued' : 'Working';
    return (
        <div className="run-response">
            {unfolded ? <TextParts parts={outputParts(job.output!)} /> : null}
            <div className="run-pulse">
                <span className="run-dots" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                </span>
                <span role="status" className={checking ? 'run-pulse-text' : 'visually-hidden'}>
                    {checking ? 'Running checks' : phase}
                </span>
                {activity !== null ? <span className="run-pulse-text">{activity}</span> : null}
                {job.output !== null ? <MoreButton open={open} onOpenChange={onOpenChange} /> : null}
            </div>
        </div>
    );
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** A finished run: its answer, cut or whole; without one, a sentence and the log behind Show more. */
function FinishedResponse({
    job,
    open,
    onOpenChange,
}: {
    job: Job;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    const more = <MoreButton open={open} onOpenChange={onOpenChange} />;
    if (job.summary !== null) {
        const answer = job.finalMessage ?? null;
        const cut = answer !== null && oneLine(answer) !== job.summary;
        const text = answer !== null && (open || !cut) ? answer : job.summary;
        return (
            <div className="run-response">
                <TextParts parts={paragraphsOf(text)} end={cut ? more : undefined} />
            </div>
        );
    }
    if (job.output === null) {
        return (
            <div className="run-response">
                <p className="muted">
                    This run finished without a captured agent response. Check its exit status and checks below.
                </p>
            </div>
        );
    }
    return (
        <div className="run-response">
            <p className="muted">No agent summary was captured. {open ? null : more}</p>
            {open ? (
                <p className="run-tool">
                    {plainOutput(job.output)} {more}
                </p>
            ) : null}
        </div>
    );
}
/** How the page answers a question: the board's answer POST, settled to the state it shows. */
export type OnAnswer = (jobId: string, questionId: string, answers: Record<string, string>) => Promise<AnswerOutcome>;

/** What the newest run needs to raise the thread's connection requirements. */
export interface ConnectContext {
    viewer: FollowUpViewer;
    /** Re-reads the thread once a requirement was bound or dismissed. */
    onChanged: () => void;
}

/**
 * The run's decisions: the thread's open connection requirements first (only the newest run carries
 * `connect`), then its AskUserQuestion calls, oldest first — each one its own form or its settled record.
 */
function RunQuestions({
    job,
    onAnswer,
    connect,
}: {
    job: Job;
    onAnswer: OnAnswer;
    connect?: ConnectContext | undefined;
}) {
    const asked = [...job.questions].sort((a, b) => a.askedAt.localeCompare(b.askedAt));
    return (
        <>
            {connect !== undefined ? (
                <TaskConnect job={job} viewer={connect.viewer} onChanged={connect.onChanged} />
            ) : null}
            {asked.map((question) => (
                <TaskQuestion
                    key={question.id}
                    question={question}
                    onAnswer={(questionId, answers) => onAnswer(job.id, questionId, answers)}
                />
            ))}
        </>
    );
}

/** An admin's turn on another member's task: who queued it, and on behalf of whom. */
function ActingForNote({ job }: { job: Job }) {
    if (job.actingFor === null) return null;
    return (
        <span className="muted">
            queued by {job.author?.login ?? 'an admin'} on behalf of {job.actingFor.login}
        </span>
    );
}

/**
 * The run's own notes the right column does not already carry: why it failed, who queued it for whom, who stopped or closed it. Status, timestamps, executor, duration,
 * exit and tokens are the Controls and Task activity tiles' — never repeated per run. Nothing at
 * all when there is no note.
 */
function RunNotes({ job }: { job: Job }) {
    const quiet =
        job.failureKind == null &&
        job.actingFor === null &&
        job.stoppedBy === null &&
        job.doneAt === null &&
        job.doneBy === null;
    if (quiet) return null;
    return (
        <p className="msg-meta">
            {/* The structured terminal reason (issue 339): the one-glance answer to "why did it
                fail", instead of making the reader scan the output tail for the driver's note. */}
            {job.failureKind != null ? (
                <span className="pill pill-bad">{FAILURE_KIND_LABEL[job.failureKind]}</span>
            ) : null}
            <ActingForNote job={job} />
            {job.stoppedBy !== null ? (
                <span className="muted">
                    {job.status === 'stopped' ? 'stopped by' : 'stop requested by'} {job.stoppedBy.login}
                </span>
            ) : null}
            {job.doneAt !== null ? <span className="muted">done</span> : null}
            {job.doneBy !== null ? <span className="muted">done by {job.doneBy.login}</span> : null}
        </p>
    );
}

/**
 * One run of the conversation, as one article named `Run N` with a fixed reading order and no
 * section labels: the member's bubble, the agent's response (a live run's one line, or a finished
 * run's answer, which opens in place with Show more), the run's questions, and a quiet metadata
 * footer last. Text is untrusted and always React text. The raw output of every run is the Task
 * activity tile's. Verification and published work are the task's, not a run's: `TaskDetail`
 * renders them once, below.
 */
export function TaskRun({
    job,
    index,
    onAnswer,
    connect,
}: {
    /** The run's row. */
    job: Job;
    /** The run's 1-based position in the oldest-first chain — names the request. */
    index: number;
    onAnswer: OnAnswer;
    /** Present on the newest run only: the thread's connection requirements render there. */
    connect?: ConnectContext | undefined;
}) {
    const terminal = isTerminal(job.status);
    // Per mounted run (keyed by job id in `TaskDetail`), so polling, appended follow-ups and the
    // live-to-finished transition keep the reader's choice.
    const [open, setOpen] = useState(false);
    const waitingForPerson =
        job.questions.some((question) => question.answerable) ||
        (connect !== undefined && job.integrationRequirements.length > 0);
    const turn = useRef<HTMLElement>(null);
    const refocus = useRef(false);
    const toggle = (next: boolean) => {
        refocus.current = true;
        setOpen(next);
    };
    // The button sits at the end of the text, so opening mounts it anew: focus follows it, the page does not scroll.
    useEffect(() => {
        if (!refocus.current) return;
        refocus.current = false;
        turn.current?.querySelector<HTMLButtonElement>('.run-more')?.focus({ preventScroll: true });
    }, [open]);
    return (
        <article ref={turn} className="chat-exchange" aria-label={`Run ${index}`}>
            {/* The member's words are a chat bubble on the right: prose, not code, line breaks kept. */}
            <p className="msg-user">{job.command}</p>
            <AttachmentHistory attachments={job.attachments} />
            {terminal ? (
                <FinishedResponse job={job} open={open} onOpenChange={toggle} />
            ) : waitingForPerson || isHeld(job) ? null : (
                <LiveResponse job={job} open={open} onOpenChange={toggle} />
            )}
            <RunQuestions job={job} onAnswer={onAnswer} connect={connect} />
            <RunNotes job={job} />
        </article>
    );
}

/** How long the Copied acknowledgement stays before the button reads Copy again. */
const COPIED_RESET_MS = 2000;

/**
 * Copies `text` to the clipboard. A refused clipboard leaves the button reading Copy — the text
 * is still on screen to select by hand. The accessible name says WHAT it copies. One reset timer
 * at a time, cleared on unmount, so a repeat click or a navigation never lands a stale reset.
 */
export function CopyButton({ text, label }: { text: string; label: string }) {
    const [copied, setCopied] = useState(false);
    const reset = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(
        () => () => {
            if (reset.current !== null) clearTimeout(reset.current);
        },
        []
    );
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
            if (reset.current !== null) clearTimeout(reset.current);
            reset.current = setTimeout(() => setCopied(false), COPIED_RESET_MS);
        } catch {
            setCopied(false);
        }
    };
    return (
        <button type="button" className="chat-resume task-copy" aria-label={label} onClick={() => void copy()}>
            <Icon name="copy" size={14} />
            {copied ? 'Copied' : 'Copy'}
        </button>
    );
}

/** Gate outcomes in reading order: what failed first, then what passed, then what is still going. */
const GATE_ORDER: readonly GateCheck['status'][] = ['failed', 'passed', 'running', 'pending', 'skipped'];

/**
 * The count pills: one per outcome that happened, words carrying the meaning — the tint is never
 * the only signal, and a zero is never drawn at all ("0 failed" is no news).
 */
export function GateCountPills({
    gates,
    terminal,
}: {
    gates: GateCheck[] | null | undefined;
    /** Whether the run is over: a gate still `pending` then never ran. */
    terminal: boolean;
}) {
    const counts = gateCounts(gates);
    return (
        <>
            {GATE_ORDER.filter((status) => counts[status] > 0).map((status) => (
                <span key={status} className={GATE_PILL[status]}>
                    {counts[status]} {gateStatusLabel(status, terminal)}
                </span>
            ))}
        </>
    );
}

const MS_PER_SECOND = 1000;
const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;

/**
 * What a gate recorded beside its output, so a gate killed at its deadline or cut short in its tail still says which
 * tests failed, how its tests were chosen, which files ran longest and what the guest was doing. Absent: nothing.
 */
function GateResultView({ result }: { result: GateResult | undefined }) {
    if (!result) return null;
    const { failures, inFlight, selection, slowest, resources } = result;
    return (
        <div className="gate-result">
            {failures?.length ? (
                <>
                    <p>{plural(failures.length + (result.moreFailures ?? 0), 'failed test')}</p>
                    <ul>
                        {failures.map((f) => (
                            <li key={`${f.file}:${f.test}`}>
                                <code>{f.file}</code> &gt; {f.test}: {f.message.split('\n')[0]}
                            </li>
                        ))}
                        {result.moreFailures ? <li>+{result.moreFailures} more</li> : null}
                    </ul>
                </>
            ) : null}
            {inFlight?.length ? (
                <p>
                    Running when the deadline hit: <code>{inFlight.join(', ')}</code>
                </p>
            ) : null}
            {selection ? (
                <p>
                    Selection: {selection.mode}, {selection.reason}
                </p>
            ) : null}
            {slowest?.length ? (
                <>
                    <p>Slowest files</p>
                    <ul>
                        {slowest.map((f) => (
                            <li key={f.file}>
                                <code>{f.file}</code> {Math.round(f.ms / MS_PER_SECOND)}s
                            </li>
                        ))}
                    </ul>
                </>
            ) : null}
            {resources ? (
                <p>
                    Guest over {resources.seconds}s
                    {resources.cpu
                        ? `: user ${resources.cpu.user}%, system ${resources.cpu.system}%, iowait ${resources.cpu.iowait}%, steal ${resources.cpu.steal}%, idle ${resources.cpu.idle}%`
                        : ''}
                    ; throttled {resources.throttledMs} ms; peak load {resources.load.max}; least free memory{' '}
                    {resources.memAvailableMb.min} of {resources.memTotalMb} MB
                </p>
            ) : null}
        </div>
    );
}

/** The seconds a gate ran, or counts: a running gate from the driver's stamp (the 2 s thread poll is the ticker), a settled one from its two stamps. */
function gateDuration(gate: GateCheck, running: boolean): string | null {
    if (running) return elapsedSeconds(gate.startedAt);
    const ranMs = gateRanMs(gate);
    return ranMs === null ? null : clockText(Math.round(ranMs / MS_PER_SECOND));
}

/**
 * A failed gate the driver killed at its deadline. Read from the outcome, never from elapsed time:
 * `finishedAt` lands after the terminal write and the log upload, so a failure just short of the
 * deadline can look as long as it.
 */
const gateTimedOut = (gate: GateCheck): boolean =>
    gate.status === 'failed' && gate.timedOut === true && gate.timeoutMs !== undefined;

function GateRow({ gate, terminal }: { gate: GateCheck; terminal: boolean }) {
    const running = !terminal && gate.status === 'running';
    const elapsed = gateDuration(gate, running);
    return (
        <li>
            <details open={gate.status === 'failed'}>
                <summary>
                    <span>{gate.name}</span>
                    {elapsed !== null ? (
                        <span className="chat-activity" data-gate-duration={gate.name}>
                            {elapsed}
                        </span>
                    ) : null}
                    {gateTimedOut(gate) ? (
                        <span className="chat-exit">
                            timed out at {clockText(Math.round(gate.timeoutMs! / MS_PER_SECOND))}
                        </span>
                    ) : null}
                    <span className={GATE_PILL[gate.status]}>
                        {running ? <span className="run-spinner" aria-hidden="true" /> : null}
                        {gateStatusLabel(gate.status, terminal)}
                    </span>
                    {/* A passed check's exit 0 is no news, and red would call it a failure; a code
                        that contradicts the verdict is still shown. */}
                    {gate.exitCode !== null && !(gate.status === 'passed' && gate.exitCode === 0) ? (
                        <span className="chat-exit">exit {gate.exitCode}</span>
                    ) : null}
                </summary>
                <GateResultView result={gate.result} />
                {gate.output !== null ? (
                    <div className="gate-output-wrap">
                        <CopyButton text={gate.output} label={`Copy output of ${gate.name}`} />
                        <OutputWell text={gate.output} label={`Output of ${gate.name}`} gate />
                    </div>
                ) : null}
            </details>
        </li>
    );
}

/**
 * The task's verification: the newest run's gates, as the board last reported them — there is no
 * history and no per-test tree, because the board stores neither. Each gate is a native
 * `<details>` (collapsible with no JavaScript, visible to the render-to-string suite); a failed
 * gate starts open, because its output is what the reader came for. The output is the gate's own
 * mono well with its own scroll and a copy button.
 */
export function Verification({ gates, terminal }: { gates: GateCheck[]; terminal: boolean }) {
    const counts = gateCounts(gates);
    const walking = !terminal && counts.running + counts.pending > 0;
    const totalMs = gates.reduce((sum, gate) => sum + (gateRanMs(gate) ?? 0), 0);
    return (
        <TaskSection
            title="Verification"
            className="task-verification"
            defaultOpen={counts.failed > 0 || walking}
            aside={<GateCountPills gates={gates} terminal={terminal} />}
        >
            {totalMs > 0 ? (
                <p className="chat-activity" data-gate-total="">
                    Total gate time {clockText(Math.round(totalMs / MS_PER_SECOND))}
                </p>
            ) : null}
            <ul className="chat-gate-list">
                {gates.map((gate) => (
                    <GateRow key={gate.name} gate={gate} terminal={terminal} />
                ))}
            </ul>
        </TaskSection>
    );
}
