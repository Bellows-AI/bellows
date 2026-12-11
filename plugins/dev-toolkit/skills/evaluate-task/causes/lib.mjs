import { candidates } from './candidates.mjs';

// Shared by candidates, agreement and aggregate: the cause codes, the primary cause, label checks.
export const CAUSES = [
    'spec_ambiguous',
    'spec_changed',
    'missing_context',
    'environment',
    'missing_guardrail',
    'agent_reasoning',
    'agent_verification',
    'agent_scope',
    'reviewer_preference',
    'required_approval',
    'unknown',
];
export const KINDS = ['clarification', 'correction', 'none'];
export const UNKNOWN = 'unknown';

/** The primary cause is the first one listed. */
export const primaryCause = (label) => label.causes[0].code;

const evidenceStrings = (doc) => {
    const found = new Set();
    const walk = (v, key) => {
        if (Array.isArray(v)) {
            for (const x of v) key === 'evidence' && typeof x === 'string' ? found.add(x) : walk(x, null);
        } else if (v && typeof v === 'object') {
            for (const [k, x] of Object.entries(v)) walk(x, k);
        }
    };
    walk(doc, null);
    return found;
};

/** A pointer resolves when some `evidence` array of the document holds it, or it is `event:<seq>` of an event. */
export const resolvePointer = (doc, pointer) => {
    const event = /^event:(\d+)$/.exec(pointer);
    if (event) return doc.events.some((e) => e.seq === Number(event[1]));
    return evidenceStrings(doc).has(pointer);
};

/** Problems with one cause list, as strings; the same rules the schema and the judge protocol state. */
export const checkCauses = (ref, causes) => {
    const problems = [];
    const seen = new Set();
    for (const c of causes) {
        if (!CAUSES.includes(c.code)) problems.push(`${ref}: unknown code ${c.code}`);
        if (seen.has(c.code)) problems.push(`${ref}: duplicate cause ${c.code}`);
        seen.add(c.code);
        if (!(typeof c.confidence === 'number' && c.confidence > 0 && c.confidence <= 1)) {
            problems.push(`${ref}: ${c.code} confidence ${c.confidence} is not in (0, 1]`);
        }
    }
    if (seen.has(UNKNOWN) && causes.length > 1) problems.push(`${ref}: unknown stands alone`);
    return problems;
};

/** Everything wrong with a label set against its evidence document; empty when sound. */
export const checkLabelSet = (set, doc) => {
    const refs = candidates(doc).candidates.map((c) => c.ref);
    const problems = [];
    for (const l of set.labels) {
        problems.push(...checkCauses(l.intervention, l.causes));
        if (!refs.includes(l.intervention)) problems.push(`${l.intervention}: not a candidate`);
        for (const c of l.causes) {
            if (c.evidence.length === 0) problems.push(`${l.intervention}: ${c.code} has no evidence`);
            for (const p of c.evidence) {
                if (!resolvePointer(doc, p)) problems.push(`${l.intervention}: pointer ${p} resolves nowhere`);
            }
        }
    }
    return problems;
};
