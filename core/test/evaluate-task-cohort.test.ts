import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

/**
 * The evaluate-task cohort report: a directory of v1 evidence documents plus a manifest in, one
 * deterministic report out. Denominators, exclusions and `unmeasured` columns are pinned against a
 * synthetic cohort; nothing here reads a clock, the network or a real board. It runs in-process.
 */

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const COHORT = join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'cohort');
const FIXTURES = join(ROOT, 'core', 'test', 'fixtures', 'cohort');
const EVIDENCE = join(FIXTURES, 'evidence');
const SCHEMA = join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'evidence', 'schema.v1.json');

type Estimate = Record<string, any>;
type Row = { key: string; smallN: boolean; cohort: Record<string, any>; metrics: Record<string, Estimate> };
type Report = {
    cohort: Record<string, any>;
    strata: Row[];
    versions: Record<string, any>;
    [k: string]: any;
};

const lib = (await import(new URL(`file://${join(COHORT, 'report.mjs')}`).href)) as any;
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const manifest = () => json(join(FIXTURES, 'manifest.json'));
const defects = () => json(join(FIXTURES, 'defects.json'));
const build = (opts: Record<string, unknown> = {}): Report =>
    lib.buildReport({ docs: lib.loadDocs(EVIDENCE), manifest: manifest(), ...opts });
const row = (r: Report, key: string): Row => {
    const found = r.strata.find((s) => s.key === key);
    if (!found) throw new Error(key);
    return found;
};

describe('cohort fixtures', () => {
    it('are at least 15 schema-valid v1 evidence documents', () => {
        const ajv = new Ajv2020({ strict: true, formats: { 'date-time': true } });
        const validate = ajv.compile(json(SCHEMA));
        const files = readdirSync(EVIDENCE).filter((f) => f.endsWith('.json'));
        expect(files.length).toBeGreaterThanOrEqual(15);
        for (const f of files) expect(validate(json(join(EVIDENCE, f))), f).toBe(true);
    });
});

describe('statistics', () => {
    it.each([
        [8, 10, [0.4902, 0.9433]],
        [0, 5, [0, 0.4345]],
        [5, 5, [0.5655, 1]],
        [50, 100, [0.4038, 0.5962]],
    ])('Wilson %i/%i matches the known interval', (k, n, expected) => {
        expect(lib.wilson(k, n)).toEqual(expected);
    });

    it('Wilson of an empty denominator is null, never 0', () => {
        expect(lib.wilson(0, 0)).toBeNull();
    });

    it('a bootstrap repeats with its seed and moves with another', () => {
        const xs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 40];
        const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
        const a = lib.bootstrap(xs, mean, { seed: 7, resamples: 500, level: 0.95 });
        expect(lib.bootstrap(xs, mean, { seed: 7, resamples: 500, level: 0.95 })).toEqual(a);
        expect(lib.bootstrap(xs, mean, { seed: 8, resamples: 500, level: 0.95 })).not.toEqual(a);
        expect(a[0]).toBeLessThanOrEqual(mean(xs));
        expect(a[1]).toBeGreaterThanOrEqual(mean(xs));
    });
});

