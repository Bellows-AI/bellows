import type { BoardJob } from '../board/board.js';
import type { DriverConfig } from '../config.js';
import { StartupRefused } from '../startup-cause.js';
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

/**
 * Resolves the volume a subtask reads and records it on the claim: its name and its identity (creation time and
 * root label), never a volume made empty by a mount. Run before the group is created and again right before the
 * agent's container is, so a source replaced in between is seen. Every answer that is not a confirmed, labelled
 * volume of this board's thread is a transient startup refusal: the claim is handed back and nothing is created,
 * mounted or deleted on an unconfirmed read. A source whose identity is no longer the one this claim saw is
 * refused too, because the files the subtask began on are gone.
 */
export async function resolveSourceVolume(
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
    const exec: ExecDocker = (args) => deps.execDocker(args, signal ? { signal } : undefined);
    const sourceJob = { id: root, rootJobId: root } as BoardJob;
    let listing: Awaited<ReturnType<typeof listTaskVolumes>>;
    try {
        listing = await listTaskVolumes(deps.execDocker, sourceJob, signal);
    } catch (e) {
        return refuse(`could not be listed: ${(e as Error).message}`);
    }
    // The newest generation by name, labelled or not: an older one holds older files, so a newest that is not a
    // labelled volume (a mount made it empty) is a refusal to try again, never a fall-back.
    if (listing.highest === 0) return refuse('is not there');
    if (!listing.live.includes(listing.highest))
        return refuse(`generation ${listing.highest} is not a labelled volume`);
    const name = taskVolumeName(sourceJob, listing.highest);
    const read = await readDocker(exec, ['volume', 'inspect', '--format', '{{json .}}', name], `the volume ${name}`, {
        parse: inspected,
        absentOn: ['volume'],
    });
    if (read.kind === 'absent') return refuse('is gone');
    if (read.kind !== 'value') return refuse(`could not be read: ${read.reason}`);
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
