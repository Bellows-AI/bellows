import { isResultSchema, RESULT_SCHEMAS, type ResultSchema } from '@factory-ai/core/contract';

/** The `expectResult` a create or follow-up carries: the schema the request requires, or null when it requires none. */
export function validateExpectResultField(
    raw: unknown
): { ok: true; value: ResultSchema | null } | { ok: false; message: string } {
    if (raw === undefined || raw === null) return { ok: true, value: null };
    if (isResultSchema(raw)) return { ok: true, value: raw };
    return { ok: false, message: `expectResult must be one of ${RESULT_SCHEMAS.join(', ')}` };
}
