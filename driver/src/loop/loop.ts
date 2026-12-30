import type { Board, BoardJob, LeaseState, Reclaim } from '../board/board.js';
import type { DriverConfig } from '../config.js';
import { repoCacheProblem, workspacePathOf } from '../claim.js';
import type { Runner } from '../runner.js';
import { checkoutKey } from '../publish/publish.js';
import type { GateStack, LiveAttempt, LoopRuntime } from './loop-types.js';
import { runJob } from './loop-run.js';
import { classClaimOf } from '../runner-classes.js';
import { processReclaim, processVerdictReclaim } from './loop-reclaim.js';
import { CLAUDE_CODE } from '../executors.js';
import { withBoardRetry } from '../board/board-retry.js';
import { down } from './loop-attempt.js';
import { handOver } from './loop-handover.js';
import { describeError } from '../log.js';
import { ATTR_EXECUTOR, ATTR_HANDOVER_ATTEMPTS, withClaimSpan, withLifecycleSpan } from '../lifecycle-span.js';

export interface Loop {
    /**
     * Resolves once `stop()` has been called and every in-flight job has finished — or, after a
     * `handover`, at once: the runs it handed over are no longer this loop's to wait on.
     */
    start(): Promise<void>;
    stop(): void;
    /**
     * Busy attempts, subtasks on their asker's slot included, and the room the claim loop would claim into now: 0 while full
     * or stopped. `open` counts the driver's own slots alone.
     */
    slots(): { busy: number; open: number };
    /**
     * Hands every attempt still in flight back to the board as an interruption: each
     * reads as lost from here — nothing parked, reported or killed — and its runner is left alive
     * for the next claim. What a draining driver does before its grace runs out.
     */
    handover(reason: string): Promise<void>;
}

export interface LoopDeps {
    board: Board;
    runner: Runner;
    config: DriverConfig;
    gates?: GateStack;
    log?: (message: string) => void;
    sleep?: (ms: number) => Promise<void>;
    /** Test seam for the draining grace (`STOP_GRACE_MS`); production never sets it. */
    stopGraceMs?: number;
    /** Test seam for the grace of a subtask whose source moved (`SOURCE_MOVED_GRACE_MS`); production never sets it. */
    sourceMovedGraceMs?: number;
    /** Test seam for the bound on the `source_moved` mark's write; production never sets it. */
    sourceMarkBoundMs?: number;
}

/**
 * The production sleep; `until` settling ends it early and clears its timer, so nothing outlives its caller.
 * An aborting `until` signal rejects it instead, as the poll's `Sleep` contract has it (`poll.ts`).
 */
export const wait = (ms: number, until?: Promise<unknown> | AbortSignal) =>
    new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        const stop = () => {
            clearTimeout(timer);
            resolve();
        };
        if (until instanceof AbortSignal) {
            const abort = () => {
                clearTimeout(timer);
                reject(until.reason);
            };
            if (until.aborted) abort();
            else until.addEventListener('abort', abort, { once: true });
            return;
        }
        until?.then(stop, stop);
    });

/**
 * A claimed job this loop refuses to run as claimed — no workspace, no resolvable task worktree,
 * or a resume claim its selected executor cannot restore — answered as a failure report rather
 * than dropped, so the job reaches a terminal state somebody can see instead of being reclaimed
 * on every lease expiry forever. Null when the claim is runnable.
 */
