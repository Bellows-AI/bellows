#!/usr/bin/env node
// Compare dimension outputs with independent human labels.
//
//   node validate.mjs <labels-dir> <score-output.json>...
//
// A label file is { task, bands: { <dimension>: 1-4 | "unmeasured" } }, matched to an output by
// `source.id`. A band the judge wrote into an output ({state:"measured", value, basis:"judge"}) is
// compared like a deterministic one; `needs_judge` has no band yet. Per dimension: exact and adjacent
// agreement over the tasks where both sides have a band (a rate is null when nothing compares, never
// 0) and the coverage of unmeasured. It also checks every band follows its rule (`ruleViolations`):
// outcome from a judged acceptanceMet and the delivery state, discipline from suggestedBand unless a
// judge overrides it with a rationale. No composite. Exit 0 printed, 2 usage or unreadable input.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { outcomeBand, suggestedDisciplineBand } from './score.mjs';

const DIMENSIONS = ['outcome', 'autonomy', 'efficiency', 'discipline', 'inputReadiness'];
const UNMEASURED = 'unmeasured';
const NEEDS_JUDGE = 'needs_judge';
const MEASURED = 'measured';
const isMeasured = (m) => m?.state === MEASURED;
const rate = (n, of) => (of === 0 ? null : n / of);

function one(outputs, labels, name) {
    const byTask = new Map(labels.map((l) => [l.task, l]));
    const row = { tasks: 0, compared: 0, exact: 0, adjacent: 0, outputUnmeasured: 0, outputNeedsJudge: 0, labelUnmeasured: 0, bothUnmeasured: 0 };
    for (const out of outputs) {
        const label = byTask.get(out.source.id);
        if (!label) continue;
        row.tasks += 1;
        const band = out.dimensions[name]?.band;
        const want = label.bands[name];
        const labelUnmeasured = want === UNMEASURED;
        if (labelUnmeasured) row.labelUnmeasured += 1;
        if (band?.state === NEEDS_JUDGE) row.outputNeedsJudge += 1;
        else if (band?.state !== MEASURED) {
            row.outputUnmeasured += 1;
            if (labelUnmeasured) row.bothUnmeasured += 1;
        } else if (!labelUnmeasured) {
            row.compared += 1;
            const gap = Math.abs(band.value - want);
            if (gap === 0) row.exact += 1;
            if (gap <= 1) row.adjacent += 1;
        }
    }
    return { ...row, exactRate: rate(row.exact, row.compared), adjacentRate: rate(row.adjacent, row.compared) };
}

/** Bands that break their rule: an outcome not derived from acceptanceMet and delivery, a discipline band that departs from suggestedBand without a rationale. */
function ruleViolations(outputs) {
    const found = [];
    for (const out of outputs) {
        const task = out.source.id;
        const flag = (dimension, reason) => found.push({ task, dimension, reason });
        const o = out.dimensions.outcome;
        if (isMeasured(o?.band)) {
            const { acceptanceMet, deliveryState } = o.subMeasures;
            if (!isMeasured(acceptanceMet)) flag('outcome', 'band is measured without a judged acceptanceMet');
            else if (!isMeasured(deliveryState)) flag('outcome', 'band is measured without a delivery state');
            else if (o.band.value !== outcomeBand(acceptanceMet.value, deliveryState.value)) {
                flag('outcome', `band ${o.band.value} is not the acceptanceMet ${acceptanceMet.value} and delivery ${deliveryState.value} band`);
            }
        }
        const d = out.dimensions.discipline;
        const parts = ['verificationQuality', 'scopeAdherence', 'testFirst'].map((k) => d?.subMeasures[k]);
        if (isMeasured(d?.band) && !parts.every(isMeasured)) flag('discipline', 'band is measured without all three judged sub-measures');
        else if (isMeasured(d?.band)) {
            const suggested = suggestedDisciplineBand(...parts.map((m) => m.value));
            const rationale = typeof d.band.rationale === 'string' && d.band.rationale.trim() !== '';
            if (suggested === undefined) flag('discipline', 'a judged sub-measure holds a value outside its protocol');
            else if (d.band.value !== suggested && !(d.band.basis === 'judge' && rationale)) {
                flag('discipline', `band ${d.band.value} departs from suggestedBand ${suggested} without a rationale`);
            }
        }
    }
    return found;
}

export function validate(outputs, labels) {
    const ids = new Set(outputs.map((o) => o.source.id));
    const tasks = new Set(labels.map((l) => l.task));
    return {
        dimensions: Object.fromEntries(DIMENSIONS.map((name) => [name, one(outputs, labels, name)])),
        ruleViolations: ruleViolations(outputs),
        unmatchedOutputs: outputs.map((o) => o.source.id).filter((id) => !tasks.has(id)).sort(),
        unmatchedLabels: [...tasks].filter((t) => !ids.has(t)).sort(),
    };
}

/** The CLI as a function: argv after the script name in, exit code and output out. */
export function main(argv) {
    try {
        const [dir, ...files] = argv;
        if (!dir || files.length === 0) throw new Error('usage: node validate.mjs <labels-dir> <score-output.json>...');
        const labels = readdirSync(dir)
            .filter((f) => f.endsWith('.json'))
            .sort()
            .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
        const report = validate(
            files.map((f) => JSON.parse(readFileSync(f, 'utf8'))),
            labels
        );
        return { code: 0, stdout: `${JSON.stringify(report, null, 4)}\n`, stderr: '' };
    } catch (e) {
        return { code: 2, stdout: '', stderr: `${e.message}\n` };
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const r = main(process.argv.slice(2));
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    process.exit(r.code);
}
