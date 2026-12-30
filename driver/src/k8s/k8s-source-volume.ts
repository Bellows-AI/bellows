import type { BoardJob } from '../board/board.js';
import { SourceWaitExpired } from '../runner.js';
import { pollFor } from '../poll.js';
import { lookBudgetMs, spendLookMs } from '../source-wait.js';
import { SOURCE_GONE_REASON, StartupRefused } from '../startup-cause.js';
import { THREAD_LABEL } from '../labels.js';
import {
    TASK_BOARD_LABEL,
    TASK_ROOT_LABEL,
    TASK_UNSCHEDULABLE_LABEL,
    boardIdentity,
    generationOfName,
    taskVolumeName,
} from '../task-volume.js';
import { readTypedList } from './k8s-poll.js';
import { boundedBy, isRecord, withSignal } from './k8s-transport.js';
import type { K8sDeps } from './k8s-transport.js';
import { taskVolumesPath } from './k8s-task-volume.js';

/** How long a subtask waits for a usable source, every read and pause included: as long as the thread fence waits. */
export const SOURCE_WAIT_MS = 300_000;
const SOURCE_POLL_MS = 2_000;

/** The source cannot be used yet: a read to be repeated until `SOURCE_WAIT_MS` ends, never a verdict. */
class SourceNotReady extends Error {}

/** A confirmed read found no generation of the source: still a wait, but the one that ends it for good if it is the last. */
class SourceAbsent extends SourceNotReady {}

/** The access mode that admits one pod only: a source on it cannot be mounted beside its own thread's pod. */
export const ONE_POD_MODE = 'ReadWriteOncePod';

interface ListedSource {
    generation: number;
    terminating: boolean;
    unschedulable: boolean;
    uid: string | null;
    board: string | null;
    modes: string[];
}

/** One claim of the listing as a source candidate, or null for an entry that is not one of the thread's claims. */
function listedSource(root: string, value: unknown): ListedSource | null {
    if (!isRecord(value) || !isRecord(value.metadata)) return null;
    const { name, labels, deletionTimestamp, uid } = value.metadata;
    if (typeof name !== 'string' || !isRecord(labels) || labels[TASK_ROOT_LABEL] !== root) return null;
    const generation = generationOfName(root, name);
    const modes = isRecord(value.spec) && Array.isArray(value.spec.accessModes) ? value.spec.accessModes : null;
    if (generation === null || modes === null || !modes.every((mode) => typeof mode === 'string')) return null;
    return {
        generation,
        terminating: deletionTimestamp !== undefined,
        unschedulable: labels[TASK_UNSCHEDULABLE_LABEL] === 'true',
        uid: typeof uid === 'string' && uid ? uid : null,
        board: typeof labels[TASK_BOARD_LABEL] === 'string' ? labels[TASK_BOARD_LABEL] : null,
        modes: modes as string[],
    };
}

/** The thread's claims as one confirmed list, or the reason it is no answer. */
export function listSourceClaims(deps: K8sDeps, root: string) {
    const path = `${taskVolumesPath(deps.config.k8sNamespace)}?labelSelector=${encodeURIComponent(`${TASK_ROOT_LABEL}=${root}`)}`;
    return readTypedList(deps, path, `listing the source volumes of thread ${root}`, {
        entry: (value) => listedSource(root, value),
    });
}

/**
 * Resolves the claim a subtask reads and records it on the job: its name and its identity (the claim's uid, which a
 * replacement changes). Run before the Job is made, after every wait. Only a listing the apiserver answered counts,
 * and every answer that is not a confirmed claim of this board's source thread is a transient startup refusal, so
 * nothing is created or deleted on an unconfirmed read. A claim whose only access mode is `ReadWriteOncePod`
 * refuses with a `config` cause naming the mode: no retry makes a second pod mountable.
 */
