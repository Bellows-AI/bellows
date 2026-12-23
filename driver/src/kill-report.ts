import type { BoardJob } from './board/board.js';
import { logger } from './log.js';

/** Where an executor reports what it could not end; the driver's log unless injected. */
export interface KillReporting {
    log?: ((message: string) => void) | undefined;
}

/**
 * Reports a runner that could not be ended, or a checkout claim that could not be given back. `what` is closed words: an executor's own reason spells object names
 * and command lines, which carry the attempt's lease token (docs/observability.md).
 */
export function reportKill({ log }: KillReporting, job: BoardJob, what: string): void {
    const line = `job ${job.id}: ${what}`;
    if (log) log(line);
    else logger('driver').warn(line);
}
