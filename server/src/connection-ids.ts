import { UUID } from './identifiers.js';

/** The most connections one create or follow-up may name. */
export const MAX_TASK_CONNECTIONS = 8;

/**
 * A body's `connections`: an array of at most `MAX_TASK_CONNECTIONS` distinct connection ids (absent or null is
 * none), or the sentence it is refused with. Who may bind each id is the store's (`resolveBindingsInTx`); a
 * skill never names a connection.
 */
export function parseConnectionIds(raw: unknown): string[] | string {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || !raw.every((id) => typeof id === 'string' && UUID.test(id))) {
        return 'connections must be an array of connection ids';
    }
    if (raw.length > MAX_TASK_CONNECTIONS) return `connections takes at most ${MAX_TASK_CONNECTIONS} ids`;
    if (new Set(raw).size !== raw.length) return 'connections must not repeat an id';
    return raw as string[];
}
