import type { Board, BoardJob } from './board/board.js';
import type { CheckpointPointer, CheckpointRead } from './board/board-checkpoint.js';
import { opencodeDbPath, runWorkingDir, transcriptDir } from './claim.js';
import { checkpointRestoreScript } from './container-scripts.js';
import { CLAUDE_CODE, OPENCODE } from './executors.js';
import { parseLastJsonLine } from './json-parse.js';
import { baseBranchOf, remoteUrl, savedCheckout, type SyncResult, worktreeBranch } from './publish/publish.js';
import { claimStepEnv, detailOf, type StepHost, stepRequest, submitStep } from './supervisor/supervised-steps.js';
import { contradictsRecord, continuesTree, mayStartAtPin } from './start-pin.js';
import type { StepResult } from './supervisor-contract.js';
import { FIRST_GENERATION } from './task-volume.js';

/**
 * Restoring a thread's task tree onto a replacement volume. A volume is found by the
 * thread's root label; its generation is the highest one listed. A thread whose volume is gone is
 * rebuilt from the board's checkpoint into the NEXT generation by `scripts/checkpoint-restore.cjs`,
 * run as a supervised step in the attempt's group; the older generation is deleted only after that
 * step reports ok, so a failed restore leaves the new volume for the next claim to adopt and the old
 * one intact.
 */

/** The restore still owed to the volume this attempt runs on. */
export interface TaskRestore {
    /** Null when no complete checkpoint is stored: the step then only verifies the tree is on the volume. */
    checkpoint: CheckpointPointer | null;
    /** The older generations to delete once the restore reports ok. */
    older: number[];
    /**
     * An unschedulable generation that may hold the tree when the live one does not: kept in reserve, never
     * mounted while marked. The live one is checked first; only its confirmed-empty answer drops it.
     */
    held?: number;
    restored: boolean;
    /**
     * A repository-free thread: no tree. Claude sessions are rebuilt from transcripts; an OpenCode database already
     * on the volume is kept, else installed from `checkpoint` when it carries one.
     */
    sessionsOnly?: boolean;
}

/** The thread's volumes as the executor listed them: a CONFIRMED listing, never a guess. */
export interface VolumeListing {
    /** The generations that can be mounted, any order. */
    live: number[];
    /** The highest generation listed at all, a volume being deleted included: its name is not free. */
    highest: number;
    /**
     * Volumes no pod could be scheduled onto (kubernetes): never mounted while marked — adopted again, mark
     * cleared, only when no live volume is left — and deleted once a live one is verified.
     */
    unschedulable: number[];
    /**
     * A subtask's scratch generations stamped with another source than the claim's: never `live` nor `unschedulable`,
     * counted in `highest`, deleted once the new group is up (`dropStaleScratch`).
     */
    stale?: number[];
}

/** The thread cannot be rebuilt: the failure kind `checkpoint_unrestorable`, a person's to act on. */
export class CheckpointUnrestorable extends Error {}

/** The failure for a thread with no complete checkpoint to restore from. */
function unrestorable(read: CheckpointRead): CheckpointUnrestorable {
    if (read.state === 'none') {
        return new CheckpointUnrestorable('the thread has no task volume and no checkpoint to restore it from');
    }
    if (read.state === 'gone') {
        return new CheckpointUnrestorable("the thread's checkpoint is no longer stored on the board");
    }
    return new CheckpointUnrestorable("the thread's checkpoint was cut at its size cap and carries no tree");
}

/** The restore a repository-free adopted generation owes: its sessions checked, never a tree. */
async function owedSessions(
    source: Pick<Board, 'checkpoint'> | undefined,
    job: BoardJob,
    older: number[],
    unschedulable: number[]
): Promise<void> {
    // A restore that failed after creating the generation left the sessions missing; the step keeps any it finds.
    // An OpenCode database is checkpointed: the step installs it from a complete one, and refuses only once it
    // confirms the database is absent.
    if (job.executorType === OPENCODE) {
        if (!source) throw new Error(`job ${job.id}: no checkpoint source to verify the thread's session database`);
        const read = await source.checkpoint(job);
        job.taskRestore = {
            checkpoint: read.state === 'found' && !read.checkpoint.truncated ? read.checkpoint : null,
            older: [...older, ...unschedulable],
            restored: false,
            sessionsOnly: true,
        };
    } else if (job.executorType === CLAUDE_CODE) {
        job.taskRestore = {
            checkpoint: null,
            older: [...older, ...unschedulable],
            restored: false,
            sessionsOnly: true,
        };
    }
}

/**
 * The restore an adopted restored generation (`live[0]`) still owes. A volume made by an earlier restore may not
 * have been filled, and the plan cannot tell: the restore step does (the checkout is there, or it is not), so a
 * continuing claim asks again and always schedules it. With no complete checkpoint it carries none and only
 * verifies the tree. The live volume is always the one checked: it may hold newer work than an unschedulable one
 * beside it (a restore filled it and the delete of the old one failed). The newest unschedulable one is only held
 * in reserve, for the step's confirmed answer that the live one is empty (`restoreTaskTree`).
 */
