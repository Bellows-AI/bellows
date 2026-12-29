import type { BoardJob } from '../board/board.js';
import { StartupRefused } from '../startup-cause.js';
import {
    TASK_BOARD_LABEL,
    TASK_ROOT_LABEL,
    TASK_UNSCHEDULABLE_LABEL,
    boardIdentity,
    generationOfName,
    taskVolumeName,
} from '../task-volume.js';
import { readTypedList } from './k8s-poll.js';
import { isRecord } from './k8s-transport.js';
import type { K8sDeps } from './k8s-transport.js';
import { taskVolumesPath } from './k8s-task-volume.js';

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

/**
 * Resolves the claim a subtask reads and records it on the job: its name and its identity (the claim's uid, which a
 * replacement changes). Run before the Job is made, after every wait. Only a listing the apiserver answered counts,
 * and every answer that is not a confirmed claim of this board's source thread is a transient startup refusal, so
 * nothing is created or deleted on an unconfirmed read. A claim whose only access mode is `ReadWriteOncePod`
 * refuses with a `config` cause naming the mode: no retry makes a second pod mountable.
 */
export async function resolveSourceVolume(deps: K8sDeps, job: BoardJob): Promise<void> {
    const source = job.sourceVolume;
    if (source === undefined) return;
    const root = source.rootJobId;
    const refuse = (why: string, cause: 'transient' | 'config' = 'transient'): never => {
        throw new StartupRefused(`the source volume of thread ${root} ${why}; nothing was mounted`, cause);
    };
    const path = `${taskVolumesPath(deps.config.k8sNamespace)}?labelSelector=${encodeURIComponent(`${TASK_ROOT_LABEL}=${root}`)}`;
    const read = await readTypedList(deps, path, `listing the source volumes of thread ${root}`, {
        entry: (value) => listedSource(root, value),
    });
    if (read.kind !== 'value') return refuse(`could not be listed: ${read.reason}`);
    // The newest generation of every claim listed, usable or not: an older one holds older files, so a newest that
    // cannot be used (being deleted, marked unschedulable) is a refusal to try again, never a fall-back.
    const [chosen] = [...read.value].sort((a, b) => b.generation - a.generation);
    if (!chosen) return refuse('is not there');
    if (chosen.terminating) return refuse(`generation ${chosen.generation} is being deleted`);
    if (chosen.unschedulable) return refuse(`generation ${chosen.generation} is marked unschedulable`);
    if (chosen.uid === null) return refuse('was listed without an identity');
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
    source.volume = taskVolumeName({ id: root, rootJobId: root }, chosen.generation);
    source.identity = identity;
}
