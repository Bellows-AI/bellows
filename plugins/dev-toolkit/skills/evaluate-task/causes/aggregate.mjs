#!/usr/bin/env node
// Cause counts over label sets. An intervention counts once per cause it carries; `unknown` is a row, not dropped.
// Usage: node aggregate.mjs <labels.json>...   (exit 2 on unreadable input)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkCauses as checkCauseList, CAUSES, KINDS, primaryCause, UNKNOWN } from './lib.mjs';

const round = (x) => Math.round(x * 1e6) / 1e6;

export const aggregate = (sets) => {
    const causes = Object.fromEntries(CAUSES.map((c) => [c, { count: 0, weighted: 0 }]));
    const primary = Object.fromEntries(CAUSES.map((c) => [c, 0]));
    const kind = Object.fromEntries(KINDS.map((k) => [k, 0]));
    let interventions = 0;
    for (const set of sets) {
        for (const label of set.labels) {
            const problems = checkCauseList(label.intervention, label.causes);
            if (problems.length) throw new Error(problems.join('; '));
            interventions += 1;
            for (const c of label.causes) {
                causes[c.code].count += 1;
                causes[c.code].weighted += c.confidence;
            }
            primary[primaryCause(label)] += 1;
            kind[label.kind] += 1;
        }
    }
    for (const c of Object.values(causes)) c.weighted = round(c.weighted);
    return {
        interventions,
        sources: sets.map((s) => s.source.id).sort(),
        causes,
        primary,
        kind,
        unknownShare:
            interventions === 0
                ? { state: 'unmeasured', reason: 'no intervention was labelled' }
                : { state: 'measured', value: primary[UNKNOWN] / interventions },
    };
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    try {
        const files = process.argv.slice(2);
        if (files.length === 0) throw new Error('usage: node aggregate.mjs <labels.json>...');
        const out = aggregate(files.map((f) => JSON.parse(readFileSync(f, 'utf8'))));
        process.stdout.write(`${JSON.stringify(out, null, 4)}\n`);
    } catch (err) {
        process.stderr.write(`${err.message}\n`);
        process.exit(2);
    }
}
