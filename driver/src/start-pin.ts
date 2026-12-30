import type { BoardJob } from './board/board.js';
import { claimContinuesSession } from './claim.js';

/**
 * The commit a thread is pinned to, and what each claim of a pinned thread does with the tree (docs/agents.md). A
 * read-only thread stays on one commit for its whole life: the one its root recorded before the first agent started.
 * No recorded commit therefore proves that no agent of the thread ever started; a recorded one proves neither a
 * checkout nor a start. A writable thread is as it was: only a replay is given a commit.
 */

type Pinned = Pick<BoardJob, 'access' | 'startRevision' | 'replayStartRevision' | 'followUp' | 'resumeSessionId'>;

export const isReadOnly = (job: Pick<BoardJob, 'access'>): boolean => job.access === 'read';

/** The commit a starting sync of this claim creates an absent tree at; undefined when none is known. */
export const startPin = (job: Pick<Pinned, 'access' | 'startRevision' | 'replayStartRevision'>): string | undefined =>
    isReadOnly(job) ? (job.replayStartRevision ?? job.startRevision) : job.replayStartRevision;

/** Whether this claim is owed the tree an earlier run left: on the volume, or from the thread's checkpoint. */
export const continuesTree = (job: Pinned & BoardJob): boolean =>
    isReadOnly(job)
        ? job.resumeSessionId !== null || (job.followUp && startPin(job) !== undefined)
        : claimContinuesSession(job);

/** Whether the sync must find the tree there: a session cannot continue over a tree it never saw. */
export const needsTree = (job: Pinned & BoardJob): boolean =>
    isReadOnly(job) ? job.resumeSessionId !== null : claimContinuesSession(job);

/** Whether a tree that is confirmed nowhere may be created anew at the pin: only where no session continues over it. */
export const mayStartAtPin = (job: Pinned & BoardJob): boolean =>
    isReadOnly(job) && job.resumeSessionId === null && startPin(job) !== undefined;

/**
 * A read-only claim that names a repository and a session but no commit: the board's record contradicts itself. A claim
 * with no repository (a coordinator's subtask) never records a commit, so it continues its session without one.
 */
export const contradictsRecord = (job: Pinned & Pick<BoardJob, 'repo'>): boolean =>
    isReadOnly(job) && Boolean(job.repo) && job.resumeSessionId !== null && startPin(job) === undefined;
