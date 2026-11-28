/** Error codes of the env domain; composed into ERROR_CODES by ../error-codes.ts. */
export const ENV_ERROR_CODES = {
    BAD_ENV_NAME: 'BAD_ENV_NAME',
    BAD_ENV_VALUE: 'BAD_ENV_VALUE',
    ENV_NAME_CONFLICT: 'ENV_NAME_CONFLICT',
    ENV_UNAVAILABLE: 'ENV_UNAVAILABLE',
    RESERVED_ENV_NAME: 'RESERVED_ENV_NAME',
    TOO_MANY_ENV_VARS: 'TOO_MANY_ENV_VARS',
} as const;