async function owedRestore(
    source: Pick<Board, 'checkpoint'> | undefined,
    job: BoardJob,
    live: number[],
    unschedulable: number[]
): Promise<void> {
    const [, ...older] = live;
    if (!savedCheckout(job)) return owedSessions(source, job, older, unschedulable);
    if (!source) return;
    const read = await source.checkpoint(job);
    if (read.state === 'found' && !read.checkpoint.truncated) {
        job.taskRestore = { checkpoint: read.checkpoint, older: [...older, ...unschedulable], restored: false };
        return;
    }
    const [held] = [...unschedulable].sort((x, y) => y - x);
    // Nothing stored and nothing in reserve: the sync keeps the tree that is there, or creates it at the pin.
    if (read.state === 'none' && held === undefined && mayStartAtPin(job)) return;
    job.taskRestore = {
        checkpoint: null,
        older: [...older, ...unschedulable],
        ...(held === undefined ? {} : { held }),
        restored: false,
    };
}

/**
 * A repository-free Claude thread never stores a checkpoint, so `none` is its confirmed answer and the session is
 * rebuilt from the board's transcripts. A repository-free OpenCode thread checkpoints its session database: without
 * a complete one there is nothing to rebuild it from.
 */
const repoFreeSessions = (job: BoardJob, read: CheckpointRead): boolean =>
    !savedCheckout(job) && job.executorType === CLAUDE_CODE && read.state === 'none';

/**
 * The newest volume no pod could be scheduled onto, when it still holds the thread's newest tree: no complete
 * checkpoint, or one a later attempt supersedes. A restore would delete that work, so it is adopted again instead.
 */
function heldOver(read: CheckpointRead, listing: VolumeListing): number | undefined {
    if (read.state === 'found' && !read.checkpoint.truncated && !read.checkpoint.superseded) return undefined;
    return [...listing.unschedulable].sort((x, y) => y - x)[0];
}

/** Remembers the scratch of an older source, which the listing set aside, for the delete once the new group is up. */
function noteStale(job: BoardJob, listing: VolumeListing): void {
    if (job.sourceVolume && listing.stale?.length) job.sourceVolume.stale = [...listing.stale];
}

/**
 * Decides which volume the attempt runs on and what it owes it, setting `job.taskGeneration` and
 * `job.taskRestore`. Answers whether the volume must be created.
 *
 * A thread "ran before" exactly when its claim continues a session (`continuesTree`: a
 * follow-up, or a takeover that resumes its own attempt's session): that claim is owed the tree the
 * session left. A read-only follow-up of a thread that never started an agent is not one of them. Any other claim starts the task and syncs fresh, so a retry from the pushed branch
 * stays available when the volume is gone. A continuing claim with no volume needs a complete
 * checkpoint, and `none`, `gone` and `truncated` all fail `checkpoint_unrestorable`. An unschedulable
 * volume is replaced only by a checkpoint no later attempt supersedes, else adopted again. A read-only claim with
 * no session is checked out at its recorded commit where `none` is confirmed: that is the tree it is owed.
 */
export async function planTaskVolume(
    source: Pick<Board, 'checkpoint'> | undefined,
    job: BoardJob,
    listing: VolumeListing
): Promise<{ create: boolean; unlabel?: number }> {
    if (contradictsRecord(job)) {
        throw new CheckpointUnrestorable(
            'the claim continues a session, but no start commit is recorded for its thread'
        );
    }
    // The scratch of an older source, set aside by the listing: deleted once the new group is up.
    noteStale(job, listing);
    const live = [...listing.live].sort((a, b) => b - a);
    const current = live[0];
    if (current !== undefined) {
        job.taskGeneration = current;
        if (current > FIRST_GENERATION && continuesTree(job) && !job.taskRestore?.restored) {
            await owedRestore(source, job, live, listing.unschedulable);
        }
        return { create: false };
    }
    const fresh = () => {
        job.taskGeneration = listing.highest > 0 ? listing.highest + 1 : FIRST_GENERATION;
        return { create: true };
    };
    if (!continuesTree(job)) return fresh();
    if (!source) throw new Error(`job ${job.id}: no checkpoint source to restore the thread's task volume from`);
    const read = await source.checkpoint(job);
    const held = heldOver(read, listing);
    if (held !== undefined) {
        job.taskGeneration = held;
        return { create: false, unlabel: held };
    }
    if (read.state === 'none' && mayStartAtPin(job)) return fresh();
    if (read.state !== 'found' || read.checkpoint.truncated) {
        if (!repoFreeSessions(job, read)) throw unrestorable(read);
        job.taskGeneration = Math.max(FIRST_GENERATION + 1, listing.highest + 1);
        job.taskRestore = { checkpoint: null, older: [], restored: false, sessionsOnly: true };
        return { create: true };
    }
    job.taskGeneration = Math.max(FIRST_GENERATION + 1, listing.highest + 1);
    job.taskRestore = {
        checkpoint: read.checkpoint,
        older: [...listing.unschedulable],
        restored: false,
        ...(savedCheckout(job) ? {} : { sessionsOnly: true }),
    };
    return { create: true };
}

