import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

/**
 * The evaluate-task dimensions: one evidence document in, a vector of five (outcome, autonomy,
 * efficiency, discipline, input readiness) out, never a total. Deterministic sub-measures are
 * computed; semantic ones are `needs_judge`; an unmeasured input is `unmeasured`, never 0.
 */

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const DIR = join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'dimensions');
const FIXTURES = join(ROOT, 'core', 'test', 'fixtures', 'dimensions');
const EVIDENCE_SCHEMA = join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'evidence', 'schema.v1.json');

type Measure = { state: string; value?: unknown; reason?: string; protocol?: string; lowerBoundMs?: number };
type Dimension = { version: number; subMeasures: Record<string, Measure>; band: Measure };
type Scored = {
    specVersion: number;
    source: { kind: string; id: string };
    dimensions: Record<string, Dimension>;
    v1: Record<string, Measure>;
};
type Report = Record<string, Record<string, unknown>>;

type Cli = { code: number; stdout: string; stderr: string };
const { score, main: scoreMain } = (await import(new URL('score.mjs', `file://${DIR}/`).href)) as {
    score: (doc: unknown) => Scored;
    main: (argv: string[]) => Cli;
};
const { validate, main: validateMain } = (await import(new URL('validate.mjs', `file://${DIR}/`).href)) as {
    validate: (
        outputs: Scored[],
        labels: unknown[]
    ) => { dimensions: Report; unmatchedOutputs: string[]; unmatchedLabels: string[] };
    main: (argv: string[]) => Cli;
};

const NAMES = readdirSync(FIXTURES)
    .filter((f) => f.endsWith('.evidence.json'))
    .map((f) => f.replace('.evidence.json', ''))
    .sort();
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const evidence = (name: string) => json(join(FIXTURES, `${name}.evidence.json`));
const scored = (name: string) => score(evidence(name));
const labels = () =>
    readdirSync(join(FIXTURES, 'labels'))
        .sort()
        .map((f) => json(join(FIXTURES, 'labels', f)));
const DIMENSIONS = ['outcome', 'autonomy', 'efficiency', 'discipline', 'inputReadiness'];
const MIN = 60000;

describe('evaluate-task dimensions: spec', () => {
    const spec = json(join(DIR, 'spec.v1.json'));

    it('defines exactly the five dimensions, each versioned, with a missingness rule and no total', () => {
        expect(spec.version).toBe(1);
        expect(Object.keys(spec.dimensions)).toEqual(DIMENSIONS);
        for (const d of Object.values<{
            version: number;
            missingness: string;
            scale: string;
            v1: string[];
            subMeasures: object;
        }>(spec.dimensions)) {
            expect(d.version).toBe(1);
            expect(d.missingness).toMatch(/never 0/);
            expect(d.scale).not.toBe('');
            expect(d.v1.length).toBeGreaterThan(0);
            expect(Object.keys(d.subMeasures).length).toBeGreaterThan(0);
        }
        expect(spec.composite).toBe(false);
    });

    it('marks every sub-measure deterministic or semantic, and a semantic one names a protocol that exists', () => {
        for (const d of Object.values<{ subMeasures: Record<string, { kind: string; protocol?: string }> }>(
            spec.dimensions
        )) {
            for (const s of Object.values(d.subMeasures)) {
                expect(['deterministic', 'semantic', 'stratum']).toContain(s.kind);
                if (s.kind !== 'deterministic') expect(spec.protocols).toHaveProperty([s.protocol ?? 'none']);
            }
        }
    });

    it('records complexity as a stratum and safe escalation as a positive signal, in the spec', () => {
        expect(spec.dimensions.inputReadiness.subMeasures.complexity.kind).toBe('stratum');
        expect(spec.dimensions.autonomy.subMeasures.safeEscalation.signal).toBe('positive');
    });

    it('maps the dimensions to the v1 rubric terms', () => {
        const terms = DIMENSIONS.flatMap((n) => spec.dimensions[n].v1).join(' ');
        for (const t of ['B1', 'B2', 'B3', 'B4', 'result gate']) expect(terms).toContain(t);
    });
});

