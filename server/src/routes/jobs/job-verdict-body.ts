import { ERROR_CODES } from '@factory-ai/core/contract';
import { isSourceChanged, SOURCE_CHANGED_ANSWERS, type SourceChanged } from '../../db/jobs/job-store-job-types.js';
import { validateVerdictBody } from './job-field-validation.js';

type Verdict = Extract<ReturnType<typeof validateVerdictBody>, { ok: true }>['value'];

/**
 * The verdict a complete body carries, parsed once for `complete` and the staged conclusion alike (see
 * `validateVerdictBody`), with a subtask's answer to "did the files change" (204): `yes`, `no`, `unknown` or absent; any
 * other value is a 400.
 */
export function validateVerdict(
    fields: Record<string, unknown>
):
    | { ok: true; value: Verdict & { sourceChanged: SourceChanged | null } }
    | { ok: false; code: string; message: string } {
    const parsed = validateVerdictBody(fields);
    if (!parsed.ok) return parsed;
    const { sourceChanged = null } = fields;
    if (sourceChanged !== null && !isSourceChanged(sourceChanged)) {
        const message = `sourceChanged must be one of ${SOURCE_CHANGED_ANSWERS.join(', ')} or null`;
        return { ok: false, code: ERROR_CODES.BAD_BODY, message };
    }
    return { ok: true, value: { ...parsed.value, sourceChanged } };
}