function claimRefusal(job: BoardJob): { log: string; output: string; config?: true } | null {
    /*
     * A job whose author has no workspace is FAILED, never run in a fallback location.
     *
     * There is no safe fallback left. Checkouts are per member now, so both `<mount>`
     * and `<mount>/<org>` are the parent of everybody's tree — handing either to a
     * container that may be running --dangerously-skip-permissions would let one
     * member's job read and edit another's working copy.
     */
    if (!workspacePathOf(job)) {
        return {
            log: 'no workspace for its author, failing',
            output: 'This job has no workspace. It was queued by an account this board cannot resolve a checkout directory for, or the board has no workspace root configured.',
        };
    }

    /*
     * A repo job runs in its task worktree, so the same rule the null
     * workspacePath above applies extends there: a board-shaped repo label this
     * driver cannot resolve a worktree path for is failed with a reason, never run
     * in a fallback location. The board's own shape validation is not this
     * process's to trust.
     */
    if (job.repo && !checkoutKey(job)) {
        return {
            log: 'no resolvable task worktree for its repo label, failing',
            output: `This job names repository ${job.repo}, but its workspace and thread do not resolve to a task worktree directory this driver can run it in.`,
        };
    }

    // Issue #734: a declared package cache the driver will not set, failed before any sync.
    const cacheProblem = repoCacheProblem(job);
    if (cacheProblem) {
        return { log: `${cacheProblem}, failing`, output: `This job cannot run: ${cacheProblem}.`, config: true };
    }

    return null;
}

const MS_PER_SECOND = 1_000;

// A non-409 failure (a board 5xx, a dropped connection) leaves the finished run without a verdict,
// and the lease expiry would run it again after its work already published. 409 is already an
// answer (`lost`), so only a throw is retried — for as long as the lease the verdict still holds,
// since past it the board answers lost anyway; the last one propagates.
function completeWithRetry(
    deps: Pick<LoopRuntime, 'board' | 'config' | 'log' | 'sleep'>,
    job: BoardJob,
    result: Parameters<Board['complete']>[1],
    leaseLapsed?: AbortSignal
) {
    return withBoardRetry(deps, `job ${job.id}: the verdict was not accepted`, () => deps.board.complete(job, result), {
        budgetMs: deps.config.leaseSeconds * MS_PER_SECOND,
        ...(leaseLapsed ? { leaseLapsed } : {}),
    });
}

/** How long the exit waits, after the handover, on an attempt whose own ending began before it. */
const ENDING_SETTLE_MS = 5_000;

/**
 * The drain's handover: the attempts in flight — registered on `rt.live`, where each
 * `runJob` reports its own — and the latch `start()` stops waiting at.
 */
export function handoverOf(rt: LoopRuntime, pending: () => Promise<unknown>[] = () => []) {
    const live = new Map<string, LiveAttempt>();
    rt.live = live;
    let landed: () => void = () => {};
    const done = new Promise<void>((resolve) => {
        landed = resolve;
    });
    return {
        /**
         * Lands once `run` has settled, then waits for any attempt that registered after it began
         * (a claim answered mid-drain, handed over in `registerLive`) to settle too.
         */
        async settled(): Promise<void> {
            await done;
            // Attempts handed over, a late claim among them, are waited on to the end. Every other
            // attempt still running (a verdict or a retry begun before the handover, a teardown
            // after its end) is waited on for a bounded time only: its write is the durable one, but
            // a call that never answers must not hold the exit past the leases already released.
            await Promise.all(
                [...live.values()].filter(({ state }) => state.ending?.kind === 'handover').map(({ over }) => over)
            );
            await Promise.race([Promise.all(pending()), rt.sleep(ENDING_SETTLE_MS)]);
        },
        async run(reason: string): Promise<void> {
            const began = Date.now();
            rt.handoverReason = reason;
            // An attempt whose `end` started — a verdict in flight or any other decision — is
            // not handed over: its own ending and teardown decide it.
            const handing = [...live.values()].filter(
                ({ state }) =>
                    state.phase !== 'ended' && state.phase !== 'concluding' && !state.endStarted && !down(state)
            );
            // Driver-wide: each handed-over attempt's own `settle` span names its job.
            const attributes = { [ATTR_EXECUTOR]: rt.config.executor, [ATTR_HANDOVER_ATTEMPTS]: handing.length };
            await withLifecycleSpan('handover', attributes, async () => {
                for (const { state } of handing) handOver(state, reason);
                // `start()` stops waiting only once every handed-over attempt's end has settled.
                await Promise.all(handing.map(({ over }) => over));
            });
            rt.log(`handover: ${handing.length} attempt(s) settled in ${Date.now() - began} ms`);
            landed();
        },
    };
}

