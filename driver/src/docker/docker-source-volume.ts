import type { BoardJob } from '../board/board.js';
import type { DriverConfig } from '../config.js';
import { abortableSleep, anyOf, pollFor, type Sleep, timeLeft } from '../poll.js';
import { GROUP_WATCH_READ_MS } from '../group-watch.js';
import { type SourceWatch, SourceWaitExpired } from '../runner.js';
import { lookBudgetMs, spendLookMs } from '../source-wait.js';
import { SOURCE_GONE_REASON, StartupRefused } from '../startup-cause.js';
import { TASK_BOARD_LABEL, TASK_ROOT_LABEL, boardIdentity, sourceIdentityOf, taskVolumeName } from '../task-volume.js';
import { type ExecDocker, readDocker } from './docker-runner-support.js';
import { listTaskVolumes } from './docker-task-volume.js';

/** A source volume as `volume inspect` answers it: its name, creation time and labels; anything else is no answer. */
const inspected = (stdout: string): { name: string; createdAt: string; labels: Record<string, unknown> } | null => {
    try {
        const value: unknown = JSON.parse(stdout);
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
        const { Name, CreatedAt, Labels } = value as Record<string, unknown>;
        const labels = Labels ?? {};
        if (typeof Name !== 'string' || typeof CreatedAt !== 'string' || !CreatedAt) return null;
        if (typeof labels !== 'object' || Array.isArray(labels)) return null;
        return { name: Name, createdAt: CreatedAt, labels: labels as Record<string, unknown> };
    } catch {
        return null;
    }
};

/** How long a subtask waits for a usable source, every read and pause included: as long as the thread fence waits. */
export const SOURCE_WAIT_MS = 300_000;
const SOURCE_POLL_MS = 2_000;

/** The source cannot be used yet: a read to be repeated until `SOURCE_WAIT_MS` ends, never a verdict. */
class SourceNotReady extends Error {}

/** A confirmed listing found no generation of the source: still a wait, but the one that ends it for good if it is the last. */
class SourceAbsent extends SourceNotReady {}

/**
 * Resolves the volume a subtask reads and records it on the claim: its name and its identity (creation time and
 * root label), never a volume made empty by a mount. Run before the group is created and again right before the
 * agent's container is, so a source replaced in between is seen. Every answer that is not a confirmed, labelled
 * volume of this board's thread is a transient startup refusal: the claim is handed back and nothing is created,
 * mounted or deleted on an unconfirmed read. A source whose identity is no longer the one this claim saw is
 * refused too, because the files the subtask began on are gone.
 */
async function resolveOnce(
    deps: { config: DriverConfig; execDocker: ExecDocker },
    job: BoardJob,
    signal?: AbortSignal
): Promise<void> {
    const source = job.sourceVolume;
    if (source === undefined) return;
    const root = source.rootJobId;
    const refuse = (why: string): never => {
        throw new StartupRefused(`the source volume of thread ${root} ${why}; nothing was mounted`, 'transient');
    };
    const notReady = (why: string): never => {
        throw new SourceNotReady(`the source volume of thread ${root} ${why}`);
    };
    const exec: ExecDocker = (args) => deps.execDocker(args, signal ? { signal } : undefined);
    const sourceJob = { id: root, rootJobId: root } as BoardJob;
    let listing: Awaited<ReturnType<typeof listTaskVolumes>>;
    try {
        listing = await listTaskVolumes(deps.execDocker, sourceJob, signal);
    } catch (e) {
        return notReady(`could not be listed: ${(e as Error).message}`);
    }
    // The newest generation by name, labelled or not: an older one holds older files, so a newest that is not a
    // labelled volume (a mount made it empty) is a refusal to try again, never a fall-back.
    if (listing.highest === 0) throw new SourceAbsent(`the source volume of thread ${root} is not there`);
    if (!listing.live.includes(listing.highest))
        return notReady(`generation ${listing.highest} is not a labelled volume`);
    const name = taskVolumeName(sourceJob, listing.highest);
    const read = await readDocker(exec, ['volume', 'inspect', '--format', '{{json .}}', name], `the volume ${name}`, {
        parse: inspected,
        absentOn: ['volume'],
    });
    if (read.kind === 'absent') return notReady('is gone');
    if (read.kind !== 'value') return notReady(`could not be read: ${read.reason}`);
    const { labels, createdAt } = read.value;
    if (labels[TASK_ROOT_LABEL] !== root) return refuse('is not labelled as that thread’s volume');
    if (labels[TASK_BOARD_LABEL] !== boardIdentity(deps.config)) return refuse('belongs to another board');
    const identity = sourceIdentityOf(root, createdAt, labels);
    if (source.identity !== undefined && source.identity !== identity) {
        return refuse('was replaced while this run was starting');
    }
    source.volume = name;
    source.identity = identity;
}

