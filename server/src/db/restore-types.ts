/** The restore reads' shapes, apart from the `job-store-*` type modules to keep that file under its line budget. */

/** The root row's checkpoint pointer (078): which finalized `checkpoint` stream holds the thread's newest state. */
export interface CheckpointPointer {
    jobId: string;
    claimSeq: number;
    executor: string;
    session: string;
    truncated: boolean;
    cause: string | null;
    finalizedAt: Date;
    /** An attempt that may have run came after the one that stored it: the thread's volume may hold newer work. */
    superseded: boolean;
}

/** What a live lease may read of its own thread when the driver restores. */
export interface RestoreScope {
    root: string;
    /** Null when no checkpoint has ever finalized for the thread. */
    checkpoint: CheckpointPointer | null;
    /** Every row of the thread; `member` is the author the row's artifacts are filed under. */
    jobs: { id: string; member: string | null; claimSeq: number }[];
}

export type RestoreScopeResult = { result: 'ok'; scope: RestoreScope } | { result: 'missing' } | { result: 'lost' };
