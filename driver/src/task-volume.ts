import { createHash } from 'node:crypto';
import type { DriverConfig } from './config.js';
import { containerScript } from './container-scripts.js';

/**
 * The task volume: one volume per task thread, named by the thread's root job id, mounted
 * at one fixed path in every container of the attempt's group. The checkout, the agent's session
 * state, the caches and the review roots all live in it; no member, no other task and no shared claim
 * is reachable through it. Both executors name it identically (a docker named volume, a kubernetes
 * PVC), and no attempt ever deletes it: only the reaper may (a later slice).
 */

/** Where every container of a task group mounts the task volume. */
export const TASK_MOUNT = '/task';

/** Where the supervisor's checkpoint script writes its parts on the task volume; git-ignored with `.factory/`. */
export const CHECKPOINT_DIR = `${TASK_MOUNT}/.factory/checkpoint`;

/** The pod volume and the mount name of the task volume. */
export const TASK_VOLUME = 'task';

/**
 * A uuid, asserted before it names a volume, a checkout directory or a branch segment. The one home
 * for this pattern: every other file that needs one imports it from here (`publish.ts` re-exports it).
 */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The name prefix of every task volume, and the admission rule's anchor (charts/factory/templates/driver-admission.yaml). */
export const TASK_VOLUME_PREFIX = 'factory-task-';

/** The generation of a thread's first volume; a restore replaces it with the next generation (`task-restore.ts`). */
export const FIRST_GENERATION = 1;

/** The labels a task volume carries, on kubernetes PVCs and docker volumes alike. */
export const TASK_ROOT_LABEL = 'factory.task-root';
export const TASK_GENERATION_LABEL = 'factory.task-generation';
export const TASK_ORG_LABEL = 'factory.task-org';
export const TASK_CLAIM_SEQ_LABEL = 'factory.task-claim-seq';
/** The board a volume was made for (`boardIdentity`): the reaper deletes only volumes carrying its own, never another board's on a shared daemon. */
export const TASK_BOARD_LABEL = 'factory.task-board';
/** Set on a PVC no pod could be scheduled onto (kubernetes only): the volume lookup never adopts it again. */
export const TASK_UNSCHEDULABLE_LABEL = 'factory.task-unschedulable';
/**
 * Set on a PVC by the claim that adopts it (kubernetes only), to that claim's job and sequence: the patch moves the
 * claim's `resourceVersion`, which the reaper's delete names as a precondition, so a volume adopted after the
 * reaper listed it is refused.
 */
export const TASK_ADOPTED_BY_ANNOTATION = 'factory.task-adopted-by';

/** The job fields a task volume is derived from. */
export interface TaskVolumeJob extends SourceVolumeJob {
    id: string;
    rootJobId?: string | null;
    claimSeq?: number;
    workspacePath?: string | null;
    /**
     * The generation of the thread's volume THIS attempt runs on, set by the driver once the claim has
     * found, adopted or created it (never read off the wire); absent before then, which names the first.
     */
    taskGeneration?: number | undefined;
}

/** The thread root, asserted: the one id that names the thread's volume. */
export function taskRootOf(job: Pick<TaskVolumeJob, 'id' | 'rootJobId'>): string {
    const root = job.rootJobId ?? job.id;
    if (!UUID.test(root)) {
        throw new Error(`refusing to run job ${job.id}: a thread root id that is not a uuid: ${root}`);
    }
    return root.toLowerCase();
}

/**
 * Where the task's input files (the user's attachments) are written: beside the transcripts, on the task volume and
 * outside the checkout, so no publish ever stages them. One directory per thread.
 */
export function attachmentsDir(job: Pick<TaskVolumeJob, 'id' | 'rootJobId'>): string {
    return `${TASK_MOUNT}/.factory/attachments/${taskRootOf(job)}`;
}