/**
 * A done thread's verdict-time reclaim (`report` in `createLoop`): the removal, once the attempt's
 * group is torn down (`after`), then its ack. Registered under the thread's root in the
 * reclaim barrier before it starts — the set and the start are one synchronous block, so no claimant
 * can observe the in-between — and dropped only while it is still the one registered: a replacement
 * reclaim for the same root is never undone by a predecessor settling late.
 */
function startVerdictReclaim(
    deps: Pick<LoopRuntime, 'board' | 'runner' | 'config' | 'log' | 'sleep' | 'reclaims'>,
    job: BoardJob,
    order: { reclaimId: string; after: Promise<void> | undefined }
): void {
    const { board, runner, config, log, sleep, reclaims } = deps;
    const root = job.rootJobId ?? job.id;
    const reclaim: Promise<void> = (async () => {
        // The tree outlives the attempt's last step.
        await order.after;
        await processVerdictReclaim({ board, runner, config, log, sleep }, job, order.reclaimId);
    })().finally(() => {
        if (reclaims.get(root) === reclaim) reclaims.delete(root);
    });
    reclaims.set(root, reclaim);
}

/**
 * The runs of one driver: `active` fills its slots; `onAskerSlot` holds the subtasks that run on the slot of a run in `active`
 * (212), each with that run's id, one more run per asker that the board counts nowhere; `askers` is the runs in `active` that
 * are no subtasks, the ones a full driver may ask the board for subtasks of. A run whose asker is not in `active` counts in it.
 */
export function runSets() {
    const active = new Set<Promise<void>>();
    const onAskerSlot = new Map<Promise<void>, string>();
    const askers = new Map<string, Promise<void>>();
    // Whoever waits for some run to leave. A wait that ends by its timer takes itself off, so nothing piles up over the polls.
    const waiting = new Set<() => void>();
    return {
        subtaskPoll: { note: '' },
        waiting,
        /** Resolves when some run leaves, or when `timer` settles. */
        anyEnded: (timer?: Promise<unknown>): Promise<void> =>
            new Promise((resolve) => {
                const done = () => {
                    waiting.delete(done);
                    resolve();
                };
                waiting.add(done);
                timer?.then(done, done);
            }),
        active,
        onAskerSlot,
        askers,
        enter(job: BoardJob, promise: Promise<void>): void {
            // One run per asker beside it: the board frees the slot at the first one's verdict, while its teardown may still
            // run here, so a second one of the same asker counts in `active`.
            const asker = job.askerSlotOf;
            if (asker !== undefined && askers.has(asker) && ![...onAskerSlot.values()].includes(asker)) {
                onAskerSlot.set(promise, asker);
                return;
            }
            active.add(promise);
            if (job.sourceVolume === undefined) askers.set(job.id, promise);
        },
        leave(job: BoardJob, promise: Promise<void>): void {
            for (const done of [...waiting]) done();
            active.delete(promise);
            onAskerSlot.delete(promise);
            if (askers.get(job.id) !== promise) return;
            askers.delete(job.id);
            // The asker is gone while its subtask still stops: that one now fills a slot of its own, so the driver never
            // holds more than twice its slots.
            for (const [slotted, asker] of onAskerSlot) {
                if (asker !== job.id) continue;
                onAskerSlot.delete(slotted);
                active.add(slotted);
            }
        },
    };
}

/**
 * What a full driver does instead of claiming (212): asks for the subtasks of the runs it holds, which run on those runs'
 * slots, and for nothing else. An answer other than a claim or "none" (a board without the route answers 404, a refused
 * credential, a failure) means nothing to start: logged when it changes, and the loop goes on.
 */
export async function claimSubtask(
    { board, config, log }: Pick<LoopRuntime, 'board' | 'config' | 'log'>,
    asking: readonly string[],
    poll: { note: string }
): Promise<{ job: BoardJob; claimSentAt: number } | null> {
    // The board's lease runs from when it received the request, so the clock starts here, never at the answer.
    const claimSentAt = Date.now();
    try {
        const job = await withClaimSpan('claim', config.executor, () => board.claimSubtask(config.worker, asking));
        poll.note = '';
        return job ? { job, claimSentAt } : null;
    } catch (e) {
        const note = `subtask claim failed, starting none: ${describeError(e)}`;
        if (note !== poll.note) log(note);
        poll.note = note;
        return null;
    }
}

