import type { ModelUsage } from '../../db/jobs/job-store-job-types.js';
import {
    MODEL_USAGE_ENTRIES_MAX,
    MODEL_USAGE_NAME_MAX,
    MODEL_USAGE_TOKENS_MAX,
    CONTEXT_COST_MAX,
} from './job-limits.js';

const COUNT_KEYS = ['input', 'output', 'cacheRead', 'cacheCreation'] as const;

/** A count that is absent or null (not reported) or an integer in range; undefined for anything else. */
function countOf(value: unknown): number | null | undefined {
    if (value === undefined || value === null) return null;
    return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MODEL_USAGE_TOKENS_MAX
        ? (value as number)
        : undefined;
}

function costOf(value: unknown): number | null | undefined {
    if (value === undefined || value === null) return null;
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= CONTEXT_COST_MAX
        ? value
        : undefined;
}

const REFUSAL =
    `modelUsage must be a list of at most ${MODEL_USAGE_ENTRIES_MAX} entries, each a model name (1..${MODEL_USAGE_NAME_MAX} chars), ` +
    'non-negative integer input/output/cacheRead/cacheCreation counts and a non-negative costUsd, each absent or null when not reported';

/** One entry rebuilt field by field, or null when it is malformed. */
function entryOf(item: unknown): ModelUsage | null {
    if (typeof item !== 'object' || item === null) return null;
    const fields = item as Record<string, unknown>;
    const { model } = fields;
    if (typeof model !== 'string' || model === '' || model.length > MODEL_USAGE_NAME_MAX) return null;
    const [input, output, cacheRead, cacheCreation] = COUNT_KEYS.map((key) => countOf(fields[key]));
    const costUsd = costOf(fields.costUsd);
    if (input === undefined || output === undefined || cacheRead === undefined || cacheCreation === undefined) {
        return null;
    }
    return costUsd === undefined ? null : { model, input, output, cacheRead, cacheCreation, costUsd };
}

/**
 * The verdict's per-model usage, rebuilt entry by entry so no extra key rides into the row. Absent or an
 * empty list is no report (null); a malformed entry refuses the whole verdict's field with the reason.
 */
export function validateModelUsage(
    raw: unknown
): { ok: true; value: ModelUsage[] | null } | { ok: false; message: string } {
    if (raw === undefined || raw === null) return { ok: true, value: null };
    if (!Array.isArray(raw) || raw.length > MODEL_USAGE_ENTRIES_MAX) return { ok: false, message: REFUSAL };
    const entries = raw.map(entryOf);
    if (entries.includes(null)) return { ok: false, message: REFUSAL };
    return { ok: true, value: entries.length > 0 ? (entries as ModelUsage[]) : null };
}