/**
 * Where the pinned org and workspace skills are installed: a base directory the claude CLI is given with
 * `--add-dir`, which reads `<base>/.claude/skills/<name>/`, and the same skills directory opencode reads through
 * `skills.paths`. On the task volume, outside the checkout, root-owned 0755/0644, so the tool uid reads the bundle
 * files and never changes them. One per thread; never under `/etc/claude-code`.
 */
export const SKILLS_ROOT = `${TASK_MOUNT}/.factory/skills-root`;
export const SKILLS_DIR = `${SKILLS_ROOT}/.claude/skills`;

/** `factory-task-<root uuid>-<generation>`, the name of the thread's volume. */
export function taskVolumeName(
    job: Pick<TaskVolumeJob, 'id' | 'rootJobId' | 'taskGeneration'>,
    generation = job.taskGeneration ?? FIRST_GENERATION
): string {
    if (!Number.isSafeInteger(generation) || generation < 1) {
        throw new Error(`refusing to name a task volume for generation ${generation}`);
    }
    return `${TASK_VOLUME_PREFIX}${taskRootOf(job)}-${generation}`;
}

const BOARD_IDENTITY_LENGTH = 16;

/** This driver's board, stable across restarts: a digest of `JOB_BOARD_URL`, so boards on one daemon need distinct URLs. */
export const boardIdentity = (config: Pick<DriverConfig, 'boardUrl'>): string =>
    createHash('sha256').update(config.boardUrl).digest('hex').slice(0, BOARD_IDENTITY_LENGTH);

/** The labels the volume is created with; the org is only a label, so a shape it cannot take is left off. */
export function taskVolumeLabels(
    job: TaskVolumeJob,
    board: string,
    generation = job.taskGeneration ?? FIRST_GENERATION
): Record<string, string> {
    const org = job.workspacePath?.split('/')[0];
    return {
        [TASK_ROOT_LABEL]: taskRootOf(job),
        [TASK_GENERATION_LABEL]: String(generation),
        [TASK_BOARD_LABEL]: board,
        ...(org && /^[a-z0-9][a-z0-9_-]{0,38}$/i.test(org) ? { [TASK_ORG_LABEL]: org } : {}),
        ...(job.claimSeq !== undefined ? { [TASK_CLAIM_SEQ_LABEL]: String(job.claimSeq) } : {}),
    };
}

/** The PersistentVolumeClaim of a thread's task volume: no ownerReferences, so nothing garbage-collects it. */
export function taskVolumeSpec(
    config: Pick<DriverConfig, 'taskVolume' | 'k8sRelease' | 'boardUrl'>,
    job: TaskVolumeJob
): {
    apiVersion: 'v1';
    kind: 'PersistentVolumeClaim';
    metadata: { name: string; labels: Record<string, string>; annotations?: Record<string, string> };
    spec: {
        accessModes: string[];
        resources: { requests: { storage: string } };
        storageClassName?: string;
    };
} {
    const { storageClass, accessMode, size } = config.taskVolume;
    return {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: {
            name: taskVolumeName(job),
            // The label every runner Job carries (releaseLabel in k8s-podspec.ts), so one release's cleanup finds its claims.
            labels: {
                ...taskVolumeLabels(job, boardIdentity(config)),
                ...(config.k8sRelease ? { 'app.kubernetes.io/instance': config.k8sRelease } : {}),
            },
            ...(job.sourceVolume?.identity ? { annotations: sourceMark(job) } : {}),
        },
        spec: {
            accessModes: [accessMode],
            resources: { requests: { storage: size } },
            ...(storageClass ? { storageClassName: storageClass } : {}),
        },
    };
}

/** The pod volume that serves the task volume to a group's containers. */
export const taskPodVolume = (job: Pick<TaskVolumeJob, 'id' | 'rootJobId' | 'taskGeneration'>) => ({
    name: TASK_VOLUME,
    persistentVolumeClaim: { claimName: taskVolumeName(job) },
});

