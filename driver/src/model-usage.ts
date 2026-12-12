/**
 * What a run's model usage is on the wire and in the readouts: one entry per model, four token
 * counts and the dollars the executor reported. A count or cost the executor did not report is
 * `null` — "not reported", never `0`, which means zero usage. Both close-time readouts (claude's
 * transcript, opencode's session database) print entries in this shape; `modelUsageOf` is the one
 * parse that trusts none of them.
 */

export interface ModelUsage {
    model: string;
    input: number | null;
    output: number | null;
    cacheRead: number | null;
    cacheCreation: number | null;
    costUsd: number | null;
}

const COUNT_KEYS = ['input', 'output', 'cacheRead', 'cacheCreation'] as const;

/** A finite non-negative number, or null for anything else. */
const measured = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

/**
 * The entries a readout printed, or undefined when it printed none usable: an entry without a model
 * name is dropped, a malformed figure becomes null, and a list that ends up empty is not a report.
 */
export function modelUsageOf(raw: unknown): ModelUsage[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const entries: ModelUsage[] = [];
    for (const item of raw) {
        if (typeof item !== 'object' || item === null) continue;
        const entry = item as Record<string, unknown>;
        if (typeof entry.model !== 'string' || !entry.model) continue;
        const [input, output, cacheRead, cacheCreation] = COUNT_KEYS.map((key) => {
            const count = measured(entry[key]);
            return count === null ? null : Math.round(count);
        });
        entries.push({
            model: entry.model,
            input: input ?? null,
            output: output ?? null,
            cacheRead: cacheRead ?? null,
            cacheCreation: cacheCreation ?? null,
            costUsd: measured(entry.costUsd),
        });
    }
    return entries.length > 0 ? entries : undefined;
}

/** The run's dollars across its models; null when no model reported a cost. */
export function totalCostUsd(usage: readonly ModelUsage[]): number | null {
    const costs = usage.map((entry) => entry.costUsd).filter((cost): cost is number => cost !== null);
    return costs.length === 0 ? null : costs.reduce((sum, cost) => sum + cost, 0);
}