describe('cohort accounting', () => {
    it('counts every document into exactly one bucket', () => {
        const c = build().cohort;
        expect(c.documents).toBe(23);
        expect(c.outsideWindow).toBe(1);
        expect(c.unwindowed).toBe(1);
        expect(c.inCohort).toBe(21);
        expect(c.excluded).toEqual({ archived: 1, kind_plan: 1, kind_spike: 1, not_delivered_by_design: 1 });
        expect(c.inScope).toBe(17);
    });

    it('sizes each stratum, and flags the one below the minimum', () => {
        const r = build();
        expect(r.strata.map((s) => [s.key, s.cohort.inScope, s.smallN])).toEqual([
            ['overall', 17, false],
            ['large', 6, false],
            ['medium', 2, true],
            ['small', 9, false],
        ]);
    });

    it('a window by task start selects on the start stamp', () => {
        const m = {
            ...manifest(),
            window: { by: 'start', from: '2030-01-01T00:00:00.000Z', to: '2030-01-10T00:00:00.000Z' },
        };
        expect(build({ manifest: m }).cohort.inCohort).toBe(8);
    });

    it('a pinned rubric version drops tasks scored under another or none', () => {
        const m = manifest();
        m.rubricVersion = 'v1';
        m.tasks['task-t01'].rubricVersion = 'v1';
        m.tasks['task-t02'].rubricVersion = 'v2';
        const r = build({ manifest: m });
        expect(r.cohort.rubricExcluded).toBe(20);
        expect(r.cohort.inCohort).toBe(1);
        expect(r.versions.rubric).toEqual({ unrecorded: 21, v1: 1, v2: 1 });
    });

    it('reports the schema and rubric versions seen', () => {
        expect(build().versions).toEqual({ schema: { 1: 23 }, rubric: { unrecorded: 23 } });
    });
});

describe('metric denominators', () => {
    const m = (r: Report, key: string, id: string) => row(r, key).metrics[id] as Estimate;

    it('delivery rate: tasks with a measured PR state; local sessions are unmeasured, not failed', () => {
        const r = build();
        expect(m(r, 'overall', 'delivery_rate')).toMatchObject({ numerator: 11, n: 15, unmeasured: 2 });
        expect(m(r, 'small', 'delivery_rate')).toMatchObject({ numerator: 7, n: 9, unmeasured: 0 });
        expect(m(r, 'small', 'delivery_rate').interval).toEqual(lib.wilson(7, 9));
    });

    it('first-pass yield: gate-only retries and an infra resumption are not corrections', () => {
        const r = build();
        expect(m(r, 'small', 'first_pass_yield')).toMatchObject({ numerator: 6, n: 9 });
        expect(m(r, 'overall', 'first_pass_yield')).toMatchObject({ numerator: 8, n: 15, unmeasured: 2 });
    });

    it('autonomous delivery: human retries, answers and follow-ups break it, an automation retry does not', () => {
        const r = build();
        expect(m(r, 'overall', 'autonomous_delivery_rate')).toMatchObject({ numerator: 5, n: 15, unmeasured: 2 });
    });

    it('rework: corrections per delivered task, with a mean and a median', () => {
        const small = m(build(), 'small', 'rework');
        expect(small).toMatchObject({ n: 7, unmeasured: 0, mean: 0.1429, median: 0 });
        expect(small.meanInterval).toHaveLength(2);
        expect(m(build(), 'overall', 'rework')).toMatchObject({ n: 11, mean: 0.3636, median: 0 });
    });

    it('cost per delivered task counts failed and abandoned tasks; one unmeasured cost makes it a lower bound, never a value', () => {
        const small = m(build(), 'small', 'cost_per_delivered_wall_clock_ms');
        // measured wall clock of the 8 small tasks (t04 has none): 30+40+120+200+90+150+60+45 min; 7 delivered in all
        expect(small).toMatchObject({ status: 'unmeasured', n: 8, unmeasured: 1, value: null, interval: null });
        expect(small.lowerBound).toBeCloseTo(((30 + 40 + 120 + 200 + 90 + 150 + 60 + 45) * 60000) / 7, 3);
        expect(m(build(), 'small', 'cost_per_delivered_tokens')).toMatchObject({ status: 'unmeasured', value: null });
    });

    it('escaped defects, human touch time and delivered per engineering hour are unmeasured without a source', () => {
        const r = build();
        for (const id of ['escaped_defects', 'human_touch_time', 'delivered_per_engineering_hour']) {
            expect(m(r, 'small', id)).toMatchObject({ status: 'unmeasured', n: 0, unmeasured: 9, value: null });
            expect(m(r, 'small', id).reason).toEqual(expect.any(String));
        }
    });

    it('escaped defects with a defects file: delivered tasks inside the observation window, orphans flagged', () => {
        const r = build({ defects: defects() });
        const e = m(r, 'overall', 'escaped_defects');
        // delivered 2030-01-02..: observation 30 days to 2030-03-15 -> every delivered task but none late; t01 and t11 escaped
        expect(e).toMatchObject({ numerator: 2, n: 11, unmeasured: 0, orphanDefects: 1 });
        expect(e.interval).toEqual(lib.wilson(2, 11));
    });

    it('autonomous throughput is a per-day count over the window with a bootstrap over days', () => {
        const t = m(build(), 'overall', 'autonomous_throughput');
        expect(t).toMatchObject({ count: 5, days: 31, unmeasured: 2 });
        expect(t.value).toBe(Math.round((5 / 31) * 10000) / 10000);
        expect(t.interval).toHaveLength(2);
    });

    it('withholds an estimate below the minimum n and says so', () => {
        const e = m(build(), 'medium', 'delivery_rate');
        expect(e).toMatchObject({ status: 'n_below_min', n: 2, value: null, interval: null });
        expect(m(build({ minN: 1 }), 'medium', 'delivery_rate').value).toBe(0.5);
    });
});

