/** Error codes of the executors domain; composed into ERROR_CODES by ../error-codes.ts. */
export const EXECUTORS_ERROR_CODES = {
    BAD_EXECUTOR: 'BAD_EXECUTOR',
    BAD_EXECUTOR_NAME: 'BAD_EXECUTOR_NAME',
    BAD_EXECUTOR_ROUNDS: 'BAD_EXECUTOR_ROUNDS',
    BAD_EXECUTOR_TYPE: 'BAD_EXECUTOR_TYPE',
    BAD_EXECUTOR_SCOPE: 'BAD_EXECUTOR_SCOPE',
    BAD_RUNNER_CLASS: 'BAD_RUNNER_CLASS',
    EXECUTOR_CHANGED: 'EXECUTOR_CHANGED',
    EXECUTOR_IS_DEFAULT: 'EXECUTOR_IS_DEFAULT',
    EXECUTOR_NAME_CONFLICT: 'EXECUTOR_NAME_CONFLICT',
    EXECUTOR_SUSPENDED: 'EXECUTOR_SUSPENDED',
    NO_EXECUTOR: 'NO_EXECUTOR',
    /** Cloud: the task's agent has no model credential in its env or executor profile. */
    NO_MODEL: 'NO_MODEL',
    TOO_MANY_EXECUTORS: 'TOO_MANY_EXECUTORS',
    UNKNOWN_EXECUTOR: 'UNKNOWN_EXECUTOR',
    /** The gateway's model route names no provider the attempt can reach. */
    UNKNOWN_MODEL_ROUTE: 'UNKNOWN_MODEL_ROUTE',
} as const;
