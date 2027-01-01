import { describe, expect, it } from 'vitest';
import {
    completionRefusal,
    type EvidenceRow,
    type RecordedEvidence,
    REFUSAL_GATES_NONE,
    REFUSAL_GATES_NOT_PASSED,
    REFUSAL_GATES_UNMEASURED,
    REFUSAL_REVIEW_INCOMPLETE,
    REFUSAL_REVIEW_MISSING,
    REFUSAL_REVIEW_REJECTED,
    REFUSAL_REVIEW_UNAVAILABLE,
    REFUSAL_STALE,
    reviewEvidenceOf,
} from '../src/db/evidence-policy.js';
import { REVIEW_BLOCKERS_MARKER, REVIEW_VERDICT_MARKER } from '../src/db/review-markers.js';
import * as driverPolicy from '../../driver/src/evidence-policy.js';

const evidence = (over: Partial<RecordedEvidence> = {}): RecordedEvidence => ({
    treeBefore: 'r1',
    treeAfter: 'r1',
    gates: 'passed',
    ...over,
});

/** A row of a named-profile review: bound to the revision the caller asked about. */
const profileRow = (over: Partial<EvidenceRow> = {}): EvidenceRow => ({
    status: 'succeeded',
    output: `all clear\n${REVIEW_VERDICT_MARKER}`,
    reviewProfile: true,
    reviewRevision: 'r1',
    ...over,
});

describe('reviewEvidenceOf', () => {
    it('stays unavailable with no declared profile and no profile row', () => {
        expect(reviewEvidenceOf([], false)).toEqual({ state: 'unavailable' });
    });

    it('is missing when profiles are declared and none has run', () => {
        expect(reviewEvidenceOf([], true)).toEqual({ state: 'missing' });
    });

    it('approves a clean profile row at the revision it was asked about', () => {
        const row = profileRow({ reviewRevision: 'r7' });
        expect(reviewEvidenceOf([row], true)).toEqual({ state: 'approved', revision: 'r7' });
    });

    it.each(['queued', 'running', 'failed', 'dead', 'stopped'])('never approves a %s profile review', (status) => {
        expect(reviewEvidenceOf([profileRow({ status })], true)).toEqual({ state: 'incomplete' });
    });

    it('treats a marker-less row, or one with no revision, as incomplete, and blockers as rejected', () => {
        expect(reviewEvidenceOf([profileRow({ output: 'fine' })], true)).toEqual({ state: 'incomplete' });
        expect(reviewEvidenceOf([profileRow({ reviewRevision: null })], true)).toEqual({ state: 'incomplete' });
        const output = `bad\n${REVIEW_BLOCKERS_MARKER}`;
        expect(reviewEvidenceOf([profileRow({ output })], true)).toEqual({ state: 'rejected' });
    });

    it('lets the latest review row decide', () => {
        const running = profileRow({ status: 'running', output: null });
        expect(reviewEvidenceOf([profileRow(), running], true)).toEqual({ state: 'incomplete' });
        expect(reviewEvidenceOf([running, profileRow()], true)).toEqual({ state: 'approved', revision: 'r1' });
    });

    it('cannot satisfy a required review once the work moved past the reviewed revision', () => {
        const review = reviewEvidenceOf([profileRow({ reviewRevision: 'old' })], true);
        expect(completionRefusal({ review: true }, evidence({ treeAfter: 'new' }), review)).toBe(REFUSAL_STALE);
    });
});

describe('completionRefusal', () => {
    const approved = { state: 'approved', revision: 'r1' } as const;

    it('requires nothing without a policy', () => {
        expect(completionRefusal(null, null, { state: 'unavailable' })).toBeNull();
        expect(completionRefusal({}, null, { state: 'unavailable' })).toBeNull();
    });

    it.each([
        ['no record', null, REFUSAL_GATES_NONE],
        ['no gates ran', evidence({ gates: 'none' }), REFUSAL_GATES_NONE],
        ['a failed gate', evidence({ gates: 'failed' }), REFUSAL_GATES_NOT_PASSED],
        ['an incomplete gate run', evidence({ gates: 'incomplete' }), REFUSAL_GATES_NOT_PASSED],
        ['an unmeasured tree', evidence({ treeAfter: null }), REFUSAL_GATES_UNMEASURED],
    ])('refuses required gates over %s', (_name, recorded, reason) => {
        expect(completionRefusal({ gates: true }, recorded, approved)).toBe(reason);
    });

    it('accepts passed gates', () => {
        expect(completionRefusal({ gates: true }, evidence(), approved)).toBeNull();
    });

    it.each([
        ['unavailable', REFUSAL_REVIEW_UNAVAILABLE],
        ['missing', REFUSAL_REVIEW_MISSING],
        ['incomplete', REFUSAL_REVIEW_INCOMPLETE],
        ['rejected', REFUSAL_REVIEW_REJECTED],
    ] as const)('refuses a required review that is %s', (state, reason) => {
        expect(completionRefusal({ review: true }, evidence(), { state })).toBe(reason);
    });

    it('refuses an approval of a revision the work has moved past', () => {
        const moved = evidence({ treeBefore: 'r2', treeAfter: 'r2' });
        expect(completionRefusal({ gates: true, review: true }, moved, approved)).toBe(REFUSAL_STALE);
        expect(completionRefusal({ review: true }, evidence({ treeAfter: null, treeBefore: 'r2' }), approved)).toBe(
            REFUSAL_STALE
        );
    });

    it('accepts gates and a review over the same revision', () => {
        expect(completionRefusal({ gates: true, review: true }, evidence(), approved)).toBeNull();
    });
});

describe('the driver copy of the rules', () => {
    it('spells every refusal the same way', () => {
        expect(driverPolicy.REFUSAL_GATES_NONE).toBe(REFUSAL_GATES_NONE);
        expect(driverPolicy.REFUSAL_GATES_NOT_PASSED).toBe(REFUSAL_GATES_NOT_PASSED);
        expect(driverPolicy.REFUSAL_GATES_UNMEASURED).toBe(REFUSAL_GATES_UNMEASURED);
        expect(driverPolicy.REFUSAL_REVIEW_UNAVAILABLE).toBe(REFUSAL_REVIEW_UNAVAILABLE);
        expect(driverPolicy.REFUSAL_REVIEW_MISSING).toBe(REFUSAL_REVIEW_MISSING);
        expect(driverPolicy.REFUSAL_REVIEW_INCOMPLETE).toBe(REFUSAL_REVIEW_INCOMPLETE);
        expect(driverPolicy.REFUSAL_REVIEW_REJECTED).toBe(REFUSAL_REVIEW_REJECTED);
        expect(driverPolicy.REFUSAL_STALE).toBe(REFUSAL_STALE);
    });
});
