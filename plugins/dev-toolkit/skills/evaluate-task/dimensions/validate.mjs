#!/usr/bin/env node
// Compare dimension outputs with independent human labels.
//
//   node validate.mjs <labels-dir> <score-output.json>...
//
// A label file is { task, bands: { <dimension>: 1-4 | "unmeasured" } }, matched to an output by
// `source.id`. A band the judge wrote into an output ({state:"measured", value, basis:"judge"}) is
// compared like a deterministic one; `needs_judge` has no band yet. Per dimension: exact and adjacent
// agreement over the tasks where both sides have a band (a rate is null when nothing compares, never
// 0) and the coverage of unmeasured, for the three diagnostic dimensions. It also checks every output
// follows its rule (`ruleViolations`): goal met from a judged acceptanceMet and the delivery state;
// system time and each dollar part never a value, and never 0, while unmeasured, and a measured
// systemMs or totalUsd only from measured parts; discipline from suggestedBand unless a judge
// overrides it with a rationale. No composite. Exit 0 printed, 2 usage or unreadable input.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { goalMetValue, suggestedDisciplineBand } from './score.mjs';

const DIMENSIONS = ['autonomy', 'discipline', 'inputReadiness'];
const USD_TOLERANCE = 1e-6;
const MS_TOLERANCE = 1;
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

/** An unmeasured measure never carries a value: 0 would read as measured. */
const unmeasuredWithValue = (m) => m?.state === UNMEASURED && 'value' in m;

/** Time and cost outputs that break their rule: an unmeasured value that carries a number, a measured total with an unmeasured part or a wrong sum. */
function primaryViolations(out, flag) {
    const { time, cost } = out;
    const spans = ['systemMs', 'humanWaitMs', 'elapsedMs', 'otherMs'];
    for (const name of spans) {
        if (unmeasuredWithValue(time?.[name])) flag('time', `${name} is unmeasured but carries a value`);
        else if (isMeasured(time?.[name]) && time[name].value < 0) flag('time', `${name} is negative: a defect is unmeasured, never clamped`);
    }
    if (spans.every((name) => isMeasured(time?.[name])) && Math.abs(time.systemMs.value + time.humanWaitMs.value + time.otherMs.value - time.elapsedMs.value) > MS_TOLERANCE) {
        flag('time', 'systemMs + humanWaitMs + otherMs is not elapsedMs');
    }
    const parts = ['modelUsd', 'computeUsd', 'humanUsd'];
    for (const name of [...parts, 'totalUsd']) {
        if (unmeasuredWithValue(cost?.[name])) flag('cost', `${name} is unmeasured but carries a value`);
    }
    if (isMeasured(cost?.totalUsd)) {
        const missing = parts.filter((p) => !isMeasured(cost[p]));
        if (missing.length) flag('cost', `totalUsd is measured but ${missing.join(', ')} is unmeasured`);
        else if (Math.abs(cost.totalUsd.value - parts.reduce((t, p) => t + cost[p].value, 0)) > USD_TOLERANCE) {
            flag('cost', 'totalUsd is not the sum of modelUsd, computeUsd and humanUsd');
        }
    }
}

/** Outputs that break their rule: a goal met not derived from acceptanceMet and delivery, time or cost that breaks the never-0 rule, a discipline band that departs from suggestedBand without a rationale. */
function ruleViolations(outputs) {
    const found = [];
    for (const out of outputs) {
        const task = out.source.id;
        const flag = (dimension, reason) => found.push({ task, dimension, reason });
        const g = out.goalMet;
        if (isMeasured(g)) {
            const { acceptanceMet, deliveryState } = g.subMeasures;
            if (!isMeasured(acceptanceMet)) flag('goalMet', 'goal met is measured without a judged acceptanceMet');
            else if (!isMeasured(deliveryState)) flag('goalMet', 'goal met is measured without a delivery state');
            else if (g.value !== goalMetValue(acceptanceMet.value, deliveryState.value)) {
                flag('goalMet', `goal met ${g.value} is not the acceptanceMet ${acceptanceMet.value} and delivery ${deliveryState.value} value`);
            }
        }
        primaryViolations(out, flag);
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
