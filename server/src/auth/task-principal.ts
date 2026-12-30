/** The attempt behind a task principal: `coordinator` has no repository; `task` has one and may start subtasks only (204). */
export interface TaskPrincipal {
    jobId: string;
    rootJobId: string;
    claimSeq: number;
    kind: 'coordinator' | 'task';
}
