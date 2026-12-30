/**
 * The start-commit write: the commit a thread's first starting sync stood on and its base, recorded on
 * the board under the lease. Split out of `board.ts` for its line budget; `createBoard` is the only
 * importer. Neither call ever throws. A writable task's write is best effort (`startRevision`); a read-only one's is
 * confirmed (`confirmStartRevision`), since every later run of its thread uses the commit the board holds.
 */

import type { BoardJob } from './board.js';
import { BAD_BODY_CODE } from '../http.js';
import { describeError } from '../log.js';
import { leasedWriter, type Post } from './board-lease-write.js';
import { sourceCalls, type SourceBoard } from './board-source.js';

const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * What the board said about a read-only thread's start commit. `stored` names the one it holds, whoever recorded it;
 * `refused` is its own answer to this body; anything it did not clearly say is `unconfirmed`, never a verdict.
 */
export type StartConfirmation =
    | { state: 'stored'; revision: string }
    | { state: 'lost' }
    | { state: 'refused' | 'unconfirmed'; reason: string };

type Revisions = { head: string; base: string };

/** The start-commit calls, and with them the two a subtask makes about its source's start state (`board-source.ts`). */
export interface StartRevisionBoard extends SourceBoard {
    /**
     * Records the start commit and base of the root's first starting claim under the lease. Never throws:
     * `lost` when the lease is not this attempt's, `rejected` for anything else the board did not take.
     */
    startRevision(job: BoardJob, revisions: Revisions, signal?: AbortSignal): Promise<'ok' | 'lost' | 'rejected'>;
    /** The same write from any row of a read-only thread, answered with the commit the thread's root holds after it. */
    confirmStartRevision(job: BoardJob, revisions: Revisions, signal?: AbortSignal): Promise<StartConfirmation>;
}

async function confirmationOf(response: Response): Promise<StartConfirmation> {
    if (response.status === HTTP_NOT_FOUND || response.status === HTTP_CONFLICT) return { state: 'lost' };
    const body = (await response.json().catch(() => null)) as { startRevision?: unknown; code?: unknown } | null;
    if (!response.ok) {
        // Only the board's refusal of the body itself is one of this commit: who the driver is, is not.
        const state = response.status === HTTP_BAD_REQUEST && body?.code === BAD_BODY_CODE ? 'refused' : 'unconfirmed';
        return { state, reason: `HTTP ${response.status} ${String(body?.code ?? '')}`.trim() };
    }
    const revision = body?.startRevision;
    return typeof revision === 'string' && FULL_SHA.test(revision)
        ? { state: 'stored', revision }
        : { state: 'unconfirmed', reason: 'the board answered no start commit' };
}

export function startRevisionCalls(post: Post): StartRevisionBoard {
    const source = sourceCalls(post);
    // This write has no conflict code of its own: any 409 is a lost lease.
    const leased = leasedWriter(post, '');
    const path = (job: BoardJob) => `/api/jobs/${job.id}/start-revision`;
    return {
        ...source,
        async startRevision(job, revisions, signal) {
            return leased(path(job), job, revisions, signal);
        },
        async confirmStartRevision(job, revisions, signal) {
            const allow = [HTTP_BAD_REQUEST];
            try {
                const write = { leaseToken: job.leaseToken, ...revisions };
                return await confirmationOf(await post(path(job), write, true, { signal, allow }));
            } catch (e) {
                return { state: 'unconfirmed', reason: describeError(e) };
            }
        },
    };
}
