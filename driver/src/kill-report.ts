import type { BoardJob } from './board/board.js';
import { logger } from './log.js';

/** Where an executor reports a hard kill that did not happen; the driver's log unless injected. */
export interface KillReporting {
    log?: ((message: string) => void) | undefined;
}

/**
 * Reports what a hard kill could not do. `what` is closed words: an executor's own reason spells object names
 * and command lines, which carry the attempt's lease token (docs/observability.md).
 */
export function reportKill({ log }: KillReporting, job: BoardJob, what: string): void {
    const line = `job ${job.id}: the hard kill ${what}`;
    if (log) log(line);
    else logger('driver').warn(line);
}
