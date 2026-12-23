/** A JSON object: never null, never an array. The server's own copy of core's guard, so an edit to
 *  either one re-runs only its own package's tests (`core/test/blast-radius.test.ts`). */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
