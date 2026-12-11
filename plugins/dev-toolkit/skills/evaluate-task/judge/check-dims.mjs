// What the dims schema cannot say: a judge's answers against the bundle's spec.json and evidence,
// and whether `dimensions/score.mjs` accepts them.
import { score } from '../dimensions/score.mjs';

export const UNMEASURED = 'unmeasured';
const INVALID = 'which the protocol does not allow';

const answers = (dims) => ({
    acceptanceMet: dims.outcome?.acceptanceMet,
    verificationQuality: dims.discipline?.verificationQuality,
    scopeAdherence: dims.discipline?.scopeAdherence,
    testFirst: dims.discipline?.testFirst,
    specClarity: dims.inputReadiness?.specClarity,
    complexityStratum: dims.inputReadiness?.complexityStratum,
});

/**
 * Problems with a judge's answers; empty when sound.
 * - every `unmeasured` answer has a reason in `reasons`;
 * - an unmeasured `spec` forces `acceptanceMet` and `specClarity` to `unmeasured`;
 * - with an `evidence` document, `score()` takes the answers without an invalid-answer unmeasured.
 */
export const checkDims = (dims, spec, evidence) => {
    const problems = [];
    const all = answers(dims);
    for (const [name, value] of Object.entries(all)) {
        if (value === UNMEASURED && !String(dims.reasons?.[name] ?? '').trim()) problems.push(`${name} is unmeasured without a reason`);
    }
    if (spec?.state === UNMEASURED) {
        for (const name of ['acceptanceMet', 'specClarity']) {
            if (all[name] !== UNMEASURED) problems.push(`spec.json is unmeasured: ${name} is ${all[name]}, not unmeasured`);
        }
    }
    if (evidence) {
        const scored = score(evidence, dims);
        const d = scored.dimensions;
        const subs = { ...scored.goalMet.subMeasures, ...d.discipline.subMeasures };
        for (const [name, m] of Object.entries(subs)) {
            if (m.state === UNMEASURED && String(m.reason).includes(INVALID)) problems.push(`score() rejected ${name}: ${m.reason}`);
        }
        const band = d.discipline.band;
        if (band.state === UNMEASURED && String(band.reason).includes('override')) problems.push(`score() rejected the override: ${band.reason}`);
    }
    return problems;
};
