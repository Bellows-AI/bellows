/** Error codes of the typed results of requests (205); composed into ERROR_CODES by ../error-codes.ts. */
export const REQUEST_RESULTS_ERROR_CODES = {
    BAD_RESULT: 'BAD_RESULT',
    REQUEST_NOT_FOUND: 'REQUEST_NOT_FOUND',
    RESULT_NOT_SUBMITTABLE: 'RESULT_NOT_SUBMITTABLE',
    RESULT_SUBMIT_STOPPING: 'RESULT_SUBMIT_STOPPING',
    RESULT_TOO_LARGE: 'RESULT_TOO_LARGE',
} as const;