/** Minimal synthetic evidence documents: just the fields the report reads. */
const unm = { state: 'unmeasured', reason: 'synthetic' };
const meas = (value: unknown) => ({ state: 'measured', value });
type Spec = {
    id: string;
    bucket?: string;
    merged?: boolean;
    human?: boolean;
    usd?: number | null;
    model?: string;
    /** Wall clock and tokens: a number is measured, absent is unmeasured. */
    wall?: number;
    tokens?: number;
    /** The pull request state is unmeasured, so whether it delivered is unknown. */
    unknownDelivery?: boolean;
};
const synth = (s: Spec) => ({
    schemaVersion: 1,
    source: { kind: 'board', id: s.id },
    task: { startedAt: meas('2030-01-02T00:00:00.000Z'), endedAt: meas('2030-01-03T00:00:00.000Z'), evidence: [] },
    delivery: { prState: s.unknownDelivery ? unm : meas(s.merged === false ? 'closed' : 'merged'), mergedAt: unm },
    runs: [
        {
            index: 0,
            kind: 'first',
            actor: s.human ? 'human' : 'automation',
            failure: { class: 'none' },
            newCommit: unm,
        },
        ...(s.human
            ? [{ index: 1, kind: 'follow_up', actor: 'human', failure: { class: 'none' }, newCommit: unm }]
            : []),
    ],
    events: [],
    questions: [],
    variant: s.model
        ? { executor: meas('exec-a'), model: meas(s.model), skillVersion: unm }
        : { executor: unm, model: unm, skillVersion: unm },
    cost: {
        wallClockMs: s.wall === undefined ? unm : meas(s.wall),
        tokens: s.tokens === undefined ? unm : meas({ input: s.tokens, output: 0, cacheRead: 0, cacheCreation: 0 }),
        usd:
            s.usd === null || s.usd === undefined
                ? unm
                : { state: 'measured', value: s.usd, priceTable: { version: 1 } },
    },
});
const cohort = (specs: Spec[], extra: Record<string, unknown> = {}) => {
    const docs = specs.map((s) => ({ file: `${s.id}.json`, doc: synth(s) }));
    const tasks = Object.fromEntries(specs.map((s) => [s.id, { humanTime: s.bucket }]));
    return lib.buildReport({
        docs,
        manifest: { strata: ['humanTime'], tasks, ...extra },
        minN: 3,
    }) as Report;
};
const many = (bucket: string, delivered: number, total: number, prefix: string): Spec[] =>
    Array.from({ length: total }, (_, i) => ({ id: `${prefix}${i}`, bucket, human: i >= delivered }));

