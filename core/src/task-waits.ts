/**
 * A durable wait for several requests (210, docs/orchestration.md): the limits the route and the tool share. A wait ends
 * when all of the requests it names are answered (`all`), when one is (`any`), or at its deadline.
 */
export const TASK_WAIT_ALL = 'all';
export const TASK_WAIT_ANY = 'any';
export const TASK_WAIT_MODES = [TASK_WAIT_ALL, TASK_WAIT_ANY] as const;
export type TaskWaitMode = (typeof TASK_WAIT_MODES)[number];

const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3_600;
const SECONDS_PER_DAY = 86_400;
const DAYS_MAX = 7;
const HOURS_DEFAULT = 24;

/** Requests one wait names. */
export const TASK_WAIT_MAX_REQUESTS = 50;
/** A wait lasts from a minute to seven days; a day when the caller names no time. */
export const TASK_WAIT_MIN_SECONDS = SECONDS_PER_MINUTE;
export const TASK_WAIT_MAX_SECONDS = DAYS_MAX * SECONDS_PER_DAY;
export const TASK_WAIT_DEFAULT_SECONDS = HOURS_DEFAULT * SECONDS_PER_HOUR;

/** One request of a wait, as the caller reads it: answered, with how its last run ended, or not answered yet. */
export interface TaskWaitAnswer {
    requestId: string;
    /** The task (thread root) the request ran in. */
    taskId: string | null;
    answered: boolean;
    status: 'succeeded' | 'failed' | 'dead' | 'stopped' | null;
    /** `removed`: the request's first run is confirmed gone, which counts as answered. */
    state: 'submitted' | 'none' | 'removed' | null;
}
