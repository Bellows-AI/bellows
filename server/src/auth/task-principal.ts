/** The attempt behind a task principal: `coordinator` has no repository; `task` has one and may start subtasks only (204). */
export interface TaskPrincipal {
    jobId: string;
    rootJobId: string;
    claimSeq: number;
    kind: 'coordinator' | 'task';
    /**
     * The organization's delegation setting as of the call's admission, from the same lookup as the token: only a
     * repository-free task is judged by it (`refuseDelegationOff`), and never a second read when it writes.
     */
    delegation: boolean;
}
