import { ERROR_CODES } from '@factory-ai/core/contract';
import { isSourceChanged, SOURCE_CHANGED_ANSWERS, type SourceChanged } from '../../db/jobs/source-changed.js';
import { validateVerdictBody } from './job-field-validation.js';

type Verdict = Extract<ReturnType<typeof validateVerdictBody>, { ok: true }>['value'];

/**
 * The verdict a complete body carries, parsed once for `complete` and the staged conclusion alike (see
 * `validateVerdictBody`), with a subtask's answer to "did the files change" (204): `yes`, `no` or `unknown`; any other
 * value is a 400. The parsed verdict has the field only when the request has it: the board fingerprints the parsed value,
 * so an ordinary verdict keeps the identity it had before the field, across an upgrade in either direction.
 */
export function validateVerdict(
    fields: Record<string, unknown>
): { ok: true; value: Verdict & { sourceChanged?: SourceChanged } } | { ok: false; code: string; message: string } {
    const parsed = validateVerdictBody(fields);
    if (!parsed.ok) return parsed;
    const { sourceChanged } = fields;
    if (sourceChanged === undefined || sourceChanged === null) return parsed;
    if (!isSourceChanged(sourceChanged)) {
        const message = `sourceChanged must be one of ${SOURCE_CHANGED_ANSWERS.join(', ')}`;
        return { ok: false, code: ERROR_CODES.BAD_BODY, message };
    }
    return { ok: true, value: { ...parsed.value, sourceChanged } };
}