describe('autonomy horizon', () => {
    it('is the largest human-time bucket whose autonomous delivery rate is at least 50%', () => {
        const r = cohort([
            ...many('<15m', 3, 3, 'a'),
            ...many('15-60m', 2, 3, 'b'),
            ...many('1-4h', 1, 3, 'c'),
            ...many('>4h', 0, 3, 'd'),
        ]);
        expect(r.autonomyHorizon.status).toBe('ok');
        expect(r.autonomyHorizon.horizon).toBe('15-60m');
        expect(r.autonomyHorizon.buckets.map((b: Estimate) => [b.bucket, b.n, b.autonomous, b.status])).toEqual([
            ['<15m', 3, 3, 'ok'],
            ['15-60m', 3, 2, 'ok'],
            ['1-4h', 3, 1, 'ok'],
            ['>4h', 3, 0, 'ok'],
        ]);
    });

    it('a bucket below the minimum cohort size gives no horizon, and the report says so', () => {
        const r = cohort([...many('<15m', 3, 3, 'a'), ...many('15-60m', 2, 2, 'b')]);
        const h = r.autonomyHorizon;
        expect(h.horizon).toBe('<15m');
        expect(h.buckets[1]).toMatchObject({ bucket: '15-60m', status: 'n_below_min', rate: null });
        expect(lib.renderMarkdown(r)).toContain('cohort too small');
        const none = cohort(many('1-4h', 2, 2, 'c'));
        expect(none.autonomyHorizon).toMatchObject({ status: 'cohort_too_small', horizon: null });
    });

    it('no bucket reaching 50% gives no horizon; unbucketed tasks are unmeasured, never a bucket', () => {
        expect(cohort(many('<15m', 1, 3, 'a')).autonomyHorizon).toMatchObject({ status: 'none_reach', horizon: null });
        const r = cohort([{ id: 'x1' }, { id: 'x2' }]);
        expect(r.autonomyHorizon).toMatchObject({ status: 'unmeasured', horizon: null, unbucketed: 2 });
    });

    it('is the fixture cohort too: no bucket recorded means unmeasured', () => {
        expect(build().autonomyHorizon.status).toBe('unmeasured');
    });
});

describe('cost aggregates: completeness is decided over every in-scope task', () => {
    // five delivered tasks with measured cost, one whose delivery and cost are both unmeasured
    const six = (): Spec[] => [
        ...Array.from({ length: 5 }, (_, i) => ({ id: `d${i}`, bucket: '<15m', wall: 60000, tokens: 100 })),
        { id: 'x1', bucket: '<15m', unknownDelivery: true },
    ];
    it.each(['cost_per_delivered_wall_clock_ms', 'cost_per_delivered_tokens'])(
        '%s is unmeasured with a lower bound, overall and per stratum',
        (id) => {
            const r = cohort(six());
            for (const key of ['overall', '<15m']) {
                const e = row(r, key).metrics[id] as Estimate;
                expect(e, `${key} ${id}`).toMatchObject({ status: 'unmeasured', value: null, interval: null });
                expect(e.lowerBound).not.toBeNull();
            }
        }
    );
});