/** The CLI keeps a working directory's sessions under `projects/<the path with every non-alphanumeric as '-'>`. */
const projectSegment = (workingDir: string): string => workingDir.replace(/[^A-Za-z0-9]/g, '-');

/** Where the restored sessions go: the claude run's, or the OpenCode run's, never both. */
function sessionEnv(job: BoardJob): Record<string, string> {
    if (job.executorType === OPENCODE) return { OPENCODE_DB: opencodeDbPath(job) };
    if (job.executorType === CLAUDE_CODE) {
        return { SESSIONS_DIR: `${transcriptDir(job)}/projects/${projectSegment(runWorkingDir(job))}` };
    }
    return {};
}

/** The restore step's own bound: it downloads the stream, clones and checks out the whole tree. */
export const RESTORE_DEADLINE_MS = 900_000;

/** The sync result a thrown `CheckpointUnrestorable` ends the attempt with. */
export const unrestorableResult = (e: CheckpointUnrestorable): SyncResult => ({
    ok: false,
    reason: e.message,
    kind: 'checkpoint_unrestorable',
});

/** The restore script's verdict: a sync result, `absent` when it confirmed the volume holds no tree. */
type RestoreVerdict = SyncResult & { absent?: boolean; transient?: boolean };

/** The refusal the loop reports: only the script's own `checkpoint_unrestorable` verdict. */
const refusalOf = (verdict: RestoreVerdict): SyncResult => {
    const { absent: _absent, transient: _transient, ...refused } = verdict;
    return refused;
};

/**
 * The script's verdict, or a throw so the lease hands the claim back: a timeout, unreadable output, a transient fault
 * and any shape but `ok: true` or the `checkpoint_unrestorable` refusal confirm nothing and delete nothing.
 */
function verdictOf(job: BoardJob, result: StepResult): RestoreVerdict {
    const unconfirmed = (): never => {
        throw new Error(
            `job ${job.id}: the checkpoint restore is unconfirmed: ${detailOf(result, RESTORE_DEADLINE_MS)}`
        );
    };
    if (result.timedOut) return unconfirmed();
    const verdict = parseLastJsonLine<RestoreVerdict>(result.stdout, unconfirmed);
    if (verdict.ok === true) return verdict;
    if (verdict.ok === false && verdict.transient === true) {
        throw new Error(verdict.reason ?? 'the checkpoint restore failed');
    }
    if (verdict.ok === false && verdict.kind === 'checkpoint_unrestorable') return verdict;
    return unconfirmed();
}

/**
 * Runs the owed restore as a supervised step, then deletes the older generations through `removeOlder`.
 * Null when nothing is owed. A restore that fails leaves everything where it was.
 */
export async function restoreTaskTree(
    host: StepHost,
    job: BoardJob,
    options: {
        removeOlder: (generations: number[]) => Promise<void>;
        signal?: AbortSignal | undefined;
    }
): Promise<SyncResult | null> {
    const pending = job.taskRestore;
    const checkout = savedCheckout(job);
    const remote = remoteUrl(host.config, job);
    const base = baseBranchOf(job);
    if (!pending || pending.restored) return null;
    if (!pending.sessionsOnly && (!checkout || !remote)) return null;
    const result = await submitStep(
        host,
        job,
        stepRequest(job, 'sync', {
            id: 'restore',
            argv: ['node', '-e', checkpointRestoreScript],
            env: {
                ...claimStepEnv(job),
                ...(pending.sessionsOnly || !checkout || !remote
                    ? {}
                    : {
                          CHECKOUT: checkout,
                          REMOTE: remote,
                          BRANCH: worktreeBranch(job),
                          ...(base ? { BASE_BRANCH: base } : {}),
                      }),
                CHUNKS: JSON.stringify(pending.checkpoint?.chunks ?? []),
                ...sessionEnv(job),
                // The supervisor lays its control endpoint and token over this one step only.
                RESTORE_FEED: '1',
            },
            timeoutMs: RESTORE_DEADLINE_MS,
        }),
        options.signal
    );
    const verdict = verdictOf(job, result);
    if (
        verdict.ok === false &&
        verdict.absent === true &&
        pending.held !== undefined &&
        job.taskGeneration !== undefined
    ) {
        // The live volume is confirmed empty and an unschedulable one may hold the tree. Only the empty one goes;
        // the claim is handed back, and the next one, finding no live volume, adopts the held one with its mark
        // cleared (`planTaskVolume`). A delete that fails throws too: the empty one stays, nothing else is touched.
        await options.removeOlder([job.taskGeneration]);
        throw new Error(
            `job ${job.id}: task volume generation ${job.taskGeneration} holds no tree; generation ${pending.held} ` +
                'may, and is adopted again by the next claim'
        );
    }
    if (!verdict.ok) return refusalOf(verdict);
    pending.restored = true;
    // Durable before destructive: only now may the volume it replaces go. A delete that fails leaves an
    // older generation the next claim sees beside the current one and removes then.
    await options.removeOlder(pending.older).catch(() => undefined);
    return { ok: true, reason: null };
}
