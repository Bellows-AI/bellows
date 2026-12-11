#!/usr/bin/env node
// Compares two label sets for the same evidence document: a human and a judge, or two judge runs.
// Usage: node agreement.mjs <labels-a.json> <labels-b.json>   (exit 2 on unreadable input)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CAUSES, primaryCause, UNKNOWN } from './lib.mjs';

const unmeasured = (reason) => ({ state: 'unmeasured', reason });
const ratio = (num, den, reason) => (den === 0 ? unmeasured(reason) : { state: 'measured', value: num / den });
const byRef = (set) => new Map(set.labels.map((l) => [l.intervention, l]));
const codes = (label) => new Set(label.causes.map((c) => c.code));

/** Cohen's kappa over the primary cause; unmeasured when there is nothing to compare or chance agreement is total. */
const kappa = (pairs) => {
    const n = pairs.length;
    if (n === 0) return unmeasured('no intervention was labelled by both');
    const count = (pick) => {
        const m = new Map();
        for (const p of pairs) m.set(pick(p), (m.get(pick(p)) ?? 0) + 1);
        return m;
    };
    const a = count((p) => p[0]);
    const b = count((p) => p[1]);
    const po = pairs.filter(([x, y]) => x === y).length / n;
    let pe = 0;
    for (const [code, ca] of a) pe += (ca / n) * ((b.get(code) ?? 0) / n);
    if (pe === 1) return unmeasured('both sides used one cause for every intervention, so chance agreement is total');
    return { state: 'measured', value: (po - pe) / (1 - pe) };
};

export const agreement = (a, b) => {
    const left = byRef(a);
    const right = byRef(b);
    const refs = [...left.keys()].filter((r) => right.has(r)).sort();
    const pairs = refs.map((r) => [left.get(r), right.get(r)]);
    const n = pairs.length;

    const perCause = {};
    for (const code of CAUSES) {
        const cell = { both: 0, onlyA: 0, onlyB: 0, neither: 0 };
        for (const [x, y] of pairs) {
            const inA = codes(x).has(code);
            const inB = codes(y).has(code);
            if (inA && inB) cell.both += 1;
            else if (inA) cell.onlyA += 1;
            else if (inB) cell.onlyB += 1;
            else cell.neither += 1;
        }
        perCause[code] = { ...cell, agreement: n === 0 ? unmeasured('no intervention was labelled by both') : (cell.both + cell.neither) / n };
    }

    const sameSet = pairs.filter(([x, y]) => {
        const cx = codes(x);
        const cy = codes(y);
        return cx.size === cy.size && [...cx].every((c) => cy.has(c));
    }).length;
    const kindAgreed = pairs.filter(([x, y]) => x.kind === y.kind).length;
    const isUnknown = (l) => primaryCause(l) === UNKNOWN;

    return {
        interventions: n,
        onlyA: [...left.keys()].filter((r) => !right.has(r)).sort(),
        onlyB: [...right.keys()].filter((r) => !left.has(r)).sort(),
        perCause,
        exactSet: ratio(sameSet, n, 'no intervention was labelled by both'),
        primaryKappa: kappa(pairs.map(([x, y]) => [primaryCause(x), primaryCause(y)])),
        kind: { compared: n, agreed: kindAgreed, agreement: n === 0 ? unmeasured('no intervention was labelled by both') : kindAgreed / n },
        unknown: {
            a: pairs.filter(([x]) => isUnknown(x)).length,
            b: pairs.filter(([, y]) => isUnknown(y)).length,
            both: pairs.filter(([x, y]) => isUnknown(x) && isUnknown(y)).length,
            interventions: n,
        },
    };
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    try {
        const [fa, fb] = process.argv.slice(2);
        if (!fa || !fb) throw new Error('usage: node agreement.mjs <labels-a.json> <labels-b.json>');
        const read = (f) => JSON.parse(readFileSync(f, 'utf8'));
        process.stdout.write(`${JSON.stringify(agreement(read(fa), read(fb)), null, 4)}\n`);
    } catch (err) {
        process.stderr.write(`${err.message}\n`);
        process.exit(2);
    }
}
