/**
 * The one wait of a subtask's start for its source, shared by every look of an attempt (`resolveSourceVolume` of both
 * executors): the time the looks used is counted per claim, a sync between two looks is not, and a later look is never given
 * less than one read needs, or a second look right before the group is made would be over before it started.
 */
const used = new WeakMap<object, number>();

/** The shortest a look after the first may run: one read of the apiserver or the daemon, bounded. */
export const SOURCE_LOOK_FLOOR_MS = 5_000;

/** What a look of `source` may use: what is left of `totalMs`, the first look all of it, a later one at least the floor. */
export function lookBudgetMs(source: object, totalMs: number): number {
    const spent = used.get(source);
    if (spent === undefined) return totalMs;
    return Math.max(totalMs - spent, Math.min(totalMs, SOURCE_LOOK_FLOOR_MS));
}

/** Counts `ms` of looking against the claim's one wait. */
export function spendLookMs(source: object, ms: number): void {
    used.set(source, (used.get(source) ?? 0) + ms);
}
