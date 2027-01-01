import { describe, expect, it } from 'vitest';
import { fingerprintOf, verdictFingerprintOf } from '../src/db/jobs/job-store-receipts.js';
import { validateVerdictBody } from '../src/routes/jobs/job-field-validation.js';
import { validateVerdict } from '../src/routes/jobs/job-verdict-body.js';

const ORDINARY = { status: 'succeeded', exitCode: 0, output: 'done' };
/** The fingerprint of the ordinary verdict above, as the release before the subtask field computed it. */
const BEFORE_THE_FIELD = 'd66fb04c0738d5e7711ab7c92b7becdfc3c1543efb907749de97fe4db9666af0';

describe('the verdict body of a complete and a staged conclusion', () => {
    it('keeps the identity of a verdict that carries no sourceChanged', () => {
        const parsed = validateVerdict(ORDINARY);
        if (!parsed.ok) throw new Error(parsed.message);
        expect('sourceChanged' in parsed.value).toBe(false);
        expect(parsed.value).toEqual((validateVerdictBody(ORDINARY) as { value: object }).value);
        expect(fingerprintOf(parsed.value)).toBe(BEFORE_THE_FIELD);
    });

    it('fingerprints a verdict that carries an answer as the one without', () => {
        const parsed = validateVerdict({ ...ORDINARY, answer: 'One.\n\nTwo.' });
        if (!parsed.ok) throw new Error(parsed.message);
        expect(verdictFingerprintOf(parsed.value)).toBe(BEFORE_THE_FIELD);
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
