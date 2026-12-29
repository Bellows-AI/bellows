/**
 * The model operations a read-only run may ask the gateway for, per model route: what the pinned agent CLIs were
 * recorded doing (`docker/claude-executor/test.sh`, `docker/opencode-executor/test.sh`), and nothing else. The one
 * addition is Anthropic's token count, which changes nothing at the provider. A provider without a row cannot run
 * read-only.
 */

export interface ModelOperation {
    readonly method: string;
    /** The raw path after the route: after `/anthropic`, or after `/openai/<provider id>`. */
    readonly path: string;
}

/** Keyed by route: `anthropic` (Claude Code), or `openai/<provider id>` (OpenCode). */
export const READ_ONLY_MODEL_OPERATIONS: Readonly<Record<string, readonly ModelOperation[]>> = {
    anthropic: [
        { method: 'POST', path: '/v1/messages' },
        { method: 'POST', path: '/v1/messages/count_tokens' },
    ],
    'openai/anthropic': [
        { method: 'POST', path: '/messages' },
        { method: 'POST', path: '/messages/count_tokens' },
    ],
    'openai/custom': [{ method: 'POST', path: '/chat/completions' }],
    'openai/openai': [{ method: 'POST', path: '/responses' }],
    'openai/openrouter': [{ method: 'POST', path: '/chat/completions' }],
};

/** Whether the table has a row for a route. */
export const hasReadOnlyModelOperations = (route: string): boolean => Object.hasOwn(READ_ONLY_MODEL_OPERATIONS, route);

/** Whether a read-only run may make this call. The method and the raw path, without its query, must match exactly. */
export const isReadOnlyModelOperation = (route: string, method: string, path: string): boolean =>
    hasReadOnlyModelOperations(route) &&
    (READ_ONLY_MODEL_OPERATIONS[route] ?? []).some(
        (operation) => operation.method === method && operation.path === path
    );
