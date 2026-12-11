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
    wall?: number | undefined;
    tokens?: number;
    /** The pull request state is unmeasured, so whether it delivered is unknown. */
    unknownDelivery?: boolean;
    /** The pull request is still open: delivered nowhere, and its wait has no end. */
    open?: boolean;
    /** The complexity stratum and the judged acceptance the manifest carries. */
    complexity?: string | undefined;
    accept?: string | undefined;
};
const T_START = '2030-01-02T00:00:00.000Z';
/** Every run ends here, the next starts here and the pull request is settled here: nothing waited on a person. */
const T_END = '2030-01-02T01:00:00.000Z';
const prStateOf = (s: Spec) =>
    s.unknownDelivery ? unm : meas(s.open ? 'open' : s.merged === false ? 'closed' : 'merged');
const synthRun = (s: Spec, index: number, kind: string, actor: string) => ({
    id: `${s.id}-r${index}`,
    index,
    kind,
    actor,
    status: 'succeeded',
    createdAt: meas(index === 0 ? T_START : T_END),
    finishedAt: meas(T_END),
    failure: { class: 'none' },
    newCommit: unm,
});
const synth = (s: Spec) => ({
    schemaVersion: 1,
    source: { kind: 'board', id: s.id },
    task: { startedAt: meas(T_START), endedAt: meas('2030-01-03T00:00:00.000Z'), evidence: [] },
    delivery: {
        prState: prStateOf(s),
        mergedAt: !s.unknownDelivery && !s.open && s.merged !== false ? meas(T_END) : unm,
        mergedBy: !s.unknownDelivery && !s.open && s.merged !== false ? meas('automation') : unm,
        ...(!s.unknownDelivery && s.merged === false ? { closedAt: meas(T_END) } : {}),
    },
    runs: [
        synthRun(s, 0, 'first', s.human ? 'human' : 'automation'),
        ...(s.human ? [synthRun(s, 1, 'follow_up', 'human')] : []),
    ],
    gates: unm,
    events: [],
    questions: [],
    variant: s.model
        ? { executor: meas('exec-a'), model: meas(s.model), skillVersion: unm }
        : { executor: unm, model: unm, skillVersion: unm },
    cost: {
        wallClockMs: s.wall === undefined ? unm : meas(s.wall),
        setupMs: unm,
        gateMs: unm,
        gateMsLowerBound: unm,
        agentTurns: unm,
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

describe('variants: goal met, system time and cost per complexity stratum', () => {
    const prices = json(join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'cost', 'prices.v1.json'));
    const MIN = 60000;
    /** A task of `minutes` runner time, `usd` of model cost, goal met when `accept` is met and the PR merged. */
    const task = (
        id: string,
        model: string,
        spend: { minutes: number | null; usd: number | null },
        extra: Partial<Spec> = {}
    ): Spec => ({
        id,
        model,
        complexity: 'small',
        accept: 'met',
        wall: spend.minutes === null ? undefined : spend.minutes * MIN,
        usd: spend.usd,
        ...extra,
    });
    const group = (model: string, minutes: number[], usd: number[], extra: Partial<Spec> = {}) =>
        minutes.map((m, i) => task(`${model}${i}`, model, { minutes: m, usd: usd[i] ?? null }, extra));
    const by = (specsIn: Spec[], key = 'model', minN = 3) =>
        lib.buildReport({
            docs: specsIn.map((x) => ({ file: `${x.id}.json`, doc: synth(x) })),
            manifest: {
                tasks: Object.fromEntries(
                    specsIn.map((x) => [x.id, { complexity: x.complexity, acceptanceMet: x.accept }])
                ),
            },
            minN,
            by: key,
        }) as Report;
    const stratum = (r: Report, key = 'small') => r.variants.strata.find((x: Estimate) => x.key === key) as Estimate;
    const v = (r: Report, key: string, st = 'small') =>
        (stratum(r, st).rows as Estimate[]).find((x: Estimate) => x.key === key) as Estimate;
    // The model cost is as given; compute is runner minutes at the file's rate; no human touch (a bot merged it).
    const total = (minutes: number, usd: number) => usd + minutes * prices.rates.computePerMinuteUsd;

    it('reports the goal-met rate: met over the tasks with a goal-met value, partly and not_met counted apart', () => {
        const r = by([
            ...group('m', [10, 10, 10], [1, 1, 1]),
            task('p1', 'm', { minutes: 10, usd: 1 }, { accept: 'partly' }),
            task('n1', 'm', { minutes: 10, usd: 1 }, { accept: 'not_met' }),
            task('c1', 'm', { minutes: 10, usd: 1 }, { merged: false }),
            task('o1', 'm', { minutes: 10, usd: 1 }, { open: true }),
        ]);
        expect(v(r, 'm').goalMet).toMatchObject({ met: 3, partly: 2, not_met: 2, unmeasured: 0, n: 7, rate: 0.4286 });
    });

    it('a task with no judged acceptance in the manifest is needs_judge, left out of the rate and counted', () => {
        const r = by([
            ...group('m', [10, 10, 10], [1, 1, 1]),
            task('j1', 'm', { minutes: 10, usd: 1 }, { accept: undefined }),
        ]);
        expect(v(r, 'm').goalMet).toMatchObject({ met: 3, n: 3, unmeasured: 1, rate: 1 });
    });

    it('an unmeasured PR state leaves goal met unmeasured, never not_met', () => {
        const r = by([
            ...group('m', [10, 10, 10], [1, 1, 1]),
            task('u1', 'm', { minutes: 10, usd: 1 }, { unknownDelivery: true }),
        ]);
        expect(v(r, 'm').goalMet).toMatchObject({ met: 3, not_met: 0, unmeasured: 1, n: 3 });
    });

    it('reports median and p90 of system time and total dollars per variant', () => {
        const r = by(group('m', [10, 20, 30, 40, 50], [1, 2, 3, 4, 5]));
        expect(v(r, 'm').systemMs).toMatchObject({
            status: 'ok',
            n: 5,
            unmeasured: 0,
            median: 30 * MIN,
            p90: 50 * MIN,
        });
        const dollars = [10, 20, 30, 40, 50].map((m, i) => total(m, i + 1));
        expect(v(r, 'm').totalUsd.median).toBeCloseTo(dollars[2] as number, 5);
        expect(v(r, 'm').totalUsd.p90).toBeCloseTo(dollars[4] as number, 5);
    });

    it('p90 is the nearest rank: the 9th of 10', () => {
        const r = by(group('m', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], new Array(10).fill(1)));
        expect(v(r, 'm').systemMs).toMatchObject({ median: 5.5 * MIN, p90: 9 * MIN });
    });

    it('excludes an unmeasured value from the medians and shows how many, never counting it as 0', () => {
        const r = by([
            ...group('m', [10, 20, 30, 40, 50], [1, 2, 3, 4, 5]),
            task('x1', 'm', { minutes: null, usd: null }),
            task('x2', 'm', { minutes: 30, usd: null }),
        ]);
        expect(v(r, 'm').systemMs).toMatchObject({ n: 6, unmeasured: 1, median: 30 * MIN });
        // x1 has no wall clock and x2 no model cost: neither has a total, and neither is a 0 in the median
        expect(v(r, 'm').totalUsd).toMatchObject({ n: 5, unmeasured: 2 });
        expect(v(r, 'm').totalUsd.median).toBeCloseTo(total(30, 3), 5);
    });

    it('withholds a median when too few tasks are measured, and says so', () => {
        const r = by(group('m', [10, 20], [1, 2]));
        expect(v(r, 'm').systemMs).toMatchObject({ status: 'n_below_min', n: 2, median: null, p90: null });
        expect(v(r, 'm').goalMet).toMatchObject({ rate: null });
        expect(v(r, 'm').pareto).toBeNull();
    });

    it('marks the Pareto front on system time and dollars among goal-met tasks, and only membership', () => {
        const r = by([
            ...group('fast', [10, 10, 10], [1, 1, 1]),
            ...group('slow', [60, 60, 60], [5, 5, 5]),
            ...group('thrifty', [30, 30, 30], [0.1, 0.1, 0.1]),
        ]);
        expect(v(r, 'fast').pareto).toBe(true);
        expect(v(r, 'slow').pareto).toBe(false);
        expect(v(r, 'thrifty').pareto).toBe(true);
        expect(JSON.stringify(r.variants)).not.toMatch(/rank|score/i);
    });

    it('draws the front from goal-met tasks only: a cheap fast task that missed the goal does not count', () => {
        const r = by([
            ...group('a', [20, 20, 20], [2, 2, 2]),
            ...group('b', [60, 60, 60], [6, 6, 6]),
            ...group('b', [1, 1, 1], [0.01, 0.01, 0.01], { accept: 'not_met' }).map((t) => ({ ...t, id: `${t.id}x` })),
        ]);
        expect(v(r, 'b').frontPoint).toMatchObject({ n: 3, systemMsMedian: 60 * MIN });
        expect(v(r, 'a').pareto).toBe(true);
        expect(v(r, 'b').pareto).toBe(false);
    });

    it('a variant with no goal-met task has no front point and no Pareto verdict', () => {
        const r = by([
            ...group('a', [20, 20, 20], [2, 2, 2]),
            ...group('z', [5, 5, 5], [0.1, 0.1, 0.1], { accept: 'not_met' }),
        ]);
        expect(v(r, 'z').frontPoint).toMatchObject({ n: 0, systemMsMedian: null, totalUsdMedian: null });
        expect(v(r, 'z').pareto).toBeNull();
        expect(v(r, 'a').pareto).toBe(true);
    });

    it('groups by complexity stratum: variants are compared only within one', () => {
        const r = by([
            ...group('a', [10, 10, 10], [1, 1, 1]),
            ...group('b', [20, 20, 20], [2, 2, 2]),
            ...group('a', [100, 100, 100], [9, 9, 9], { complexity: 'large' }).map((t) => ({ ...t, id: `${t.id}L` })),
            ...group('b', [50, 50, 50], [3, 3, 3], { complexity: 'large' }).map((t) => ({ ...t, id: `${t.id}L` })),
        ]);
        expect(r.variants.strata.map((x: Estimate) => x.key)).toEqual(['large', 'small']);
        expect(v(r, 'a', 'small').pareto).toBe(true);
        expect(v(r, 'b', 'small').pareto).toBe(false);
        // in the large stratum the order flips: b dominates a
        expect(v(r, 'a', 'large').pareto).toBe(false);
        expect(v(r, 'b', 'large').pareto).toBe(true);
        expect(v(r, 'a', 'small').n).toBe(3);
    });

    it('a task with no complexity in the manifest is in the unassigned stratum, not mixed into another', () => {
        const r = by([
            ...group('a', [10, 10, 10], [1, 1, 1]),
            ...group('a', [90, 90, 90], [1, 1, 1], { complexity: undefined }).map((t) => ({ ...t, id: `${t.id}u` })),
        ]);
        expect(r.variants.strata.map((x: Estimate) => x.key)).toEqual(['small', 'unassigned']);
    });

    it('human touches are priced from the touch minutes and the hourly rate', () => {
        const r = by(group('h', [10, 10, 10], [1, 1, 1], { human: true }));
        const per = (prices.rates.minutesPerTouch * prices.rates.humanHourlyUsd) / 60;
        expect(v(r, 'h').totalUsd.median).toBeCloseTo(total(10, 1) + per, 3);
    });

    it('a missing variant field is the variant unknown, not dropped', () => {
        const r = by([
            ...group('a', [10, 10, 10], [1, 1, 1]),
            { id: 'k1', complexity: 'small' },
            { id: 'k2', complexity: 'small' },
        ]);
        expect(v(r, 'unknown')).toMatchObject({ n: 2, status: 'n_below_min', pareto: null });
        expect(
            by(group('a', [10, 10, 10], [1, 1, 1]), 'executor').variants.strata[0].rows.map((x: Estimate) => x.key)
        ).toEqual(['exec-a']);
        expect(
            by(group('a', [10, 10, 10], [1, 1, 1]), 'skill-version').variants.strata[0].rows.map((x: Estimate) => x.key)
        ).toEqual(['unknown']);
    });

    it('states the price table and the rates it used', () => {
        const r = by(group('a', [10, 10, 10], [1, 1, 1]));
        expect(r.variants.priceTable).toMatchObject({ version: prices.version, date: prices.date });
        expect(r.variants.rates).toEqual(prices.rates);
        const md = lib.renderMarkdown(r);
        expect(md).toMatch(/Price table v1/);
        expect(md).toMatch(/baseline/);
        expect(md).toMatch(/### small/);
        expect(md).toMatch(/\| Variant \| n \| Goal met \|/);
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