/**
 * A full driver: waits for a run to end or for `pollMs`, then, still full and still running, asks for the subtasks of the runs
 * it holds. With no such run it only waits for one to end.
 */
export async function waitWhileFull(
    rt: LoopRuntime,
    held: {
        active: ReadonlySet<Promise<void>>;
        anyEnded: (timer?: Promise<unknown>) => Promise<void>;
        onAskerSlot: ReadonlyMap<unknown, string>;
        askers: ReadonlyMap<string, unknown>;
        subtaskPoll: { note: string };
    },
    stillRunning: () => boolean
): Promise<{ job: BoardJob; claimSentAt: number } | null> {
    const { active, anyEnded, onAskerSlot, askers, subtaskPoll } = held;
    if (askers.size === 0) {
        await anyEnded();
        return null;
    }
    await anyEnded(rt.sleep(rt.config.pollMs));
    if (!stillRunning() || active.size < rt.config.concurrency || askers.size === 0) return null;
    // Only the askers with no subtask beside them: the board frees an asker's slot at its subtask's verdict, before the
    // subtask's teardown here ends.
    const beside = new Set(onAskerSlot.values());
    const asking = [...askers.keys()].filter((id) => !beside.has(id));
    return asking.length === 0 ? null : claimSubtask(rt, asking, subtaskPoll);
}

/**
 * Reported with a reason rather than dropped, so a job this loop cannot run as claimed reaches a terminal state somebody
 * can see instead of being reclaimed on every lease expiry forever. True when it was refused.
 */
async function refusedClaim(rt: Pick<LoopRuntime, 'log' | 'report'>, job: BoardJob): Promise<boolean> {
    const refusal = claimRefusal(job);
    if (!refusal) return false;
    rt.log(`job ${job.id}: ${refusal.log}`);
    await rt
        .report(job, {
            status: 'failed',
            exitCode: null,
            output: refusal.output,
            failureKind: refusal.config ? 'config' : 'runner_error',
        })
        .catch((e: Error) => rt.log(`job ${job.id}: could not report the failure: ${describeError(e)}`));
    return true;
}

