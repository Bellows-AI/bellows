import type { UsedName } from '@factory-ai/core';
import { request } from './request.js';

/** The editor's "names used" read: where each name the configuration references resolves for the viewer. */
export interface ExecutorNames {
    names: UsedName[];
    /** What the board says of an organization executor's names; absent for a personal one. */
    note?: string;
}

const isExecutorNames = (body: unknown): body is ExecutorNames =>
    typeof body === 'object' &&
    body !== null &&
    Array.isArray((body as ExecutorNames).names) &&
    (body as ExecutorNames).names.every(
        (entry) => typeof entry === 'object' && entry !== null && typeof entry.name === 'string'
    );

/** `POST /api/workspace/executors/names`. A failure is an error result: the caller never reads it as "not set". */
export async function readExecutorNames(
    scope: 'personal' | 'org',
    config: Record<string, unknown>,
    signal?: AbortSignal
): Promise<{ ok: true; value: ExecutorNames } | { ok: false; error: string }> {
    const result = await request<ExecutorNames>('/api/workspace/executors/names', {
        method: 'POST',
        body: { scope, config },
        verb: 'Could not check the names',
        guard: isExecutorNames,
        malformed: 'Could not check the names: unexpected response shape.',
        ...(signal ? { signal } : {}),
    });
    return result.ok ? { ok: true, value: result.value } : { ok: false, error: result.error };
}
