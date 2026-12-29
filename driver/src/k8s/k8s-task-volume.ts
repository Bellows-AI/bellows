import type { BoardJob } from '../board/board.js';
import { readTypedList } from './k8s-poll.js';
import { optionalTimestamp } from './k8s-shapes.js';
import { expectOk, HTTP_CONFLICT, HTTP_NOT_FOUND, isRecord, readAnswer } from './k8s-transport.js';
import type { K8sDeps } from './k8s-transport.js';
import { StartupRefused } from '../startup-cause.js';
import { type VolumeListing, planTaskVolume } from '../task-restore.js';
import {
    TASK_ADOPTED_BY_ANNOTATION,
    TASK_ROOT_LABEL,
    TASK_SOURCE_LABEL,
    TASK_UNSCHEDULABLE_LABEL,
    generationOfName,
    taskRootOf,
    taskVolumeName,
    taskVolumeSpec,
} from '../task-volume.js';

/** The task volumes of a namespace. */
export const taskVolumesPath = (namespace: string): string => `/api/v1/namespaces/${namespace}/persistentvolumeclaims`;

/** One claim of a listing: its generation and whether it is being deleted (its name is taken, but it cannot be mounted). */
interface ListedVolume {
    generation: number;
    terminating: boolean;
    unschedulable: boolean;
}

/**
 * The thread's task volumes by its root label. Only a 200 whose items are all this
 * thread's claims counts, so an empty list is the one proof of absence; a refusal, a transport
 * failure and a malformed item throw, and nothing is created or restored on them.
 */
export async function listTaskVolumes(deps: K8sDeps, job: BoardJob): Promise<VolumeListing> {
    const root = taskRootOf(job);
    const path = `${taskVolumesPath(deps.config.k8sNamespace)}?labelSelector=${encodeURIComponent(`${TASK_ROOT_LABEL}=${root}`)}`;
    const entry = (value: unknown): ListedVolume | null => {
        if (!isRecord(value) || !isRecord(value.metadata)) return null;
        const { name, labels, deletionTimestamp } = value.metadata;
        if (typeof name !== 'string' || !isRecord(labels) || labels[TASK_ROOT_LABEL] !== root) return null;
        const generation = generationOfName(root, name);
        if (generation === null) return null;
        return {
            generation,
            terminating: deletionTimestamp !== undefined,
            unschedulable: labels[TASK_UNSCHEDULABLE_LABEL] === 'true',
        };
    };
    const read = await readTypedList(deps, path, `listing the task volumes of job ${job.id}`, { entry });
    if (read.kind !== 'value') {
        throw new Error(read.reason);
    }
    const mounted = read.value.filter((volume) => !volume.terminating);
    return {
        live: mounted.filter((volume) => !volume.unschedulable).map((volume) => volume.generation),
        highest: Math.max(0, ...read.value.map((volume) => volume.generation)),
        unschedulable: mounted.filter((volume) => volume.unschedulable).map((volume) => volume.generation),
    };
}

/**
 * Marks the attempt's task volume as one no pod can be scheduled onto (a node-affinity conflict): the
 * lookup skips it from now on, so the next claim restores into a new generation in a schedulable zone, or adopts
 * it again when no checkpoint is as new as its work.
 */
export async function markTaskVolumeUnschedulable(deps: K8sDeps, job: BoardJob): Promise<void> {
    const answer = await deps.request('PATCH', `${taskVolumesPath(deps.config.k8sNamespace)}/${taskVolumeName(job)}`, {
        metadata: { labels: { [TASK_UNSCHEDULABLE_LABEL]: 'true' } },
    });
    expectOk(answer, `marking the task volume of job ${job.id} unschedulable`);
}

/**
 * One merge patch adopting a claim: it stamps the adopting job and sequence, which moves the claim's
 * `resourceVersion` (the reaper's delete is conditional on it), and sets or clears the unschedulable label.
 * A patch the API server refuses throws, so the claim is handed back rather than run on an unmarked volume.
 * So does one it accepts on a claim already being deleted — the reaper's delete landed after the listing — and
 * an answer that does not show the claim: the next claim lists it terminating and takes the next generation.
 */