async function resolveOnce(deps: K8sDeps, job: BoardJob): Promise<void> {
    const source = job.sourceVolume;
    if (source === undefined) return;
    const root = source.rootJobId;
    const refuse = (why: string, cause: 'transient' | 'config' = 'transient'): never => {
        throw new StartupRefused(`the source volume of thread ${root} ${why}; nothing was mounted`, cause);
    };
    const notReady = (why: string): never => {
        throw new SourceNotReady(`the source volume of thread ${root} ${why}`);
    };
    const read = await listSourceClaims(deps, root);
    if (read.kind !== 'value') return notReady(`could not be listed: ${read.reason}`);
    // The newest generation of every claim listed, usable or not: an older one holds older files, so a newest that
    // cannot be used (being deleted, marked unschedulable) is a refusal to try again, never a fall-back.
    const [chosen] = [...read.value].sort((a, b) => b.generation - a.generation);
    if (!chosen) throw new SourceAbsent(`the source volume of thread ${root} is not there`);
    if (chosen.terminating) return notReady(`generation ${chosen.generation} is being deleted`);
    if (chosen.unschedulable) return notReady(`generation ${chosen.generation} is marked unschedulable`);
    if (chosen.uid === null) return notReady('was listed without an identity');
    if (chosen.board !== boardIdentity(deps.config)) return refuse('belongs to another board');
    if (chosen.modes.includes(ONE_POD_MODE) && !chosen.modes.includes('ReadWriteOnce')) {
        return refuse(
            `has the access mode ${ONE_POD_MODE}, which admits one pod: a subtask cannot read it beside its task`,
            'config'
        );
    }
    const identity = `${root}@${chosen.uid}`;
    if (source.identity !== undefined && source.identity !== identity) {
        return refuse('was replaced while this run was starting');
    }
    // Only a confirmed list of the thread's pods says whether there is one to stand beside; a list that failed is no
    // answer, and waits like every other read (`SOURCE_WAIT_MS`).
    const pods = await listSourcePods(deps, root);
    if (pods === null) return notReady('has no readable list of its pods');
    source.volume = taskVolumeName({ id: root, rootJobId: root }, chosen.generation);
    source.identity = identity;
    source.beside = pods.some((pod) => pod.live);
}

/** One pod of the source's thread: whether it is live (not ending) and the node it was assigned to, when it was. */
export interface SourcePod {
    live: boolean;
    node: string | null;
}

const NOT_LIVE_PHASES = ['Succeeded', 'Failed'];

export const sourcePodOf = (value: unknown): SourcePod | null => {
    if (!isRecord(value) || !isRecord(value.metadata) || typeof value.metadata.name !== 'string') return null;
    const { deletionTimestamp } = value.metadata;
    const spec = isRecord(value.spec) ? value.spec : {};
    const status = isRecord(value.status) ? value.status : {};
    if (deletionTimestamp !== undefined && typeof deletionTimestamp !== 'string') return null;
    if (spec.nodeName !== undefined && typeof spec.nodeName !== 'string') return null;
    if (status.phase !== undefined && typeof status.phase !== 'string') return null;
    return {
        live: deletionTimestamp === undefined && !NOT_LIVE_PHASES.includes(status.phase as string),
        node: typeof spec.nodeName === 'string' && spec.nodeName ? spec.nodeName : null,
    };
};

/** The pods of a thread as one confirmed list; null for a read that failed, timed out or was malformed: no answer. */
export async function listSourcePods(deps: K8sDeps, root: string): Promise<SourcePod[] | null> {
    const selector = encodeURIComponent(`${THREAD_LABEL}=${root}`);
    const path = `/api/v1/namespaces/${deps.config.k8sNamespace}/pods?labelSelector=${selector}`;
    const read = await readTypedList(deps, path, `listing the pods of source thread ${root}`, { entry: sourcePodOf });
    return read.kind === 'value' ? read.value : null;
}

/**
 * Resolves the claim a subtask reads (`resolveOnce`), waiting for it: one absolute deadline, `SOURCE_WAIT_MS`, covers
 * every read and pause, and a source that is not usable at its end is a blocked interruption (`SourceWaitExpired`).
 * Only what a pause can mend waits; a source of another board, one replaced within this start, and an access mode that
 * admits one pod are refused at once.
 */
export async function resolveSourceVolume(deps: K8sDeps, job: BoardJob, signal?: AbortSignal): Promise<void> {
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
            { ms, everyMs: SOURCE_POLL_MS, sleep: deps.sleep, ...(signal ? { signal } : {}) },
            async (deadline) => {
                try {
                    await resolveOnce(withSignal(boundedBy(deps, deadline), signal), job);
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
    // The files are gone only when the last read, at the end of the wait, confirmed it: a pause mends a source that is being
    // replaced, a failed read proves nothing, and a person's follow-up must not wait for ever on a volume the idle clean-up took.
    if (absent) throw new StartupRefused(`${SOURCE_GONE_REASON}: ${last}; waited ${ms}ms`, 'config');
    throw new SourceWaitExpired(`${last}; waited ${ms}ms`);
}
