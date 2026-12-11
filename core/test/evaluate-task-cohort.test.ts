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

    it('cost per delivered task counts failed and abandoned tasks; an unmeasured cost is left out', () => {
        const small = m(build(), 'small', 'cost_per_delivered_wall_clock_ms');
        // measured wall clock of the 8 small tasks (t04 has none): 30+40+120+200+90+150+60+45 min over 6 delivered
        expect(small).toMatchObject({ n: 8, unmeasured: 1, delivered: 6 });
        expect(small.value).toBe(((30 + 40 + 120 + 200 + 90 + 150 + 60 + 45) * 60000) / 6);
        expect(m(build(), 'small', 'cost_per_delivered_tokens')).toMatchObject({ unmeasured: 1 });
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
        expect(ids).toEqual(Object.keys(row(build(), 'overall').metrics));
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