/**
 * Resolves the volume a subtask reads (`resolveOnce`), waiting for it: one absolute deadline, `SOURCE_WAIT_MS`, covers
 * every read and pause, and a source that is not usable at its end is a blocked interruption (`SourceWaitExpired`).
 * Only what a pause can mend waits; a source of another board and one replaced within this start are refused at once.
 */
export async function resolveSourceVolume(
    deps: { config: DriverConfig; execDocker: ExecDocker; sleep?: Sleep; sourceWaitMs?: number },
    job: BoardJob,
    signal?: AbortSignal
): Promise<void> {
    if (job.sourceVolume === undefined) return;
    // One limit for every look of this attempt: what an earlier look spent is gone, and time spent elsewhere (a sync between
    // two looks) is not counted. A later look still gets the time of one read (`lookBudgetMs`), so a look right before the
    // group is made sees a replacement however long the first one waited.
    const source = job.sourceVolume;
    const ms = lookBudgetMs(source, deps.sourceWaitMs ?? SOURCE_WAIT_MS);
    const lookStarted = Date.now();
    let last = 'was not read';
    let absent = false;
    let found: true | undefined;
    try {
        found = await pollFor(
            { ms, everyMs: SOURCE_POLL_MS, sleep: deps.sleep ?? abortableSleep, ...(signal ? { signal } : {}) },
            async (deadline) => {
                try {
                    // Every read ends by the one deadline, whatever the daemon does.
                    await resolveOnce(deps, job, anyOf(signal, AbortSignal.timeout(timeLeft(deadline))));
                    return true;
                } catch (e) {
                    if (!(e instanceof SourceNotReady)) throw e;
                    last = e.message;
                    absent = e instanceof SourceAbsent;
                }
            }
        );
    } finally {
        spendLookMs(source, Date.now() - lookStarted);
    }
    if (found) return;
    // The files are gone only when the last read, at the end of the wait, confirmed it (see the kubernetes counterpart).
    if (absent) throw new StartupRefused(`${SOURCE_GONE_REASON}: ${last}; waited ${ms}ms`, 'config');
    throw new SourceWaitExpired(`${last}; waited ${ms}ms`);
}

/**
 * Whether the source a running subtask reads was replaced (`Runner.sourceMoved`): the newest generation's identity (its
 * creation time and label) differs from the one the run began on, by a confirmed read only. Any read that failed, timed
 * out or proved nothing answers `unread`, and so does a claim that knows no identity to compare with.
 */
export async function dockerSourceMoved(
    deps: { config: DriverConfig; execDocker: ExecDocker },
    job: BoardJob,
    signal: AbortSignal
): Promise<SourceWatch> {
    const source = job.sourceVolume;
    if (source === undefined) return 'same';
    const began = source.identity ?? source.recorded ?? null;
    if (began === null) return 'unread';
    const probe = { id: source.rootJobId, sourceVolume: { rootJobId: source.rootJobId } } as BoardJob;
    try {
        await resolveOnce(deps, probe, anyOf(signal, AbortSignal.timeout(GROUP_WATCH_READ_MS)));
    } catch {
        return 'unread';
    }
    return probe.sourceVolume?.identity === began ? 'same' : 'moved';
}