describe('cost aggregates: every in-scope task is summed, and unknown delivery makes the count unknown', () => {
    // five delivered tasks costing 1 each, one task of unknown delivery costing 100
    const specs = (): Spec[] => [
        ...Array.from({ length: 5 }, (_, i) => ({
            id: `d${i}`,
            bucket: '<15m',
            wall: 1,
            tokens: 1,
            usd: 1,
            model: 'm',
        })),
        { id: 'x1', bucket: '<15m', wall: 100, tokens: 100, usd: 100, model: 'm', unknownDelivery: true },
    ];
    it.each(['cost_per_delivered_wall_clock_ms', 'cost_per_delivered_tokens'])(
        '%s: unmeasured, names the unknown delivery, bounds the value, drops nothing',
        (id) => {
            const r = cohort(specs());
            for (const key of ['overall', '<15m']) {
                const e = row(r, key).metrics[id] as Estimate;
                expect(e, `${key} ${id}`).toMatchObject({ status: 'unmeasured', value: null, interval: null });
                expect(e.reason).toMatch(/1 .*unknown delivery/);
                expect(e.lowerBound).toBeCloseTo(105 / 6, 4);
                expect(e.upperBound).toBe(21);
            }
        }
    );
    it('dollars per variant: unmeasured, bounded, no Pareto verdict', () => {
        const r = lib.buildReport({
            docs: specs().map((s) => ({ file: `${s.id}.json`, doc: synth(s) })),
            manifest: {},
            minN: 3,
            by: 'model',
        }) as Report;
        const x = r.variants.rows[0] as Estimate;
        expect(x).toMatchObject({
            usdStatus: 'unmeasured',
            usdPerDelivered: null,
            usdUpperBoundPerDelivered: 21,
            pareto: null,
        });
        expect(x.usdLowerBoundPerDelivered).toBeCloseTo(105 / 6, 4);
        expect(x.usdReason).toMatch(/1 .*unknown delivery/);
    });
    it('every task known and measured is still ok', () => {
        const r = cohort(specs().slice(0, 5));
        expect(row(r, 'overall').metrics.cost_per_delivered_wall_clock_ms).toMatchObject({ status: 'ok', value: 1 });
    });
});

describe('variants', () => {
    const specs: Spec[] = [
        ...Array.from({ length: 4 }, (_, i) => ({ id: `a${i}`, model: 'cheap', usd: 1 })),
        ...Array.from({ length: 4 }, (_, i) => ({ id: `b${i}`, model: 'strong', usd: 4 })),
        ...Array.from({ length: 4 }, (_, i) => ({ id: `c${i}`, model: 'poor', usd: 5, merged: i === 0 })),
    ];
    const by = (specsIn: Spec[], key = 'model', minN = 3) =>
        lib.buildReport({
            docs: specsIn.map((s) => ({ file: `${s.id}.json`, doc: synth(s) })),
            manifest: {},
            minN,
            by: key,
        }) as Report;
    const v = (r: Report, key: string) => r.variants.rows.find((x: Estimate) => x.key === key) as Estimate;

    it('reports delivery rate and cost per delivered task, and marks only Pareto membership', () => {
        const r = by(specs);
        expect(r.variants.by).toBe('model');
        expect(v(r, 'cheap')).toMatchObject({ n: 4, delivered: 4, deliveryRate: 1, usdPerDelivered: 1, pareto: true });
        expect(v(r, 'strong')).toMatchObject({ usdPerDelivered: 4, pareto: false });
        expect(v(r, 'poor')).toMatchObject({ deliveryRate: 0.25, usdPerDelivered: 20, pareto: false });
        expect(JSON.stringify(r.variants)).not.toMatch(/rank|score|total/i);
    });

    it('keeps a better-but-dearer variant on the front', () => {
        const r = by([
            ...Array.from({ length: 4 }, (_, i) => ({ id: `a${i}`, model: 'cheap', usd: 1, merged: i < 2 })),
            ...Array.from({ length: 4 }, (_, i) => ({ id: `b${i}`, model: 'strong', usd: 4 })),
        ]);
        expect(v(r, 'cheap').pareto).toBe(true);
        expect(v(r, 'strong').pareto).toBe(true);
    });

    it('a model missing from the price table gives unmeasured cost, never zero, and no Pareto verdict', () => {
        const r = by([
            ...specs,
            ...Array.from({ length: 4 }, (_, i) => ({ id: `u${i}`, model: 'unpriced', usd: null })),
        ]);
        expect(v(r, 'unpriced')).toMatchObject({ n: 4, usdPerDelivered: null, usdStatus: 'unmeasured', pareto: null });
        expect(v(r, 'cheap').pareto).toBe(true);
    });

    it('a variant with some unpriced tasks has no cost per delivery and no Pareto verdict, only a labelled lower bound', () => {
        const r = by([
            ...Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, model: 'partial', usd: 1 })),
            ...Array.from({ length: 5 }, (_, i) => ({ id: `f${i}`, model: 'partial', usd: null, merged: false })),
            ...Array.from({ length: 5 }, (_, i) => ({ id: `b${i}`, model: 'full', usd: 2 })),
        ]);
        expect(v(r, 'partial')).toMatchObject({
            usdStatus: 'unmeasured',
            usdPerDelivered: null,
            usdLowerBoundPerDelivered: 1,
            usdUnmeasured: 5,
            pareto: null,
        });
        // the fully priced variant is the only comparable one, and the partial one does not dominate it
        expect(v(r, 'full')).toMatchObject({ usdPerDelivered: 2, usdLowerBoundPerDelivered: null, pareto: true });
        expect(lib.renderMarkdown(r)).toMatch(/lower bound/);
    });

    it('an unpriced task of unknown delivery still makes the variant cost unmeasured, with no Pareto verdict', () => {
        const r = by([
            ...Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, model: 'm', usd: 1 })),
            { id: 'u1', model: 'm', usd: null, unknownDelivery: true },
        ]);
        expect(v(r, 'm')).toMatchObject({
            n: 6,
            usdStatus: 'unmeasured',
            usdPerDelivered: null,
            usdUnmeasured: 1,
            pareto: null,
        });
        expect(v(r, 'm').usdLowerBoundPerDelivered).toBeCloseTo(5 / 6, 4);
    });

    it('a missing variant field is the variant unknown, not dropped; a small variant is withheld', () => {
        const r = by([...specs, { id: 'k1' }, { id: 'k2' }]);
        expect(v(r, 'unknown')).toMatchObject({ n: 2, status: 'n_below_min', deliveryRate: null, pareto: null });
        expect(by(specs, 'executor').variants.rows.map((x: Estimate) => x.key)).toEqual(['exec-a']);
        expect(by(specs, 'skill-version').variants.rows.map((x: Estimate) => x.key)).toEqual(['unknown']);
    });

    it('states the price table version it used', () => {
        const r = by(specs);
        expect(r.variants.priceTable).toMatchObject({ version: 1, date: expect.any(String) });
        expect(lib.renderMarkdown(r)).toMatch(/Price table v1/);
    });

    it('main refuses an unknown --by key', () => {
        expect(lib.main([EVIDENCE, '--by', 'person']).code).toBe(2);
        expect(lib.main([EVIDENCE, '--by', 'model', '--format', 'json']).code).toBe(0);
    });
});

