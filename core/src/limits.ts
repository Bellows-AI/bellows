/**
 * A command is a shell line, not a payload. 16 KiB is far past anything a human writes, and past
 * anything a generated one should be; the body limit is a little above it so an oversized command
 * is refused with a reason rather than a bare connection error. The workflow engine caps a
 * substituted prompt at the same number, so a thread never hands the driver what a create refuses.
 */
export const COMMAND_LIMIT = 16_384;

/**
 * The longest chain of tasks that started tasks the board walks upward (the roots above a run). The configuration
 * refuses an `ORCHESTRATION_MAX_DEPTH` above it at boot: a deeper create would pass the depth cap and then be refused
 * for ever as retryable by the walk that holds the roots above (`holdRootsAbove`).
 */
export const ORCHESTRATION_ANCESTOR_LIMIT = 32;