async function adoptTaskVolume(
    deps: K8sDeps,
    job: BoardJob,
    generation: number,
    label: { [TASK_UNSCHEDULABLE_LABEL]: null } | undefined
): Promise<void> {
    const what = `adopting the task volume of job ${job.id}${label ? ' and clearing its unschedulable mark' : ''}`;
    const claim = taskVolumeName(job, generation);
    const answer = await deps.request('PATCH', `${taskVolumesPath(deps.config.k8sNamespace)}/${claim}`, {
        metadata: {
            ...(label ? { labels: label } : {}),
            annotations: { [TASK_ADOPTED_BY_ANNOTATION]: `${job.id}.${job.claimSeq ?? 0}` },
        },
    });
    expectOk(answer, what);
    const read = readAnswer(answer, what, (value) => {
        if (!isRecord(value) || !isRecord(value.metadata) || value.metadata.name !== claim) return null;
        const { deletionTimestamp, annotations } = value.metadata;
        const began = isRecord(annotations) ? annotations[TASK_SOURCE_LABEL] : undefined;
        return optionalTimestamp(deletionTimestamp)
            ? {
                  terminating: typeof deletionTimestamp === 'string',
                  began: typeof began === 'string' ? began : undefined,
              }
            : null;
    });
    if (read.kind !== 'value') throw new Error(`${what} did not answer the volume`);
    if (read.value.terminating) throw new Error(`${what}: the volume is being deleted`);
    // A subtask's own volume remembers the source it began on: a source replaced since is other files.
    const { began } = read.value;
    if (job.sourceVolume?.identity !== undefined && began !== undefined && began !== job.sourceVolume.identity) {
        throw new StartupRefused(
            `the source volume of job ${job.id} is not the one its run began on (${began}); nothing was mounted`,
            'transient'
        );
    }
}

/**
 * The thread's task volume: the highest generation listed is adopted; one that is not there is
 * created on the thread's first attempt, or — for a claim that continues a session — as the next
 * generation, to be restored from the checkpoint (`planTaskVolume`). A create that answers 409 lost a
 * race to another creation of the same name: it is listed again and adopted. Every adoption stamps the claim
 * (`adoptTaskVolume`) before the pod is created. Nothing here deletes one.
 */
export async function ensureTaskVolume(deps: K8sDeps, job: BoardJob, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const { create, unlabel } = await planTaskVolume(deps.checkpoints, job, await listTaskVolumes(deps, job));
    if (unlabel !== undefined) {
        // Adopted again, with no checkpoint as new as its work: the next scheduling attempt decides if it still conflicts.
        await adoptTaskVolume(deps, job, unlabel, { [TASK_UNSCHEDULABLE_LABEL]: null });
        return;
    }
    const adopt = () => adoptTaskVolume(deps, job, job.taskGeneration!, undefined);
    if (!create) return adopt();
    // An attempt aborted while the listing was out creates nothing.
    signal?.throwIfAborted();
    const created = await deps.request(
        'POST',
        taskVolumesPath(deps.config.k8sNamespace),
        taskVolumeSpec(deps.config, job)
    );
    if (created.status === HTTP_CONFLICT && (await listTaskVolumes(deps, job)).live.includes(job.taskGeneration!))
        return adopt();
    expectOk(created, `creating the task volume of job ${job.id}`);
}

/** Deletes the thread's older generations once a restore has landed; a claim already gone is deleted. */
export async function removeTaskVolumes(deps: K8sDeps, job: BoardJob, generations: readonly number[]): Promise<void> {
    for (const generation of generations) {
        const answer = await deps.request(
            'DELETE',
            `${taskVolumesPath(deps.config.k8sNamespace)}/${taskVolumeName(job, generation)}`
        );
        if (answer.status !== HTTP_NOT_FOUND) expectOk(answer, `deleting the task volume generation ${generation}`);
    }
}