export function createLoop({
    board,
    runner,
    config,
    gates,
    log = () => {},
    sleep = wait,
    stopGraceMs,
    sourceMovedGraceMs,
    sourceMarkBoundMs,
}: LoopDeps): Loop {
    let running = true;
    const sets = runSets();
    const { active, onAskerSlot, enter, leave } = sets;

    /*
     * In-flight worktree reclaims, keyed by the thread's ROOT id (`rootJobId ?? id`, the same
     * reading checkoutKey uses — the key the task worktree itself is filed under). report()
     * registers the reclaim here before it starts and drops the entry when it settles; the
     * attempt waits on its root's entry before its startup sync (runJob, issue #126 moved the
     * wait in from the claim loop), so a follow-up claimed while the
     * thread's tree is being removed waits out the removal instead of syncing against it. This
     * closes the race for reclaims and claims that both leave THIS driver; it cannot close it
     * across drivers — docker's documented bound is one driver per daemon (docs/jobs.md), and
     * under kubernetes reclaimWorktree holds the checkout claim for the removal's duration,
     * which is what makes it mutually exclusive with a follow-up's claim-taking sync there.
     */
    const reclaims = new Map<string, Promise<void>>();

    /*
     * The last reclaim-failure line logged per thread root, keyed by root id: a row
     * the reclaim cannot settle is re-offered every lease expiry, and an orphaned checkout claim
     * makes every one of those offers refuse identically — 109 identical lines in 24h in the wild.
     * The digest of WHAT refused (the reason plus the held claim's name; deliberately not the
     * claim's age, whose minute rollover is not a state change) is compared by `processReclaim`
     * (loop-reclaim.ts): the first failure logs, and only a change to the digest logs again. A
     * settled row clears its entry, so a later failure of the same thread logs fresh.
     * Process-lifetime like the `reclaims` barrier above — a driver restart re-logs once per
     * stuck root, which is the honest cost of forgetting.
     */
    const reclaimFailureLog = new Map<string, string>();

    /**
     * Everything a running attempt needs from this loop: the board and runner, the driver's own
     * config and gate machinery, its logger and sleeper, the reclaim barrier every attempt's
     * startup sync waits on (see `reclaims` above), and the verdict-reporting entry point below.
     * Built once and handed to every `runJob` (moved to loop-run.ts, issue #223's line-count
     * split): none of these change between attempts, only the job each call carries does.
     */
    const rt: LoopRuntime = {
        board,
        runner,
        config,
        log,
        sleep,
        reclaims,
        report,
        ...(gates ? { gates } : {}),
        ...(stopGraceMs === undefined ? {} : { stopGraceMs }),
        ...(sourceMovedGraceMs === undefined ? {} : { sourceMovedGraceMs }),
        ...(sourceMarkBoundMs === undefined ? {} : { sourceMarkBoundMs }),
    };
    const handoff = handoverOf(rt, () => [...active, ...onAskerSlot.keys()]);

    /**
     * The verdict is reported, then the task worktree is reclaimed — but only when the thread is
     * DONE, not merely terminal (revised): the board answers the verdict AND whether
     * every member of the thread is terminal AND the user has declared it done, in one
     * lease-guarded round trip computed in the same transaction as the verdict. A thread that
     * finished without the user's done keeps its tree — a failed task's tree is exactly what its
     * next turn continues from, and the tree is the user's to free; `POST /api/jobs/:id/done`
     * queues the reclaim itself when the thread is already terminal, so the queue drain below is
     * the ordinary path and this verdict-time reclaim is the one that covers a done declared
     * while a follow-up was still moving. There is no separate thread read left to race a
     * follow-up's insertion: reclaim sits downstream of the verdict and runs only when the answer
     * says done-and-terminal, so a follow-up still queued keeps its tree.
     *
     * The order is a reclaim row owned by this attempt's lease token, renewed under it
     * while the removal runs (and never removed unless the first renew holds), acked under it once
     * the removal lands — the ack marks the tree reclaimed, and a lost ack response is replayed for
     * the lease. A refusal, a throw or a refused ack skips the ack and the row returns to the queue
     * when its lease expires: delayed, never lost, and never the verdict's cost. A refused tree
     * stays on the disk (the script deletes only what the sync created).
     *
     * The removal is registered under the thread's ROOT id in the reclaim barrier BEFORE it
     * starts and the entry is dropped when it settles: a follow-up of the same thread claimed by
     * this driver while the removal is in flight then waits it out before its startup sync (see
     * `reclaims`), instead of syncing against a tree mid-deletion.
     */
    async function report(
        job: BoardJob,
        result: Parameters<Board['complete']>[1],
        { after, leaseLapsed }: { after?: Promise<void>; leaseLapsed?: AbortSignal } = {}
    ): Promise<LeaseState> {
        const verdict = await completeWithRetry({ board, config, log, sleep }, job, result, leaseLapsed);
        if (verdict.conflict) {
            log(
                `job ${job.id}: the board refused the verdict: this attempt staged a different conclusion, which stands`
            );
        }
        const { reclaimId } = verdict;
        if (verdict.state !== 'held' || reclaimId === null) return verdict.state;
        startVerdictReclaim({ board, runner, config, log, sleep, reclaims }, job, { reclaimId, after });
        return verdict.state;
    }

    // Contained here: one attempt's throw is that attempt's, logged, never a rejected
    // `start()` or an unhandled rejection that takes every other claim down with the process.
    function track(job: BoardJob, claimSentAt: number): void {
        // As its class runs it: a docker class's platform DOCKER_HOST wins in every env the attempt renders.
        const promise: Promise<void> = runJob(rt, classClaimOf(config, job), claimSentAt)
            .catch((e: Error) => log(`job ${job.id}: the attempt threw, leaving it to the lease: ${describeError(e)}`))
            .finally(() => leave(job, promise));
        enter(job, promise);
    }

    /**
     * The loop's own view of one claimed reclaim row: the queue worker of `loop-reclaim.ts` fed
     * this loop's board, runner, config, logger, throttle state, and the in-flight barrier —
     * a root with a verdict-time reclaim running holds its claim, and the orphan arm must not
     * reap that one out from under it.
     */
    function handleReclaim(reclaim: Reclaim): Promise<void> {
        return processReclaim(
            {
                board,
                runner,
                config,
                log,
                sleep,
                failureLog: reclaimFailureLog,
            },
            reclaim
        );
    }

    /**
     * Drains the board's worktree-reclaim queue, one row at a time: a Remove deleted
     * a thread, or a done landed on an already-terminal one, and this loop is the worker half of
     * taking the tree down. Claim a row and hand it to `handleReclaim`.
     */
    async function drainReclaims(): Promise<void> {
        while (running) {
            let reclaim: Reclaim | null;
            try {
                reclaim = await withClaimSpan('reclaim.claim', config.executor, () =>
                    board.claimReclaim(config.worker)
                );
            } catch (e) {
                log(`reclaim claim failed, retrying: ${describeError(e)}`);
                await sleep(config.pollMs);
                continue;
            }
            if (!reclaim) {
                await sleep(config.pollMs);
                continue;
            }
            await handleReclaim(reclaim);
        }
    }

    /**
     * Claims one job (or waits out the poll interval when there is none, or the claim itself
     * failed), and either refuses it with a reason or hands it to `track`. The attempt then takes
     * it from here — the reclaim barrier, the checkout sync, the gates re-read and refusals, the
     * gate environment and the run are all runJob's (they moved in from this loop so the
     * attempt's heartbeat and abort signal cover the whole setup: a stop issued while the
     * dashboard says "Waiting for the executor…" now stands the attempt down within one
     * heartbeat poll).
     */
    async function claimAndTrack(): Promise<void> {
        let job: BoardJob | null;
        // The board's lease runs from when it received this request, so the driver's clock starts here, never at the answer.
        const claimSentAt = Date.now();
        try {
            // The span wraps only the board call: `track` below runs outside it, so no trace spans the attempt.
            job = await withClaimSpan('claim', config.executor, () => board.claim(config.worker));
        } catch (e) {
            log(`claim failed, retrying: ${describeError(e)}`);
            await sleep(config.pollMs);
            return;
        }
        if (!job) {
            await sleep(config.pollMs);
            return;
        }

        await startClaimed(job, claimSentAt);
    }

    async function startClaimed(job: BoardJob, claimSentAt: number): Promise<void> {
        if (!(await refusedClaim(rt, job))) track(job, claimSentAt);
    }

    return {
        stop() {
            running = false;
        },

        slots: () => ({
            busy: active.size + onAskerSlot.size,
            open: running ? Math.max(0, config.concurrency - active.size) : 0,
        }),

        handover: (reason) => handoff.run(reason),

        async start() {
            log(
                `polling ${config.boardUrl} every ${config.pollMs}ms as "${config.worker}", ` +
                    `${config.concurrency} at a time, executor images ` +
                    `claude-code=${config.executorImages[CLAUDE_CODE]}, opencode=${config.executorImages.opencode}`
            );

            // Drains the board's removed-thread queue in parallel with the claim loop. This loop
            // ends when running is set to false (via stop()) — no orphaning a removal mid-reclaim
            // — and its return is awaited after all in-flight jobs settle.
            const draining = drainReclaims();

            while (running) {
                if (active.size >= config.concurrency) {
                    const subtask = await waitWhileFull(rt, sets, () => running);
                    if (subtask) await startClaimed(subtask.job, subtask.claimSentAt);
                    continue;
                }
                await claimAndTrack();
            }

            // Claiming has stopped; let what is already running finish rather than orphaning
            // containers that are mid-edit in a checkout.
            const going = [...active, ...onAskerSlot.keys()];
            if (going.length) log(`draining ${going.length} running job(s)`);
            await Promise.race([Promise.all(going), handoff.settled()]);
            await draining;
        },
    };
}
