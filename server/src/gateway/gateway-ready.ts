import type { Sql } from 'postgres';
import { abortableSleep } from '../abortable-sleep.js';

const SCHEMA_RETRY_MS = 1000;

/**
 * Resolves once `gateway_token`, `job.access` and `organization.delegation_enabled`, which every token check reads, exist (the board's migrations created
 * them); the gateway never migrates. Every
 * failure is retried every `retryMs` until `stop()`, which rejects `ready` so a waiting consumer ends.
 */
export function awaitSchema(
    sql: Sql,
    { retryMs = SCHEMA_RETRY_MS, onRetry = () => {} }: { retryMs?: number; onRetry?: (error: unknown) => void } = {}
): { ready: Promise<void>; stop(): void } {
    const abort = new AbortController();
    const ready = (async () => {
        while (!abort.signal.aborted) {
            try {
                await sql`select (select access from job limit 1), (select delegation_enabled from organization limit 1) from gateway_token limit 0`;
                return;
            } catch (error) {
                onRetry(error);
                await abortableSleep(retryMs, abort.signal);
            }
        }
        throw new Error('the gateway stopped before the schema landed');
    })();
    // A caller that never awaits `ready` must not see an unhandled rejection from a stop.
    ready.catch(() => undefined);
    return { ready, stop: () => abort.abort() };
}