/** The `--mount` argv of the task volume for a docker container; `subPath` narrows it (the reviewer's home). */
export const taskMountArgs = (
    job: Pick<TaskVolumeJob, 'id' | 'rootJobId' | 'taskGeneration'>,
    options: { readOnly?: boolean; subPath?: string; target?: string } = {}
): string[] => [
    '--mount',
    `type=volume,src=${taskVolumeName(job)},volume-nocopy` +
        `${options.subPath ? `,volume-subpath=${options.subPath}` : ''}` +
        `,target=${options.target ?? TASK_MOUNT}${options.readOnly ? ',readonly' : ''}`,
];

/** Where a subtask's agent container mounts its source: the volume of the thread it was asked to read, read-only. */
export const SOURCE_MOUNT = '/source';

/** The pod volume and the mount name of a subtask's source volume. */
export const SOURCE_VOLUME = 'source';

/** The job fields a source mount is derived from: the volume the driver resolved, never one named off the wire. */
export interface SourceVolumeJob {
    sourceVolume?: {
        rootJobId: string;
        recorded?: string | null;
        volume?: string;
        identity?: string;
        stale?: number[];
        beside?: boolean;
    };
}

/**
 * What a subtask's own volume is created with (a docker label, a PVC annotation: an identity is no label value on
 * kubernetes): the identity of the source volume it began on, so a later claim compares it with the source it finds.
 * A replaced source is another set of files: scratch stamped with another identity belongs to the old source, and a claim
 * that carries the new identity neither mounts it nor counts it as live (`staleOf`).
 */
export const TASK_SOURCE_LABEL = 'factory.task-source';

/** Whether a scratch volume stamped `began` belongs to another source than the claim's: an unstamped one is no evidence. */
export const staleOf = (job: SourceVolumeJob, began: unknown): boolean =>
    job.sourceVolume?.identity !== undefined && typeof began === 'string' && began !== job.sourceVolume.identity;

/** The source mark a new own volume carries: nothing for a run that is no subtask. */
export const sourceMark = (job: SourceVolumeJob): Record<string, string> =>
    job.sourceVolume?.identity ? { [TASK_SOURCE_LABEL]: job.sourceVolume.identity } : {};

/**
 * Names one volume across executors: the thread's root, the volume's creation instant and its generation label.
 * Docker volumes have no uid; their creation time changes with every replacement.
 */
export const sourceIdentityOf = (root: string, createdAt: string, labels: Record<string, unknown>): string =>
    `${root}@${createdAt}#${String(labels[TASK_GENERATION_LABEL] ?? '')}`;

/**
 * The source volume's name, resolved by the executor before any container is made. A claim with a source and no
 * resolved volume throws: `--mount type=volume` would create a missing volume empty, and the agent would read it.
 */
export function sourceVolumeNameOf(job: SourceVolumeJob): string | null {
    if (job.sourceVolume === undefined) return null;
    if (!job.sourceVolume.volume) {
        throw new Error(`refusing to mount the source of thread ${job.sourceVolume.rootJobId}: no volume resolved`);
    }
    return job.sourceVolume.volume;
}

/** The `--mount` argv of a subtask's source volume for the agent's docker container: read-only, none for a run without one. */
export function sourceMountArgs(job: SourceVolumeJob): string[] {
    const name = sourceVolumeNameOf(job);
    return name === null ? [] : ['--mount', `type=volume,src=${name},volume-nocopy,target=${SOURCE_MOUNT},readonly`];
}

/** The task volume's directory prepared before a subPath mount names it: see scripts/task-init.sh. */
export const taskInitScript = containerScript('task-init.sh');

/**
 * The generation a volume name carries for the thread `root`, or null when the name is not one of that
 * thread's volumes. A listing is read through it, so a name it cannot read is never adopted.
 */
export function generationOfName(root: string, name: string): number | null {
    const prefix = `${TASK_VOLUME_PREFIX}${root.toLowerCase()}-`;
    const digits = name.startsWith(prefix) ? name.slice(prefix.length) : '';
    return /^[1-9][0-9]{0,8}$/.test(digits) ? Number(digits) : null;
}
