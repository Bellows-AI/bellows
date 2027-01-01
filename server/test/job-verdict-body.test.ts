import { describe, expect, it } from 'vitest';
import { fingerprintOf } from '../src/db/jobs/job-store-receipts.js';
import { validateVerdictBody } from '../src/routes/jobs/job-field-validation.js';
import { validateVerdict } from '../src/routes/jobs/job-verdict-body.js';

const ORDINARY = { status: 'succeeded', exitCode: 0, output: 'done' };
/** The fingerprint of the ordinary verdict above, as the release before the subtask field computed it. */
const BEFORE_THE_FIELD = 'd66fb04c0738d5e7711ab7c92b7becdfc3c1543efb907749de97fe4db9666af0';

describe('the verdict body of a complete and a staged conclusion', () => {
    it('takes the whole final message, bounded and without NUL, and adds no field when there is none', () => {
        const value = (finalMessage: unknown) => {
            const parsed = validateVerdict({ ...ORDINARY, finalMessage });
            if (!parsed.ok) throw new Error(parsed.message);
            return parsed.value;
        };
        expect(value('one\n\u0000two').finalMessage).toBe('one\ntwo');
        expect(value('😀'.repeat(9000)).finalMessage).toBe('😀'.repeat(8000));
        for (const none of [undefined, null, '', ' \n']) expect('finalMessage' in value(none)).toBe(false);
        expect(validateVerdict({ ...ORDINARY, finalMessage: 42 })).toMatchObject({ ok: false, code: 'BAD_SUMMARY' });
    });

    it('keeps the identity of a verdict that carries no sourceChanged', () => {
        const parsed = validateVerdict(ORDINARY);
        if (!parsed.ok) throw new Error(parsed.message);
        expect('sourceChanged' in parsed.value).toBe(false);
        expect(parsed.value).toEqual((validateVerdictBody(ORDINARY) as { value: object }).value);
        expect(fingerprintOf(parsed.value)).toBe(BEFORE_THE_FIELD);
    });

    it('carries the answer when the request has it, and refuses any other value', () => {
        for (const answer of ['yes', 'no', 'unknown']) {
            const parsed = validateVerdict({ ...ORDINARY, sourceChanged: answer });
            expect(parsed).toMatchObject({ ok: true, value: { sourceChanged: answer } });
        }
        expect(validateVerdict({ ...ORDINARY, sourceChanged: 'maybe' })).toMatchObject({ ok: false });
        expect(validateVerdict({ ...ORDINARY, sourceChanged: 3 })).toMatchObject({ ok: false });
    });
});
