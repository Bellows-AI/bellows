/**
 * The start-commit write: the commit a root task's first starting sync stood on and its base, recorded on
 * the board under the lease. Split out of `board.ts` for its line budget; `createBoard` is the only
 * importer. It never throws: a write the board did not take is `lost` or `rejected`, and the run goes on.
 */

import type { BoardJob } from './board.js';
import { leasedWriter, type Post } from './board-lease-write.js';

export interface StartRevisionBoard {
    /**
     * Records the start commit and base of the root's first starting claim under the lease. Never throws:
     * `lost` when the lease is not this attempt's, `rejected` for anything else the board did not take.
     */
    startRevision(
        job: BoardJob,
        revisions: { head: string; base: string },
        signal?: AbortSignal
    ): Promise<'ok' | 'lost' | 'rejected'>;
}

export function startRevisionCalls(post: Post): StartRevisionBoard {
    // This write has no conflict code of its own: any 409 is a lost lease.
    const leased = leasedWriter(post, '');
    return {
        async startRevision(job, revisions, signal) {
            return leased(`/api/jobs/${job.id}/start-revision`, job, revisions, signal);
        },
    };
}
