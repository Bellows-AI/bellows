import { NAME_SOURCES, type UsedName } from '@factory-ai/core/contract';
import { request } from './request.js';

/** The editor's "names used" read: where each name the configuration references resolves for the viewer. */
export interface ExecutorNames {
    names: UsedName[];
    /** What the board says of an organization executor's names; absent for a personal one. */
    note?: string;
}

const KINDS: readonly string[] = ['env', 'provider', 'malformed'];
const SOURCES: readonly string[] = NAME_SOURCES;

const isUsedName = (entry: unknown): entry is UsedName => {
    if (typeof entry !== 'object' || entry === null) return false;
    const { name, kind, resolvesIn, secret, shadows } = entry as Record<string, unknown>;
    return (
        typeof name === 'string' &&
        typeof kind === 'string' &&
        KINDS.includes(kind) &&
        typeof resolvesIn === 'string' &&
        SOURCES.includes(resolvesIn) &&
        (secret === undefined || typeof secret === 'boolean') &&
        (shadows === undefined || shadows === 'workspace' || shadows === 'organization')
    );
};

const isExecutorNames = (body: unknown): body is ExecutorNames =>
    typeof body === 'object' &&
    body !== null &&
    Array.isArray((body as ExecutorNames).names) &&
    (body as ExecutorNames).names.every(isUsedName);

/** `POST /api/workspace/executors/names`. A failure is an error result: the caller never reads it as "not set". */
export async function readExecutorNames(
    scope: 'personal' | 'org',
    config: Record<string, unknown>,
    signal: AbortSignal
): Promise<{ ok: true; value: ExecutorNames } | { ok: false; error: string }> {
    const result = await request<ExecutorNames>('/api/workspace/executors/names', {
        method: 'POST',
        body: { scope, config },
        verb: 'The board did not answer',
        guard: isExecutorNames,
        malformed: 'unexpected response shape.',
        signal,
    });
    return result.ok ? { ok: true, value: result.value } : { ok: false, error: result.error };
}