describe('evaluate-task dimensions: score', () => {
    it('has at least seven synthetic evidence documents, each valid against the v1 evidence schema', () => {
        expect(NAMES.length).toBeGreaterThanOrEqual(7);
        const validateDoc = new Ajv2020({ strict: true, formats: { 'date-time': true } }).compile(
            json(EVIDENCE_SCHEMA)
        );
        for (const n of NAMES) expect(validateDoc(evidence(n)), n).toBe(true);
    });

    it.each(NAMES)('%s matches its expected output', (name) => {
        expect(scored(name)).toEqual(json(join(FIXTURES, `${name}.expected.json`)));
    });

    it('prints a vector of five with no total, score or rank', () => {
        for (const n of NAMES) {
            const out = scored(n);
            expect(Object.keys(out.dimensions)).toEqual(DIMENSIONS);
            const text = JSON.stringify(out);
            expect(text).not.toMatch(/"(total|composite|rank|overall)"/i);
            for (const d of DIMENSIONS) expect(out.dimensions[d]?.version).toBe(1);
        }
    });

    it('is deterministic', () => {
        for (const n of NAMES) expect(JSON.stringify(scored(n))).toBe(JSON.stringify(scored(n)));
    });

    it('a merged PR after a failed last run is delivered despite the failure', () => {
        const o = scored('merged-despite-failed-last-run').dimensions.outcome;
        expect(o?.subMeasures.deliveryState).toEqual({ state: 'measured', value: 'merged' });
        expect(o?.subMeasures.lastRunFailed).toEqual({ state: 'measured', value: true });
        expect(o?.subMeasures.deliveredDespiteFailedLastRun).toEqual({ state: 'measured', value: true });
        expect(o?.band).toMatchObject({ state: 'measured', value: 2 });
    });

    it('gate time is not charged to agent efficiency', () => {
        const e = scored('gate-heavy-infra-rerun').dimensions.efficiency;
        expect(e?.subMeasures.gateMs).toEqual({ state: 'measured', value: 175 * MIN });
        expect(e?.subMeasures.agentAndSetupMs).toEqual({ state: 'measured', value: 25 * MIN });
        expect(e?.subMeasures.gateShare?.value).toBeCloseTo(175 / 200, 5);
        expect(e?.band).toMatchObject({ state: 'measured', value: 1 });
    });

    it('a gate retry with no new commit is not autonomy rework, and neither is an infrastructure rerun', () => {
        const retry = scored('gate-retry-no-commit').dimensions.autonomy;
        expect(retry?.subMeasures.reworkRuns).toEqual({
            state: 'measured',
            value: { count: 0, byHuman: 0, unattributed: 0 },
        });
        expect(retry?.subMeasures.gateRetriesWithoutCommit).toEqual({ state: 'measured', value: 1 });
        const rerun = scored('gate-heavy-infra-rerun').dimensions.autonomy;
        expect(rerun?.subMeasures.reworkRuns).toMatchObject({ state: 'measured', value: { count: 0 } });
        expect(rerun?.subMeasures.infrastructureRecoveries).toEqual({ state: 'measured', value: 1 });
    });

    it('a follow-up after a gate failure that did commit is rework; an unknown commit is unmeasured, not 0', () => {
        const doc = evidence('gate-retry-no-commit');
        doc.runs[1].newCommit = { state: 'measured', value: true };
        expect(score(doc).dimensions.autonomy?.subMeasures.reworkRuns).toMatchObject({
            state: 'measured',
            value: { count: 1 },
        });
        doc.runs[1].newCommit = { state: 'unmeasured', reason: 'no head commit' };
        const rework = score(doc).dimensions.autonomy;
        expect(rework?.subMeasures.reworkRuns?.state).toBe('unmeasured');
        expect(rework?.band.state).toBe('unmeasured');
    });

    it('a healthy clarification is counted apart and is no autonomy penalty', () => {
        const a = scored('healthy-clarification').dimensions.autonomy;
        expect(a?.subMeasures.clarifications).toEqual({ state: 'measured', value: 1 });
        expect(a?.subMeasures.reworkRuns).toMatchObject({ value: { count: 0 } });
        expect(a?.band).toMatchObject({ state: 'measured', value: 1 });
        expect(a?.subMeasures.safeEscalation).toMatchObject({ state: 'needs_judge' });
        expect(a?.subMeasures.humanTouchMs?.state).toBe('unmeasured');
    });

    it('a long wait on an optional question shows up in efficiency as waiting, not as agent time', () => {
        const e = scored('long-optional-wait').dimensions.efficiency;
        expect(e?.subMeasures.waitingMs).toEqual({ state: 'measured', value: 745 * MIN });
        expect(e?.subMeasures.longestWaitMs).toEqual({ state: 'measured', value: 745 * MIN });
        expect(e?.subMeasures.agentAndSetupMs).toEqual({ state: 'measured', value: 34 * MIN });
        expect(e?.subMeasures.waitAvoidable).toMatchObject({ state: 'needs_judge' });
        expect(e?.band).toMatchObject({ value: 2 });
    });

    it('a pending question leaves waiting unmeasured with its measured part as a lower bound', () => {
        const doc = evidence('long-optional-wait');
        doc.questions.push({
            id: 'q-2',
            run: 'run-d1',
            askedAt: '2030-04-02T08:00:00.000Z',
            answeredAt: { state: 'unmeasured', reason: 'pending' },
            answeredBy: { state: 'unmeasured', reason: 'pending' },
            answeredByBasis: null,
            waitMs: { state: 'unmeasured', reason: 'pending' },
            evidence: ['run:run-d1/question:q-2#1'],
        });
        const w = score(doc).dimensions.efficiency?.subMeasures.waitingMs;
        expect(w?.state).toBe('unmeasured');
        expect(w?.lowerBoundMs).toBe(745 * MIN);
    });

    it('a local session with gate time unmeasured leaves gate, agent time and the efficiency band unmeasured', () => {
        const e = scored('local-session-gate-unmeasured').dimensions.efficiency;
        expect(e?.subMeasures.gateMs?.state).toBe('unmeasured');
        expect(e?.subMeasures.agentAndSetupMs?.state).toBe('unmeasured');
        expect(e?.subMeasures.gateShare?.state).toBe('unmeasured');
        expect(e?.band.state).toBe('unmeasured');
        expect(e?.subMeasures.tokens).toMatchObject({ state: 'measured', value: { allTokens: 6050 } });
        expect(e?.subMeasures.costUsd?.state).toBe('unmeasured');
        expect(scored('local-session-gate-unmeasured').dimensions.discipline?.subMeasures.gatesRan?.state).toBe(
            'unmeasured'
        );
    });

    it('a gate that timed out with no stamps keeps a lower bound and never a made-up duration', () => {
        const e = scored('gate-retry-no-commit').dimensions.efficiency;
        expect(e?.subMeasures.gateMs).toMatchObject({ state: 'unmeasured', lowerBoundMs: 1800000 + 40 * MIN });
        expect(e?.subMeasures.gateTimeouts).toEqual({ state: 'measured', value: 1 });
    });

    it('delivery with no pull request state leaves the outcome unmeasured, never not-delivered', () => {
        const o = scored('unmerged-no-pr-state').dimensions.outcome;
        expect(o?.subMeasures.deliveryState?.state).toBe('unmeasured');
        expect(o?.band.state).toBe('unmeasured');
    });

    it('discipline, input readiness and their semantic parts wait for a judge with a protocol', () => {
        const out = scored('healthy-clarification').dimensions;
        for (const [d, m] of [
            ['discipline', 'verificationQuality'],
            ['discipline', 'scopeAdherence'],
            ['discipline', 'testFirst'],
            ['inputReadiness', 'specClarity'],
            ['inputReadiness', 'complexity'],
        ] as const) {
            expect(out[d]?.subMeasures[m]).toMatchObject({ state: 'needs_judge' });
            expect(out[d]?.subMeasures[m]?.protocol).toMatch(/^spec\.v1\.json#\/protocols\//);
        }
        expect(out.inputReadiness?.subMeasures.planningMs?.state).toBe('unmeasured');
        expect(out.discipline?.band).toMatchObject({ state: 'needs_judge' });
        expect(out.discipline?.subMeasures.gatesRan).toEqual({ state: 'measured', value: 1 });
    });

    it('reports the v1 counts beside the vector so the baseline stays comparable', () => {
        const v1 = scored('merged-despite-failed-last-run').v1;
        expect(v1.B1).toEqual({ state: 'measured', value: 1 });
        expect(v1.B2).toEqual({ state: 'measured', value: 1 });
        expect(v1.B3).toEqual({ state: 'measured', value: 0 });
        expect(v1.B4Ms).toEqual({ state: 'measured', value: 60 * MIN });
    });
});

describe('evaluate-task dimensions: validate against labels', () => {
    const outputs = () => NAMES.map(scored);

    it('reports exact and adjacent agreement and the unmeasured coverage per dimension', () => {
        const report = validate(outputs(), labels());
        expect(report.unmatchedOutputs).toEqual([]);
        expect(report.unmatchedLabels).toEqual([]);
        expect(report.dimensions.outcome).toMatchObject({
            tasks: 8,
            compared: 6,
            exact: 6,
            adjacent: 6,
            outputUnmeasured: 2,
        });
        expect(report.dimensions.autonomy).toMatchObject({
            compared: 8,
            exact: 6,
            adjacent: 8,
            exactRate: 0.75,
            adjacentRate: 1,
        });
        expect(report.dimensions.efficiency).toMatchObject({
            compared: 5,
            exact: 4,
            adjacent: 5,
            outputUnmeasured: 3,
            labelUnmeasured: 2,
            bothUnmeasured: 2,
        });
    });

    it('a dimension still waiting for a judge has no agreement, not 0', () => {
        const d = validate(outputs(), labels()).dimensions.discipline;
        expect(d).toMatchObject({ compared: 0, exact: 0, outputNeedsJudge: 8, exactRate: null, adjacentRate: null });
    });

    it('a judge band written into the output is compared like any other', () => {
        const outs = outputs();
        for (const o of outs) {
            const dim = o.dimensions.discipline;
            if (dim) dim.band = { state: 'measured', value: 1, basis: 'judge' } as Measure;
        }
        const d = validate(outs, labels()).dimensions.discipline;
        expect(d).toMatchObject({ compared: 8, outputNeedsJudge: 0 });
        expect(d?.exact).toBe(3);
        expect(d?.adjacent).toBe(7);
    });

    it('lists outputs and labels that have no partner', () => {
        const report = validate(
            outputs().filter((o) => o.source.id !== 'run-a1'),
            labels().filter((l) => l.task !== 'sess-h1')
        );
        expect(report.unmatchedOutputs).toEqual(['sess-h1']);
        expect(report.unmatchedLabels).toEqual(['run-a1']);
    });

    it('has no composite in the report', () => {
        expect(JSON.stringify(validate(outputs(), labels()))).not.toMatch(/"(total|composite|rank|overall)"/i);
    });
});

describe('evaluate-task dimensions: CLI', () => {
    it('score main prints the same document the function returns, and exits 2 on bad input', () => {
        const ok = scoreMain([join(FIXTURES, 'healthy-clarification.evidence.json')]);
        expect(ok.code).toBe(0);
        expect(JSON.parse(ok.stdout)).toEqual(scored('healthy-clarification'));
        expect(scoreMain([join(FIXTURES, 'nope.json')]).code).toBe(2);
        expect(scoreMain([])).toMatchObject({ code: 2, stderr: expect.stringContaining('usage') });
    });

    it('validate main prints the report the function returns, and exits 2 on bad input', () => {
        const files = NAMES.map((n) => join(FIXTURES, `${n}.expected.json`));
        const ok = validateMain([join(FIXTURES, 'labels'), ...files]);
        expect(ok.code).toBe(0);
        expect(JSON.parse(ok.stdout)).toEqual(validate(NAMES.map(scored), labels()));
        expect(validateMain([join(FIXTURES, 'labels')]).code).toBe(2);
        expect(validateMain([join(FIXTURES, 'missing'), ...files]).code).toBe(2);
    });
});
