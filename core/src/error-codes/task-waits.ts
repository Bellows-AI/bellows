/** Error codes of the durable waits (210); composed into ERROR_CODES by ../error-codes.ts. */
export const TASK_WAITS_ERROR_CODES = {
    BAD_WAIT: 'BAD_WAIT',
    WAIT_REQUEST_NOT_FIRST: 'WAIT_REQUEST_NOT_FIRST',
    WAIT_REQUEST_SUBTASK: 'WAIT_REQUEST_SUBTASK',
} as const;
