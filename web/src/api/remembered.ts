import { subscribeUnauthenticated } from './unauthenticated.js';

/**
 * The last good answers of this tab, so a page opened again shows what it held while it asks anew, instead of a
 * placeholder for the length of one request. Memory only, and emptied when the session ends: the next account never
 * sees them. An organization switch reloads the page (`switchOrg`), which empties it too.
 */
const LIMIT = 50;
const answers = new Map<string, unknown>();

export const recall = <T>(key: string): T | null => (answers.get(key) as T | undefined) ?? null;

export function remember(key: string, value: unknown): void {
    answers.delete(key);
    answers.set(key, value);
    if (answers.size > LIMIT) answers.delete(answers.keys().next().value!);
}

export const forget = (key: string): void => void answers.delete(key);

export const forgetAll = (): void => answers.clear();

subscribeUnauthenticated(forgetAll);