describe('the report', () => {
    it('matches the expected JSON and Markdown', () => {
        const r = build();
        expect(r).toEqual(json(join(FIXTURES, 'expected.report.json')));
        expect(lib.renderMarkdown(r)).toBe(readFileSync(join(FIXTURES, 'expected.report.md'), 'utf8'));
    });

    it('is byte-identical on every run', () => {
        const once = () => lib.main([EVIDENCE, '--manifest', join(FIXTURES, 'manifest.json'), '--format', 'json']);
        expect(once().stdout).toBe(once().stdout);
        expect(once().code).toBe(0);
    });

    it('carries no per-person or per-task breakdown and no names', () => {
        const text = JSON.stringify(build()) + lib.renderMarkdown(build());
        expect(text).not.toMatch(/task-t\d\d|author|actor|mergedBy|@/);
    });

    it('refuses a missing directory and a bad document', () => {
        expect(lib.main(['/nonexistent-dir']).code).toBe(2);
        expect(lib.main([]).code).toBe(2);
    });

    it('ships metrics.v1.json with every metric the report computes', () => {
        const defs = json(join(COHORT, 'metrics.v1.json'));
        const ids = defs.metrics.map((d: { id: string }) => d.id);
        expect(ids).toEqual([...Object.keys(row(build(), 'overall').metrics), 'autonomy_horizon']);
        for (const d of defs.metrics) {
            for (const f of [
                'numerator',
                'denominator',
                'exclusions',
                'missingness',
                'window',
                'strata',
                'uncertainty',
            ]) {
                expect(d[f], `${d.id}.${f}`).toEqual(expect.any(String));
            }
        }
    });
});
