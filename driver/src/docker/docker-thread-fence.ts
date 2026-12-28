import type { BoardJob } from '../board/board.js';
import { JOB_LABEL, THREAD_LABEL, threadOf } from '../labels.js';
import type { Sleep } from '../poll.js';
import { awaitThreadClear } from '../thread-fence.js';
import { boundedExec, CONTAINER_ID, type ExecDocker, readDocker, tabRows } from './docker-runner-support.js';

/** The states of a container that is over, and those of one that is not: one only `created` may still be started. */
const OVER: readonly string[] = ['exited', 'dead'];
const HOLDS: readonly string[] = ['created', 'running', 'paused', 'restarting', 'removing'];
const FORMAT = `{{.ID}}\t{{.State}}\t{{.Label "${JOB_LABEL}"}}`;
const FIELDS = 3;

const rowsOf = (stdout: string): string[][] | null => {
    const rows = tabRows(FIELDS, CONTAINER_ID)(stdout);
    return rows?.every(([, state = '', job]) => job && (OVER.includes(state) || HOLDS.includes(state))) ? rows : null;
};

/** `awaitThreadClear` over the daemon's containers: the thread's other jobs' that are not over. */
export function awaitVolumeFree(
    deps: { execDocker: ExecDocker; sleep: Sleep },
    job: BoardJob,
    signal: AbortSignal
): Promise<void> {
    const args = ['ps', '-a', '--filter', `label=${THREAD_LABEL}=${threadOf(job)}`, '--format', FORMAT];
    return awaitThreadClear(job, { sleep: deps.sleep, signal }, async (deadline) => {
        // A daemon that never answers ends with the wait, and with the attempt's kill.
        const bounded = boundedExec(deps.execDocker, { deadline, signal });
        const read = await readDocker(bounded, args, "listing the thread's containers", { parse: rowsOf });
        if (read.kind !== 'value') return null;
        return read.value
            .filter(([, state = '', owner]) => owner !== job.id && !OVER.includes(state))
            .map(([id]) => `container ${id}`);
    });
}
