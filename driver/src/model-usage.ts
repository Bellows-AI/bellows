/**
 * What a run's model usage is on the wire and in the readouts: one entry per model, four token
 * counts and the dollars the executor reported. A count or cost the executor did not report is
 * `null` — "not reported", never `0`, which means zero usage. Both close-time readouts (claude's
 * transcript, opencode's session database) print entries in this shape; `modelUsageOf` in close-read.ts
 * is the one parse that trusts none of them. Types only, so nothing reaches this file through a value import.
 */

export interface ModelUsage {
    model: string;
    input: number | null;
    output: number | null;
    cacheRead: number | null;
    cacheCreation: number | null;
    costUsd: number | null;
}
