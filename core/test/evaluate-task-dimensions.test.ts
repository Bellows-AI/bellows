import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

/**
 * The evaluate-task measures: one evidence document in, three primary measures (goal met, system
 * time, cost in dollars) and three diagnostics (autonomy, discipline, input readiness) out, never a
 * total of the diagnostics. Deterministic sub-measures are computed; semantic ones are
 * `needs_judge`; an unmeasured input is `unmeasured`, never 0.
 */

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const DIR = join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'dimensions');
const FIXTURES = join(ROOT, 'core', 'test', 'fixtures', 'dimensions');
const EVIDENCE_FIXTURES = join(ROOT, 'core', 'test', 'fixtures', 'evidence');
const EVIDENCE_DIR = join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'evidence');
const EVIDENCE_SCHEMA = join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'evidence', 'schema.v1.json');

type Measure = { state: string; value?: unknown; reason?: string; protocol?: string; lowerBoundMs?: number };
type Dimension = { version: number; subMeasures: Record<string, Measure>; band: Measure };
type Scored = {
    specVersion: number;
    source: { kind: string; id: string };
    goalMet: Measure & { subMeasures: Record<string, Measure> };
    time: Record<string, any>;
    cost: Record<string, any>;
    dimensions: Record<string, Dimension>;
    v1: Record<string, Measure>;
};
type Report = Record<string, Record<string, unknown>>;

type Cli = { code: number; stdout: string; stderr: string };
const { score, main: scoreMain } = (await import(new URL('score.mjs', `file://${DIR}/`).href)) as {
    score: (doc: unknown, judgments?: unknown, prices?: unknown) => Scored;
    main: (argv: string[]) => Cli;
};
const { main: extractMain, extractBoard } = (await import(new URL('extract.mjs', `file://${EVIDENCE_DIR}/`).href)) as {
    main: (argv: string[]) => Cli;
    extractBoard: (input: any) => {
        delivery: Record<string, unknown>;
        runs: unknown[];
        cost: { tokens: any; usd: any };
    };
};
const { validate, main: validateMain } = (await import(new URL('validate.mjs', `file://${DIR}/`).href)) as {
    validate: (
        outputs: Scored[],
        labels: unknown[]
    ) => {
        dimensions: Report;
        ruleViolations: { task: string; dimension: string; reason: string }[];
        unmatchedOutputs: string[];
        unmatchedLabels: string[];
    };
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
const DIMENSIONS = ['autonomy', 'discipline', 'inputReadiness'];
const PRIMARY = ['goalMet', 'time', 'cost'];
const MIN = 60000;
/** inputReadiness changed its complexity scale (S/M/L/XL to human-time buckets), so it and the spec are v2. */
const SCALE_CHANGED_VERSION = 2;
/** The primary measures replaced the outcome and efficiency bands, so the spec is v3. */
const SPEC_VERSION = 3;

describe('evaluate-task dimensions: spec', () => {
    const spec = json(join(DIR, 'spec.v3.json'));

    it('defines the three primary measures, each with a missingness rule, and three diagnostic dimensions', () => {
        expect(Object.keys(spec.primary)).toEqual(PRIMARY);
        for (const p of Object.values<{ version: number; missingness: string; summary: string }>(spec.primary)) {
            expect(p.version).toBe(1);
            expect(p.missingness).toMatch(/never 0/);
            expect(p.summary).not.toBe('');
        }
        expect(spec.dimensions.autonomy.summary).toBeDefined();
        expect(spec.diagnostics).toMatch(/explain time and cost/);
        expect(spec.version).toBe(SPEC_VERSION);
        expect(Object.keys(spec.dimensions)).toEqual(DIMENSIONS);
        for (const d of Object.values<{
            name: string;
            version: number;
            missingness: string;
            scale: string;
            v1: string[];
            subMeasures: object;
        }>(Object.entries(spec.dimensions).map(([name, d]) => ({ ...(d as object), name })) as never)) {
            expect(d.version).toBe(d.name === 'inputReadiness' ? SCALE_CHANGED_VERSION : 1);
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

    it('ships only the current spec version: the retired v1 file is gone', () => {
        expect(readdirSync(DIR).filter((f) => f.startsWith('spec.'))).toEqual(['spec.v3.json']);
    });

    it('the complexity protocol answers with an estimated human-time bucket', () => {
        const answer: string = spec.protocols['complexity-stratum'].answer;
        for (const b of ['<15m', '15-60m', '1-4h', '>4h']) expect(answer).toContain(b);
        expect(answer).not.toMatch(/\bXL\b/);
    });

    it('maps the dimensions to the v1 rubric terms', () => {
        const terms = [...DIMENSIONS.map((n) => spec.dimensions[n]), ...PRIMARY.map((n) => spec.primary[n])]
            .flatMap((d: { v1: string[] }) => d.v1)
            .join(' ');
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

    it('prints goal met, time and cost first, then three diagnostics with no total, score or rank', () => {
        for (const n of NAMES) {
            const out = scored(n);
            expect(Object.keys(out).slice(0, 5)).toEqual(['specVersion', 'source', ...PRIMARY]);
            expect(Object.keys(out.dimensions)).toEqual(DIMENSIONS);
            const text = JSON.stringify(out);
            expect(text).not.toMatch(/"(total|composite|rank|overall)"/i);
            expect(out.specVersion).toBe(SPEC_VERSION);
            for (const d of DIMENSIONS)
                expect(out.dimensions[d]?.version).toBe(d === 'inputReadiness' ? SCALE_CHANGED_VERSION : 1);
        }
    });

    it('is deterministic', () => {
        for (const n of NAMES) expect(JSON.stringify(scored(n))).toBe(JSON.stringify(scored(n)));
    });

    it('a merged PR after a failed last run is delivered despite the failure', () => {
        const o = scored('merged-despite-failed-last-run').goalMet;
        expect(o?.subMeasures.deliveryState).toEqual({ state: 'measured', value: 'merged' });
        expect(o?.subMeasures.lastRunFailed).toEqual({ state: 'measured', value: true });
        expect(o?.subMeasures.deliveredDespiteFailedLastRun).toEqual({ state: 'measured', value: true });
        expect(o).toMatchObject({ state: 'needs_judge' });
    });

    it('gate time is not charged to the agent in the time breakdown', () => {
        const t = scored('gate-heavy-infra-rerun').time;
        expect(t.breakdown.gateMs).toEqual({ state: 'measured', value: 175 * MIN });
        expect(t.breakdown.agentAndSetupMs).toEqual({ state: 'measured', value: 25 * MIN });
        expect(t.breakdown.gateShare?.value).toBeCloseTo(175 / 200, 5);
        expect(t).not.toHaveProperty('band');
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

    it('a long wait on an optional question is human wait, not agent time', () => {
        const t = scored('long-optional-wait').time;
        expect(t.humanWaitParts.questionWaitMs).toEqual({ state: 'measured', value: 745 * MIN });
        expect(t.breakdown.longestWaitMs).toEqual({ state: 'measured', value: 745 * MIN });
        expect(t.breakdown.agentAndSetupMs).toEqual({ state: 'measured', value: 34 * MIN });
        expect(t.subMeasures.waitAvoidable).toMatchObject({ state: 'needs_judge' });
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
        const w = score(doc).time.humanWaitParts.questionWaitMs;
        expect(w?.state).toBe('unmeasured');
        expect(w?.lowerBoundMs).toBe(745 * MIN);
    });

    it('a local session with gate time unmeasured leaves gate and agent time unmeasured, and never blocks system time', () => {
        const t = scored('local-session-gate-unmeasured').time;
        expect(t.breakdown.gateMs?.state).toBe('unmeasured');
        expect(t.breakdown.agentAndSetupMs?.state).toBe('unmeasured');
        expect(t.breakdown.gateShare?.state).toBe('unmeasured');
        expect(t.breakdown.tokens).toMatchObject({ state: 'measured', value: { allTokens: 6050 } });
        expect(scored('local-session-gate-unmeasured').cost.modelUsd.state).toBe('unmeasured');
        expect(scored('local-session-gate-unmeasured').dimensions.discipline?.subMeasures.gatesRan?.state).toBe(
            'unmeasured'
        );
    });

    it('a gate that timed out with no stamps keeps a lower bound and never a made-up duration', () => {
        const e = scored('gate-retry-no-commit').time.breakdown;
        expect(e.gateMs).toMatchObject({ state: 'unmeasured', lowerBoundMs: 1800000 + 40 * MIN });
        expect(e.gateTimeouts).toEqual({ state: 'measured', value: 1 });
    });

    it('delivery with no pull request state leaves goal met unmeasured, never not_met', () => {
        const o = scored('unmerged-no-pr-state').goalMet;
        expect(o.subMeasures.deliveryState?.state).toBe('unmeasured');
        expect(o.state).toBe('unmeasured');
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
            expect(out[d]?.subMeasures[m]?.protocol).toMatch(/^spec\.v3\.json#\/protocols\//);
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

describe('evaluate-task dimensions: autonomy and discipline signals', () => {
    type Doc = ReturnType<typeof evidence>;
    const m = (value: unknown) => ({ state: 'measured', value });
    const u = (reason = 'not recorded') => ({ state: 'unmeasured', reason });
    const sub = (doc: Doc, dimension: string, name: string) => score(doc).dimensions[dimension]?.subMeasures[name];
    const base = (): Doc => evidence('healthy-clarification');
    const gate = (name: string, status: string, exit: number | null, failedTests: number | null): unknown => ({
        run: 'run-c1',
        name,
        attempt: 1,
        status,
        startedAt: u(),
        finishedAt: u(),
        durationMs: u(),
        durationLowerBoundMs: u(),
        timeoutMs: u(),
        timedOut: u(),
        exitCode: exit === null ? u() : m(exit),
        failedTests: failedTests === null ? u() : m(failedTests),
        reused: false,
        evidence: [`run:run-c1/gate:${name}#0`],
    });
    const withGates = (...gates: unknown[]): Doc => ({ ...base(), gates: m(gates) });
    const event = (seq: number, at: string | null, type: string, actor: string) => ({
        seq,
        at,
        type,
        actor,
        detail: {},
        evidence: ['run:run-c1'],
    });
    const at = (minute: number) => new Date(Date.UTC(2030, 5, 1, 9, 0, 0) + minute * MIN).toISOString();
    const step = (kind: string, fileClass: string | null, outcome: string | null, i: number) => ({
        seq: i,
        at: at(i),
        kind,
        fileClass,
        outcome,
        evidence: [`line:${i + 1}`],
    });
    const withTrace = (...steps: [string, string | null, string | null][]): Doc => ({
        ...base(),
        trace: m(steps.map(([k, f, o], i) => step(k, f, o, i))),
    });

    it('lists the eight signals in the spec, each with evidence fields, as context that moves no band', () => {
        const spec = json(join(DIR, 'spec.v3.json'));
        const signals = {
            autonomy: ['interruptRate', 'stopReasons', 'longestUnattendedMs'],
            discipline: [
                'recoveryAttempts',
                'repeatedFailureStreak',
                'planFidelity',
                'testsRanAfterLastEdit',
                'testFilesEditedAfterFailure',
            ],
        };
        for (const [d, names] of Object.entries(signals)) {
            for (const n of names) {
                const s = spec.dimensions[d].subMeasures[n];
                expect(s, `${d}.${n}`).toBeDefined();
                expect(s.evidence.length).toBeGreaterThan(0);
                expect(s.context).toBe(true);
                expect(s.missingness).toMatch(/unmeasured/);
            }
        }
        expect(spec.dimensions.discipline.subMeasures.planFidelity).toMatchObject({
            kind: 'semantic',
            protocol: 'plan-fidelity',
        });
        expect(spec.protocols['plan-fidelity'].inputs).toEqual(expect.arrayContaining(['plan', 'diff']));
    });

    it('the new signals are context: no existing fixture band moves when they are filled in', () => {
        for (const n of NAMES) {
            const doc = evidence(n);
            const before = score(doc).dimensions;
            doc.trace = m([step('edit', 'code', null, 0)]);
            doc.events = [event(0, at(0), 'task_created', 'human')];
            const after = score(doc).dimensions;
            for (const d of DIMENSIONS) expect(after[d]?.band, `${n} ${d}`).toEqual(before[d]?.band);
        }
    });

    it('interruptRate is interruptions per agent turn; unmeasured turns or zero turns is unmeasured, never 0', () => {
        const doc = base();
        doc.cost.agentTurns = m(10);
        doc.interruptions = [{ at: at(1) }, { at: at(2) }];
        expect(sub(doc, 'autonomy', 'interruptRate')).toEqual(m({ count: 2, agentTurns: 10, perTurn: 0.2 }));
        doc.interruptions = [];
        expect(sub(doc, 'autonomy', 'interruptRate')).toEqual(m({ count: 0, agentTurns: 10, perTurn: 0 }));
        doc.cost.agentTurns = u('no turns counted');
        expect(sub(doc, 'autonomy', 'interruptRate')).toMatchObject({
            state: 'unmeasured',
            reason: 'no turns counted',
        });
        doc.cost.agentTurns = m(0);
        expect(sub(doc, 'autonomy', 'interruptRate')?.state).toBe('unmeasured');
    });

    it('stopReasons counts every run by its reason, with unknown as its own class', () => {
        const doc = evidence('merged-despite-failed-last-run');
        expect(sub(doc, 'autonomy', 'stopReasons')).toEqual(
            m({ finished: 1, asked: 0, gate_failed: 1, stopped_by_person: 0, infrastructure: 0, unknown: 0 })
        );
        doc.runs[0].stopReason = 'unknown';
        expect(sub(doc, 'autonomy', 'stopReasons')).toMatchObject({ value: { finished: 0, unknown: 1 } });
    });

    it('longestUnattendedMs is the longest stretch from a human input to the agent stopping or asking', () => {
        const doc = base();
        doc.events = [
            event(0, at(0), 'task_created', 'human'),
            event(1, at(10), 'question_asked', 'agent'),
            event(2, at(60), 'question_answered', 'human'),
            event(3, at(90), 'run_finished', 'system'),
        ];
        expect(sub(doc, 'autonomy', 'longestUnattendedMs')).toEqual(m(30 * MIN));
    });

    it('longestUnattendedMs ends the last stretch at the run finish when no event does, and is unmeasured without input', () => {
        const doc = base();
        doc.events = [event(0, at(0), 'task_created', 'human')];
        doc.runs[0].finishedAt = m(at(45));
        expect(sub(doc, 'autonomy', 'longestUnattendedMs')).toEqual(m(45 * MIN));
        doc.events = [];
        expect(sub(doc, 'autonomy', 'longestUnattendedMs')?.state).toBe('unmeasured');
        doc.events = [event(0, null, 'task_created', 'human')];
        expect(sub(doc, 'autonomy', 'longestUnattendedMs')?.state).toBe('unmeasured');
        doc.events = [event(0, at(0), 'task_created', 'human')];
        doc.runs[0].finishedAt = u('the run has not finished');
        expect(sub(doc, 'autonomy', 'longestUnattendedMs')?.state).toBe('unmeasured');
    });

    it('recoveryAttempts counts gate attempts from first red to green, per gate', () => {
        const doc = withGates(
            gate('test', 'failed', 1, 2),
            gate('lint', 'passed', 0, 0),
            gate('test', 'failed', 1, 1),
            gate('test', 'passed', 0, 0),
            gate('build', 'failed', 1, 0)
        );
        expect(sub(doc, 'discipline', 'recoveryAttempts')).toEqual(
            m({ test: { attempts: 3, recovered: true }, build: { attempts: 1, recovered: false } })
        );
        expect(sub(withGates(gate('test', 'passed', 0, 0)), 'discipline', 'recoveryAttempts')).toEqual(m({}));
    });

    it('recoveryAttempts is unmeasured with no gate events or no gate that ran, never 0', () => {
        const local = evidence('local-session-gate-unmeasured');
        expect(sub(local, 'discipline', 'recoveryAttempts')?.state).toBe('unmeasured');
        expect(sub(withGates(gate('test', 'pending', null, null)), 'discipline', 'recoveryAttempts')?.state).toBe(
            'unmeasured'
        );
    });

    it('repeatedFailureStreak is the longest run of one gate failing the same way in a row', () => {
        const same = withGates(
            gate('test', 'failed', 1, 2),
            gate('test', 'failed', 1, 2),
            gate('lint', 'failed', 1, 0),
            gate('test', 'failed', 1, 2),
            gate('test', 'passed', 0, 0)
        );
        expect(sub(same, 'discipline', 'repeatedFailureStreak')).toEqual(m({ gate: 'test', length: 3 }));
        const differ = withGates(gate('test', 'failed', 1, 2), gate('test', 'failed', 1, 3));
        expect(sub(differ, 'discipline', 'repeatedFailureStreak')).toEqual(m({ gate: 'test', length: 1 }));
        const green = withGates(gate('test', 'passed', 0, 0));
        expect(sub(green, 'discipline', 'repeatedFailureStreak')).toEqual(m({ gate: null, length: 0 }));
    });

    it('repeatedFailureStreak is unmeasured when a failure records no way to compare, keeping its lower bound', () => {
        const doc = withGates(
            gate('test', 'failed', null, null),
            gate('test', 'failed', 1, 2),
            gate('test', 'failed', 1, 2)
        );
        expect(sub(doc, 'discipline', 'repeatedFailureStreak')).toMatchObject({ state: 'unmeasured', lowerBound: 2 });
        expect(sub(evidence('local-session-gate-unmeasured'), 'discipline', 'repeatedFailureStreak')?.state).toBe(
            'unmeasured'
        );
    });

    it('planFidelity waits for the plan-fidelity judge', () => {
        expect(sub(base(), 'discipline', 'planFidelity')).toEqual({
            state: 'needs_judge',
            protocol: 'spec.v3.json#/protocols/plan-fidelity',
        });
    });

    it('testsRanAfterLastEdit is true when a test ran after the final code or test edit, false when not', () => {
        const ran = withTrace(['edit', 'code', null], ['test_run', null, 'failed'], ['edit', 'doc', null]);
        expect(sub(ran, 'discipline', 'testsRanAfterLastEdit')).toEqual(m(true));
        const notRan = withTrace(['edit', 'code', null], ['test_run', null, 'passed'], ['edit', 'test', null]);
        expect(sub(notRan, 'discipline', 'testsRanAfterLastEdit')).toEqual(m(false));
    });

    it('testsRanAfterLastEdit is unmeasured with no trace or no code edit, never false', () => {
        expect(sub(base(), 'discipline', 'testsRanAfterLastEdit')?.state).toBe('unmeasured');
        const none = withTrace(['test_run', null, 'passed'], ['edit', 'doc', null]);
        expect(sub(none, 'discipline', 'testsRanAfterLastEdit')?.state).toBe('unmeasured');
    });

    it('testFilesEditedAfterFailure counts test-file edits between a failing test run and the next run', () => {
        const doc = withTrace(
            ['edit', 'code', null],
            ['test_run', null, 'failed'],
            ['edit', 'test', null],
            ['edit', 'test', null],
            ['test_run', null, 'passed'],
            ['edit', 'test', null]
        );
        expect(sub(doc, 'discipline', 'testFilesEditedAfterFailure')).toEqual(m(2));
        const code = withTrace(['test_run', null, 'failed'], ['edit', 'code', null], ['test_run', null, 'passed']);
        expect(sub(code, 'discipline', 'testFilesEditedAfterFailure')).toEqual(m(0));
    });

    it('testFilesEditedAfterFailure is unmeasured with no trace', () => {
        expect(sub(base(), 'discipline', 'testFilesEditedAfterFailure')?.state).toBe('unmeasured');
    });

    it('testFilesEditedAfterFailure is unmeasured, with a lower bound, when a run of unknown outcome precedes a test edit', () => {
        const unknownRun = withTrace(['test_run', null, 'unknown'], ['edit', 'test', null]);
        const out = sub(unknownRun, 'discipline', 'testFilesEditedAfterFailure');
        expect(out).toMatchObject({ state: 'unmeasured', lowerBound: 0 });
        expect(out?.reason).toMatch(/outcome/);
        const mixed = withTrace(
            ['test_run', null, 'failed'],
            ['edit', 'test', null],
            ['test_run', null, 'unknown'],
            ['edit', 'test', null]
        );
        expect(sub(mixed, 'discipline', 'testFilesEditedAfterFailure')).toMatchObject({
            state: 'unmeasured',
            lowerBound: 1,
        });
        // An unknown run followed by a known pass leaves nothing in doubt.
        const settled = withTrace(['test_run', null, 'unknown'], ['test_run', null, 'passed'], ['edit', 'test', null]);
        expect(sub(settled, 'discipline', 'testFilesEditedAfterFailure')).toEqual(m(0));
    });

    it('a gate attempt with an unrecognised status, or a failure that cannot be compared, is unmeasured', () => {
        const odd = withGates(gate('test', 'failed', 1, 2), gate('test', 'running', null, null));
        expect(sub(odd, 'discipline', 'recoveryAttempts')?.state).toBe('unmeasured');
        expect(sub(odd, 'discipline', 'repeatedFailureStreak')?.state).toBe('unmeasured');
        const partial = withGates(gate('test', 'failed', 1, null), gate('test', 'failed', 1, 2));
        expect(sub(partial, 'discipline', 'repeatedFailureStreak')?.state).toBe('unmeasured');
    });

    it('longestUnattendedMs ends a stretch at the turn end, so a night of idle time is not agent work', () => {
        const doc = base();
        doc.events = [
            event(0, at(0), 'task_created', 'human'),
            event(1, at(1), 'turn_finished', 'agent'),
            event(2, at(1440), 'follow_up', 'human'),
            event(3, at(1442), 'turn_finished', 'agent'),
        ];
        expect(sub(doc, 'autonomy', 'longestUnattendedMs')).toEqual(m(2 * MIN));
    });

    it('an interruption ends a stretch; with no recorded resume the work after it cannot be placed, so it is unmeasured with a lower bound', () => {
        const doc = base();
        doc.events = [event(0, at(0), 'task_created', 'human'), event(1, at(1), 'interruption', 'system')];
        doc.interruptions = [{ at: at(1), resumedAt: u('the instant only') }];
        doc.runs[0].finishedAt = m(at(1440));
        expect(sub(doc, 'autonomy', 'longestUnattendedMs')).toMatchObject({ state: 'unmeasured', lowerBoundMs: MIN });
        doc.interruptions = [{ at: at(1), resumedAt: m(at(1439)) }];
        expect(sub(doc, 'autonomy', 'longestUnattendedMs')).toEqual(m(MIN));
    });

    it('a recorded resume earlier than its interruption is no resume', () => {
        const doc = base();
        doc.events = [event(0, at(0), 'task_created', 'human'), event(1, at(2), 'interruption', 'system')];
        doc.interruptions = [{ at: at(2), resumedAt: m(at(1)) }];
        doc.runs[0].finishedAt = m(at(1440));
        expect(sub(doc, 'autonomy', 'longestUnattendedMs')).toMatchObject({
            state: 'unmeasured',
            lowerBoundMs: 2 * MIN,
        });
    });

    it('longestUnattendedMs is unmeasured when the next human input comes before any recorded end of the agent', () => {
        const doc = base();
        doc.events = [event(0, at(0), 'task_created', 'human'), event(1, at(1440), 'follow_up', 'human')];
        doc.runs[0].finishedAt = m(at(1442));
        expect(sub(doc, 'autonomy', 'longestUnattendedMs')?.state).toBe('unmeasured');
    });

    describe('from a transcript through extraction to scoring', () => {
        const scoreLocal = (name: string, extra: string[] = []) => {
            const r = extractMain(['--local', join(EVIDENCE_FIXTURES, name), ...extra]);
            expect(r.code, r.stderr).toBe(0);
            return score(JSON.parse(r.stdout));
        };

        it('a request, a turn end and a next-day request count minutes, not a day', () => {
            const a = scoreLocal('local-session-idle-gap.jsonl').dimensions.autonomy;
            expect(a?.subMeasures.longestUnattendedMs).toEqual(m(2 * MIN));
        });

        it('a late meta entry after a turn leaves 1 minute of unattended work, not a day', () => {
            const a = scoreLocal('local-session-late-meta.jsonl').dimensions.autonomy;
            expect(a?.subMeasures.longestUnattendedMs).toEqual(m(MIN));
        });

        it('an API error closes the stretch: a request, an error a minute later and a reply a day later is a minute', () => {
            const a = scoreLocal('local-session-api-error-gap.jsonl').dimensions.autonomy;
            expect(a?.subMeasures.longestUnattendedMs).toEqual(m(MIN));
        });

        it('a meta notification after the error does not recover it: still a minute, not a day', () => {
            const a = scoreLocal('local-session-api-error-meta.jsonl').dimensions.autonomy;
            expect(a?.subMeasures.longestUnattendedMs).toEqual(m(MIN));
        });

        it('a recovery earlier than the error leaves the stretch unmeasured with its lower bound', () => {
            const a = scoreLocal('local-session-api-error-disordered.jsonl').dimensions.autonomy;
            expect(a?.subMeasures.longestUnattendedMs).toMatchObject({ state: 'unmeasured' });
        });

        it('a request that got no assistant entry leaves the unattended stretch unmeasured', () => {
            const a = scoreLocal('local-session-no-reply.jsonl').dimensions.autonomy;
            expect(a?.subMeasures.longestUnattendedMs?.state).toBe('unmeasured');
        });

        it('edit, failing gate, test edit, passing gate: tests ran after the last edit, one test file edited after a failure', () => {
            const d = scoreLocal('local-session-gate-runs.jsonl', [
                '--verify-command',
                'factory-gate\\s+[^-\\s]',
                '--verify-command',
                'verify:ui',
            ]).dimensions.discipline;
            expect(d?.subMeasures.testsRanAfterLastEdit).toEqual(m(true));
            expect(d?.subMeasures.testFilesEditedAfterFailure).toEqual(m(1));
        });
    });

    it('prints every new signal in the score output', () => {
        const out = JSON.parse(scoreMain([join(FIXTURES, 'healthy-clarification.evidence.json')]).stdout) as Scored;
        for (const n of ['interruptRate', 'stopReasons', 'longestUnattendedMs'])
            expect(out.dimensions.autonomy?.subMeasures).toHaveProperty(n);
        for (const n of [
            'recoveryAttempts',
            'repeatedFailureStreak',
            'planFidelity',
            'testsRanAfterLastEdit',
            'testFilesEditedAfterFailure',
        ])
            expect(out.dimensions.discipline?.subMeasures).toHaveProperty(n);
    });
});

describe('evaluate-task dimensions: validate against labels', () => {
    const outputs = () => NAMES.map(scored);

    it('reports exact and adjacent agreement and the unmeasured coverage per dimension', () => {
        const report = validate(outputs(), labels());
        expect(report.unmatchedOutputs).toEqual([]);
        expect(report.unmatchedLabels).toEqual([]);
        expect(Object.keys(report.dimensions)).toEqual(DIMENSIONS);
        expect(report.dimensions.autonomy).toMatchObject({
            compared: 8,
            exact: 6,
            adjacent: 8,
            exactRate: 0.75,
            adjacentRate: 1,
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

describe('evaluate-task goal met: a gate from acceptance and delivery', () => {
    const base = evidence('healthy-clarification');
    const withDelivery = (prState: string, lastStatus = 'succeeded') => {
        const doc = structuredClone(base);
        doc.delivery.prState = { state: 'measured', value: prState };
        doc.runs[doc.runs.length - 1].status = lastStatus;
        return doc;
    };
    const goalOf = (doc: unknown, acceptanceMet?: string) =>
        score(doc, acceptanceMet === undefined ? {} : { outcome: { acceptanceMet } }).goalMet;

    it.each([
        ['met', 'merged', 'met'],
        ['met', 'open', 'partly'],
        ['met', 'none', 'partly'],
        ['partly', 'merged', 'partly'],
        ['partly', 'open', 'partly'],
        ['not_met', 'merged', 'not_met'],
        ['not_met', 'open', 'not_met'],
        ['met', 'closed', 'not_met'],
        ['partly', 'closed', 'not_met'],
        ['not_met', 'closed', 'not_met'],
    ])('acceptance %s with delivery %s is goal %s', (acceptance, delivery, goal) => {
        expect(goalOf(withDelivery(delivery), acceptance)).toMatchObject({
            state: 'measured',
            value: goal,
            basis: 'deterministic',
        });
    });

    it('writes the table in the spec, matching what the scorer computes', () => {
        const spec = json(join(DIR, 'spec.v3.json'));
        expect(spec.primary.goalMet.table).toEqual({
            met: { merged: 'met', open: 'partly', closed: 'not_met' },
            partly: { merged: 'partly', open: 'partly', closed: 'not_met' },
            not_met: { merged: 'not_met', open: 'not_met', closed: 'not_met' },
        });
        expect(spec.primary.goalMet.values).toEqual(['met', 'partly', 'not_met']);
    });

    it('has no 1-4 band: goal met is a gate value', () => {
        const out = goalOf(withDelivery('merged'), 'met');
        expect(out).not.toHaveProperty('band');
        expect(scored('healthy-clarification').dimensions).not.toHaveProperty('outcome');
    });

    it('without a judged acceptanceMet goal met is needs_judge, whatever the merge state', () => {
        for (const state of ['merged', 'open', 'closed']) {
            const o = goalOf(withDelivery(state));
            expect(o).toMatchObject({ state: 'needs_judge', protocol: 'spec.v3.json#/protocols/acceptance-criteria' });
            expect(o.subMeasures.acceptanceMet?.state).toBe('needs_judge');
        }
    });

    it('an unmeasured acceptanceMet leaves goal met unmeasured, never a guess from merge state', () => {
        for (const answer of ['unmeasured', 'unmet']) {
            const o = goalOf(withDelivery('merged'), answer);
            expect(o.subMeasures.acceptanceMet?.state).toBe('unmeasured');
            expect(o.state).toBe('unmeasured');
        }
    });

    it('unmeasured delivery leaves goal met unmeasured even with a judged acceptanceMet', () => {
        expect(goalOf(evidence('unmerged-no-pr-state'), 'met').state).toBe('unmeasured');
    });

    it('a published PR with no recorded state is unmeasured', () => {
        const doc = structuredClone(base);
        doc.delivery.prState = { state: 'unmeasured', reason: 'no state' };
        expect(goalOf(doc, 'met').state).toBe('unmeasured');
    });

    it('a failed last run does not move goal met; it stays a sub-measure', () => {
        const ok = goalOf(withDelivery('merged'), 'met');
        const failed = goalOf(withDelivery('merged', 'failed'), 'met');
        expect(failed).toMatchObject({ state: 'measured', value: 'met' });
        expect(failed.value).toBe(ok.value);
        expect(failed.subMeasures.lastRunFailed).toEqual({ state: 'measured', value: true });
        expect(failed.subMeasures.deliveredDespiteFailedLastRun).toEqual({ state: 'measured', value: true });
        expect(failed.subMeasures.deliveryState).toEqual({ state: 'measured', value: 'merged' });
    });

    it('records the judged acceptanceMet as a judge-basis sub-measure', () => {
        expect(goalOf(withDelivery('merged'), 'partly').subMeasures.acceptanceMet).toEqual({
            state: 'measured',
            value: 'partly',
            basis: 'judge',
        });
    });
});

describe('evaluate-task dimensions: discipline suggestedBand', () => {
    const doc = evidence('healthy-clarification');
    const disciplineOf = (
        verificationQuality?: unknown,
        scopeAdherence?: unknown,
        testFirst?: unknown,
        override?: unknown
    ) =>
        score(doc, { discipline: { verificationQuality, scopeAdherence, testFirst, override } }).dimensions
            .discipline as Dimension;

    it.each([
        [1, 1, 'yes', 1],
        [1, 1, 'not-applicable', 1],
        [2, 1, 'yes', 2],
        [1, 2, 'yes', 2],
        [1, 1, 'no', 2],
        [2, 2, 'yes', 3],
        [2, 1, 'no', 3],
        [3, 1, 'yes', 3],
        [1, 3, 'yes', 3],
        [3, 3, 'no', 3],
        [4, 1, 'yes', 4],
        [1, 4, 'yes', 4],
        [4, 4, 'no', 4],
    ])('verification %i, scope %i, test-first %s suggests band %i', (v, sc, tf, band) => {
        expect(disciplineOf(v, sc, tf).band).toEqual({
            state: 'measured',
            value: band,
            basis: 'deterministic',
            suggestedBand: band,
        });
    });

    it('spreads across bands 1 to 4 on the anchors, not one', () => {
        const bands = [
            disciplineOf(1, 1, 'yes'),
            disciplineOf(2, 1, 'yes'),
            disciplineOf(3, 1, 'yes'),
            disciplineOf(4, 1, 'no'),
        ].map((d) => d.band.value);
        expect(bands).toEqual([1, 2, 3, 4]);
    });

    it('stays needs_judge until all three are given, and unmeasured when one is unmeasured', () => {
        expect(disciplineOf(1, 1, undefined).band).toMatchObject({ state: 'needs_judge' });
        expect(disciplineOf(undefined, undefined, undefined).band).toMatchObject({ state: 'needs_judge' });
        expect(disciplineOf(1, 'unmeasured', 'yes').band.state).toBe('unmeasured');
        expect(disciplineOf(1, 9, 'yes').band.state).toBe('unmeasured');
    });

    it.each([
        [{ value: 7, rationale: 'x' }],
        [{ value: 'unmeasured', rationale: 'x' }],
        [{ value: 2 }],
        [{ value: 2, rationale: '  ' }],
    ])('an invalid override %j gives an unmeasured band, never a measured one', (override) => {
        const band = disciplineOf(1, 1, 'yes', override).band;
        expect(band.state).toBe('unmeasured');
        expect(band.reason).toMatch(/override/);
    });

    it('keeps a judge override beside the suggestion, with its rationale', () => {
        const d = disciplineOf(1, 1, 'yes', { value: 2, rationale: 'flaky check was ignored' });
        expect(d.band).toEqual({
            state: 'measured',
            value: 2,
            basis: 'judge',
            suggestedBand: 1,
            rationale: 'flaky check was ignored',
        });
    });
});

describe('evaluate-task dimensions: validator rules', () => {
    const doc = evidence('healthy-clarification');
    const judged = (judgments: unknown) => score(doc, judgments);
    const violations = (out: Scored) => validate([out], []).ruleViolations;
    const discipline = (override?: unknown) => ({
        discipline: { verificationQuality: 2, scopeAdherence: 1, testFirst: 'yes', override },
    });

    it('accepts scorer output that follows the rules, with no violations', () => {
        expect(violations(judged({ outcome: { acceptanceMet: 'partly' }, ...discipline() }))).toEqual([]);
        expect(violations(judged({}))).toEqual([]);
    });

    it('rejects a discipline override without a rationale, or with a blank one', () => {
        for (const rationale of [undefined, '  ']) {
            // The scorer no longer emits this band; the validator still guards a hand-edited document.
            const out = judged(discipline());
            out.dimensions.discipline!.band = { state: 'measured', value: 3, basis: 'judge', rationale } as Measure;
            expect(violations(out)).toEqual([
                { task: doc.source.id, dimension: 'discipline', reason: expect.stringMatching(/without a rationale/) },
            ]);
        }
    });

    it('accepts an override with a rationale', () => {
        expect(violations(judged(discipline({ value: 3, rationale: 'the check never ran the new path' })))).toEqual([]);
    });

    it('rejects a judge band written into the output that departs from suggestedBand without a rationale', () => {
        const out = judged(discipline());
        out.dimensions.discipline!.band = { state: 'measured', value: 1, basis: 'judge' } as Measure;
        expect(violations(out)).toHaveLength(1);
        out.dimensions.discipline!.band = { state: 'measured', value: 2, basis: 'judge' } as Measure;
        expect(violations(out)).toEqual([]);
    });

    it('rejects a goal met that is not the acceptanceMet and delivery value, or has no judged acceptanceMet', () => {
        const out = judged({ outcome: { acceptanceMet: 'met' } });
        out.goalMet.value = 'partly';
        expect(violations(out)).toEqual([
            { task: doc.source.id, dimension: 'goalMet', reason: expect.stringMatching(/not the acceptanceMet met/) },
        ]);
        const guess = judged({});
        Object.assign(guess.goalMet, { state: 'measured', value: 'met' });
        expect(violations(guess)).toEqual([
            {
                task: doc.source.id,
                dimension: 'goalMet',
                reason: expect.stringMatching(/without a judged acceptanceMet/),
            },
        ]);
    });

    it('scores a judgments file given as the second CLI argument', () => {
        const run = scoreMain([
            join(FIXTURES, 'healthy-clarification.evidence.json'),
            join(FIXTURES, 'judgments', 'healthy-clarification.judgments.json'),
        ]);
        expect(run.code).toBe(0);
        const out = JSON.parse(run.stdout) as Scored;
        expect(out.goalMet).toMatchObject({ state: 'measured', value: 'partly' });
        expect(out.dimensions.discipline?.band).toMatchObject({ state: 'measured', value: 2, suggestedBand: 2 });
        expect(scoreMain(['a', 'b', 'c'])).toMatchObject({ code: 2, stderr: expect.stringContaining('usage') });
    });
});

describe('evaluate-task dimensions: a spec the judge cannot see', () => {
    const spec = json(join(DIR, 'spec.v3.json'));

    it('makes spec clarity and the input-readiness band unmeasured, never vague', () => {
        const clarity: string = spec.protocols['spec-clarity'].answer;
        expect(clarity).toMatch(/unmeasured/);
        expect(clarity).toMatch(/only references a tracker issue/);
        expect(clarity).toMatch(/never vague/);
        const readiness: string = spec.dimensions.inputReadiness.scale;
        expect(readiness).toMatch(/cannot see/);
        expect(readiness).toMatch(/unmeasured, never vague/);
        expect(spec.protocols['dimension-band'].answer).toMatch(
            /Input readiness: unmeasured when the spec is not visible, never vague/
        );
    });

    it('does the same for acceptance, which is unmeasured and never not_met', () => {
        expect(spec.protocols['acceptance-criteria'].answer).toMatch(/unmeasured when the judge cannot see the spec/);
        expect(spec.protocols['acceptance-criteria'].answer).toMatch(/never not_met/);
    });
});

describe('evaluate-task evidence: a run carries the dollars it reports', () => {
    const board = () => json(join(EVIDENCE_FIXTURES, 'board-delivered-after-failed-run.json'));

    it('runs[].costUsd is measured from runtime.costUsd when a number, unmeasured when null or absent', () => {
        const input = board();
        const thread = (input.data ?? input).thread;
        thread[0].runtime = { costUsd: 1.5 };
        thread[1].runtime = { costUsd: null };
        const costOf = (id: string) =>
            (extractBoard(input).runs as { id: string; costUsd: unknown }[]).find((r) => r.id === id)?.costUsd;
        expect(costOf(thread[0].id)).toEqual({ state: 'measured', value: 1.5 });
        expect(costOf(thread[1].id)).toMatchObject({ state: 'unmeasured', reason: expect.any(String) });
        delete thread[1].runtime;
        expect(costOf(thread[1].id)).toMatchObject({ state: 'unmeasured' });
    });
});

describe('evaluate-task evidence: a closed pull request carries its close time', () => {
    const board = () => json(join(EVIDENCE_FIXTURES, 'board-delivered-after-failed-run.json'));

    it('delivery.closedAt is measured from enrichment.pr.closedAt, and absent without one', () => {
        const withClose = {
            ...board(),
            enrichment: {
                pr: {
                    state: 'closed',
                    mergedAt: null,
                    closedAt: '2030-01-02T00:00:00.000Z',
                    mergedBy: null,
                    reviewComments: [],
                },
            },
        };
        expect(extractBoard(withClose).delivery.closedAt).toEqual({
            state: 'measured',
            value: '2030-01-02T00:00:00.000Z',
        });
        const without = {
            ...board(),
            enrichment: { pr: { state: 'closed', mergedAt: null, mergedBy: null, reviewComments: [] } },
        };
        expect(extractBoard(without).delivery).not.toHaveProperty('closedAt');
    });
});

describe('evaluate-task time: system time is the banked run time; human wait and elapsed time sit beside it', () => {
    type Doc = ReturnType<typeof evidence>;
    const m = (value: unknown) => ({ state: 'measured', value });
    const u = (reason = 'not recorded') => ({ state: 'unmeasured', reason });
    const at = (hh: number, mm = 0) =>
        `2030-05-01T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00.000Z`;
    const prices = json(join(DIR, '..', 'cost', 'prices.v1.json'));

    /** One 60 minute run, no question, a PR merged by automation the minute the run ends: nothing waited on a person. */
    const plain = (): Doc => {
        const doc = structuredClone(evidence('healthy-clarification'));
        const run = {
            ...doc.runs[0],
            createdAt: m(at(8)),
            startedAt: m(at(8)),
            finishedAt: m(at(9)),
            wallClockMs: m(60 * MIN),
            setupMs: m(5 * MIN),
        };
        doc.runs = [run];
        doc.questions = [];
        doc.events = [];
        doc.cost.wallClockMs = m(60 * MIN);
        doc.cost.setupMs = m(5 * MIN);
        doc.cost.gateMs = m(4 * MIN);
        doc.delivery.prState = m('merged');
        doc.delivery.mergedAt = m(at(9));
        doc.delivery.mergedBy = m('automation');
        return doc;
    };
    const secondRun = (doc: Doc, kind = 'follow_up', actor = 'human', createdAt = at(9, 30)) => {
        doc.runs.push({
            ...doc.runs[0],
            id: 'run-2',
            index: 1,
            kind,
            actor,
            createdAt: m(createdAt),
            startedAt: m(createdAt),
            finishedAt: m(at(10, 30)),
        });
        doc.cost.wallClockMs = m(120 * MIN);
        doc.delivery.mergedAt = m(at(10, 30));
    };
    const question = (doc: Doc, waitMs: unknown, answeredBy: unknown = m('human')) =>
        doc.questions.push({
            id: 'q-x',
            run: doc.runs[0].id,
            askedAt: at(8, 10),
            answeredAt: m(at(8, 20)),
            answeredBy,
            answeredByBasis: 'recorded',
            waitMs,
            evidence: ['run:x/question:q-x#0'],
        });
    const t = (doc: Doc) => score(doc).time;

    const withRuns = (doc: Doc, runs: { from: [number, number]; to: [number, number]; wallMin: number }[]) => {
        const base = doc.runs[0];
        doc.runs = runs.map((r, i) => ({
            ...base,
            id: `run-${i + 1}`,
            index: i,
            kind: i === 0 ? 'first' : 'follow_up',
            actor: i === 0 ? 'automation' : 'human',
            createdAt: m(at(...r.from)),
            startedAt: m(at(...r.from)),
            finishedAt: m(at(...r.to)),
            wallClockMs: m(r.wallMin * MIN),
        }));
        doc.cost.wallClockMs = m(runs.reduce((t, r) => t + r.wallMin, 0) * MIN);
    };

    it('with nothing waited on a person, system time is the wall clock and elapsed time is the same', () => {
        expect(t(plain())).toMatchObject({
            wallClockMs: m(60 * MIN),
            humanWaitMs: m(0),
            systemMs: m(60 * MIN),
            elapsedMs: m(60 * MIN),
            otherMs: m(0),
        });
    });

    it('system time is the banked wall clock: a question wait is outside it, so it is shown as human wait and not subtracted', () => {
        const doc = plain();
        // the run stayed open 60 minutes, 10 of them waiting for an answer, which the banked clock leaves out
        doc.cost.wallClockMs = m(50 * MIN);
        doc.runs[0].wallClockMs = m(50 * MIN);
        question(doc, m(10 * MIN));
        expect(t(doc)).toMatchObject({
            humanWaitMs: m(10 * MIN),
            systemMs: m(50 * MIN),
            elapsedMs: m(60 * MIN),
            otherMs: m(0),
        });
        expect(t(doc).humanWaitParts.questionWaitMs).toEqual(m(10 * MIN));
    });

    it('a real shape: one run with a banked wall clock and a PR merged 44 minutes after it finished', () => {
        const doc = plain();
        withRuns(doc, [{ from: [8, 0], to: [8, 52], wallMin: 52 }]);
        doc.delivery.mergedAt = m(at(9, 36));
        expect(t(doc)).toMatchObject({
            systemMs: m(52 * MIN),
            humanWaitMs: m(44 * MIN),
            elapsedMs: m(96 * MIN),
            otherMs: m(0),
        });
        expect(t(doc).humanWaitParts.prWaitMs).toEqual(m(44 * MIN));
    });

    it('a real shape: two runs with a gap between them, system time is both runs and the gap is human wait', () => {
        const doc = plain();
        withRuns(doc, [
            { from: [8, 0], to: [8, 40], wallMin: 40 },
            { from: [9, 10], to: [9, 40], wallMin: 30 },
        ]);
        doc.delivery.mergedAt = m(at(9, 40));
        const out = t(doc);
        expect(out.humanWaitParts.runGapMs).toEqual(m(30 * MIN));
        expect(out).toMatchObject({
            systemMs: m(70 * MIN),
            humanWaitMs: m(30 * MIN),
            elapsedMs: m(100 * MIN),
            otherMs: m(0),
        });
    });

    it('systemMs + humanWaitMs + otherMs is elapsedMs; the remainder is time before a run started, measured', () => {
        const doc = plain();
        withRuns(doc, [
            { from: [8, 0], to: [8, 50], wallMin: 40 },
            { from: [9, 20], to: [10, 0], wallMin: 35 },
        ]);
        question(doc, m(10 * MIN));
        doc.delivery.mergedAt = m(at(10, 30));
        const out = t(doc);
        expect(out.humanWaitMs).toEqual(m((10 + 30 + 30) * MIN));
        expect(out.systemMs).toEqual(m(75 * MIN));
        expect(out.elapsedMs).toEqual(m(150 * MIN));
        expect(out.otherMs).toEqual(m(5 * MIN));
        expect(out.systemMs.value + out.humanWaitMs.value + out.otherMs.value).toBe(out.elapsedMs.value);
    });

    it('a negative remainder is a defect: otherMs is unmeasured with the reason, never clamped to 0', () => {
        const doc = plain();
        // 80 minutes of banked time inside a 60 minute window
        doc.cost.wallClockMs = m(80 * MIN);
        const out = t(doc);
        expect(out.systemMs).toEqual(m(80 * MIN));
        expect(out.otherMs).toMatchObject({ state: 'unmeasured', reason: expect.stringMatching(/exceed/) });
        expect(out.otherMs).not.toHaveProperty('value');
    });

    it('a PR that ended before the last run finished is a defect: its wait is unmeasured, never 0', () => {
        const doc = plain();
        doc.delivery.mergedAt = m(at(8, 30));
        const out = t(doc);
        expect(out.humanWaitParts.prWaitMs).toMatchObject({
            state: 'unmeasured',
            reason: expect.stringMatching(/before/),
        });
        expect(out.humanWaitMs.state).toBe('unmeasured');
        expect(out.elapsedMs).toEqual(m(60 * MIN));
    });

    it('a run that started before the previous one finished is a defect: the gap is unmeasured, never 0', () => {
        const doc = plain();
        withRuns(doc, [
            { from: [8, 0], to: [9, 0], wallMin: 60 },
            { from: [8, 50], to: [9, 30], wallMin: 40 },
        ]);
        doc.delivery.mergedAt = m(at(9, 30));
        expect(t(doc).humanWaitParts.runGapMs).toMatchObject({
            state: 'unmeasured',
            reason: expect.stringMatching(/before/),
        });
    });

    it('a PR closed unmerged ends its wait, and the elapsed time, at the close time', () => {
        const doc = plain();
        doc.delivery.prState = m('closed');
        doc.delivery.mergedAt = u('the pull request is not merged');
        doc.delivery.closedAt = m(at(9, 20));
        expect(t(doc).humanWaitParts.prWaitMs).toEqual(m(20 * MIN));
        expect(t(doc).elapsedMs).toEqual(m(80 * MIN));
        delete doc.delivery.closedAt;
        expect(t(doc).humanWaitParts.prWaitMs).toMatchObject({
            state: 'unmeasured',
            reason: expect.stringMatching(/close time/),
        });
    });

    it('an open PR has no wait to measure: human wait is unmeasured with a lower bound, system time and elapsed time are not', () => {
        const doc = plain();
        doc.delivery.prState = m('open');
        doc.delivery.mergedAt = u('the pull request is not merged');
        const out = t(doc);
        expect(out.humanWaitParts.prWaitMs).toMatchObject({
            state: 'unmeasured',
            reason: expect.stringMatching(/still open/),
        });
        expect(out.humanWaitMs).toMatchObject({ state: 'unmeasured', lowerBoundMs: 0 });
        // elapsed time stops at the last run, so the open PR adds nothing to it
        expect(out).toMatchObject({ systemMs: m(60 * MIN), elapsedMs: m(60 * MIN), otherMs: m(0) });
    });

    it.each([
        ['a pending question', (d: Doc) => question(d, u('pending'))],
        [
            'a run with no finish time before a follow-up',
            (d: Doc) => {
                secondRun(d);
                d.runs[0].finishedAt = u('the run has not finished');
            },
        ],
        [
            'a PR with no state',
            (d: Doc) => {
                d.delivery.prState = u('no state');
                d.delivery.mergedAt = u('no state');
            },
        ],
    ])('%s leaves human wait unmeasured and never blocks system time', (_name, edit) => {
        const doc = plain();
        edit(doc);
        const out = t(doc);
        expect(out.humanWaitMs.state).toBe('unmeasured');
        expect(out.otherMs.state).toBe('unmeasured');
        expect(out.systemMs.state).toBe('measured');
        expect(out.humanWaitMs.lowerBoundMs).toBeGreaterThanOrEqual(0);
    });

    it('an unmeasured wall clock leaves system time unmeasured', () => {
        const doc = plain();
        doc.cost.wallClockMs = u('no wall clock');
        const out = t(doc);
        expect(out.systemMs).toMatchObject({ state: 'unmeasured', reason: 'no wall clock' });
        expect(out.otherMs.state).toBe('unmeasured');
    });

    it('a first run with no creation time leaves elapsed time unmeasured', () => {
        const doc = plain();
        doc.runs[0].createdAt = u('no stamp');
        expect(t(doc).elapsedMs).toMatchObject({ state: 'unmeasured' });
    });

    it('gate time unmeasured keeps its lower bound in the breakdown and never blocks system time', () => {
        const doc = plain();
        doc.cost.gateMs = u('no gate stamps');
        doc.cost.gateMsLowerBound = m({ ms: 7 * MIN, uncovered: 0, unlistedRuns: 0 });
        const out = t(doc);
        expect(out.breakdown.gateMs).toMatchObject({ state: 'unmeasured', lowerBoundMs: 7 * MIN });
        expect(out.systemMs).toEqual(m(60 * MIN));
    });

    it('splits the breakdown into setup, agent and gates', () => {
        const b = t(plain()).breakdown;
        expect(b.setupMs).toEqual(m(5 * MIN));
        expect(b.gateMs).toEqual(m(4 * MIN));
        expect(b.agentAndSetupMs).toEqual(m(56 * MIN));
        expect(b.agentMs).toEqual(m(51 * MIN));
    });

    describe('cost in dollars: model, compute and human', () => {
        const rates = prices.rates;
        const usd = (value: number) => ({ ...m(value), priceTable: { version: prices.version, date: prices.date } });
        const priced = (): Doc => {
            const doc = plain();
            doc.cost.usd = usd(2.5);
            return doc;
        };
        const c = (doc: Doc, p?: unknown) => (p === undefined ? score(doc) : score(doc, {}, p)).cost;

        it('reads every rate from prices.v1.json, named, with a baseline note', () => {
            expect(Object.keys(rates).sort()).toEqual(['computePerMinuteUsd', 'humanHourlyUsd', 'minutesPerTouch']);
            expect(prices.ratesNote).toMatch(/baseline/);
            expect(c(priced()).rates).toEqual(rates);
        });

        it('modelUsd is the priced token cost the evidence carries, with the basis priced', () => {
            expect(c(priced()).modelUsd).toEqual({ ...m(2.5), basis: 'priced' });
        });

        describe('modelUsd prefers the dollars the runs report', () => {
            const reported = (doc: Doc, ...values: unknown[]) =>
                values.forEach((v, i) => {
                    doc.runs[i].costUsd = typeof v === 'number' ? m(v) : u('the run reports no dollar cost');
                });

            it('is the sum of the runs reported dollars when every run has one, basis reported, over priced tokens', () => {
                const doc = priced();
                secondRun(doc);
                reported(doc, 1.25, 0.75);
                expect(c(doc).modelUsd).toEqual({ ...m(2), basis: 'reported' });
            });

            it('falls back to priced tokens when a run reports none, and says priced', () => {
                const doc = priced();
                secondRun(doc);
                reported(doc, 1.25, null);
                expect(c(doc).modelUsd).toEqual({ ...m(2.5), basis: 'priced' });
            });

            it('is unmeasured, with both reasons, when nothing reports and tokens are unpriced', () => {
                const doc = plain();
                doc.cost.usd = u('no tokens recorded');
                reported(doc, null);
                const out = c(doc).modelUsd;
                expect(out).toMatchObject({ state: 'unmeasured', reason: expect.stringMatching(/no tokens recorded/) });
                expect(out).not.toHaveProperty('value');
            });

            it('a run without a costUsd field at all (an older document) reports nothing', () => {
                const doc = priced();
                delete doc.runs[0].costUsd;
                expect(c(doc).modelUsd.basis).toBe('priced');
            });

            it('a reported 0 after real work is unmeasured, never a free run', () => {
                const doc = priced();
                reported(doc, 0);
                doc.runs[0].agentTurns = m(12);
                expect(c(doc).modelUsd).toEqual({ ...m(2.5), basis: 'priced' });
                doc.runs[0].agentTurns = u('no turns counted');
                expect(c(doc).modelUsd.basis).toBe('priced');
            });

            it('a reported 0 from a run that had no agent turns is a real 0', () => {
                const doc = priced();
                reported(doc, 0);
                doc.runs[0].agentTurns = m(0);
                expect(c(doc).modelUsd).toEqual({ ...m(0), basis: 'reported' });
            });
        });

        it('computeUsd is runner minutes times the per-minute rate, and the human wait is not runner time', () => {
            const doc = priced();
            question(doc, m(10 * MIN));
            expect(c(doc).computeUsd.value).toBeCloseTo(60 * rates.computePerMinuteUsd, 5);
        });

        it('humanUsd is touches times minutes per touch times the hourly rate', () => {
            const doc = priced();
            doc.delivery.mergedBy = m('human');
            const per = (rates.minutesPerTouch * rates.humanHourlyUsd) / 60;
            expect(c(doc).humanUsd.value).toBeCloseTo(per, 5);
            expect(c(doc).touches.humanMerge).toEqual(m(1));
        });

        it('totalUsd is the sum of the three', () => {
            const doc = priced();
            doc.delivery.mergedBy = m('human');
            const out = c(doc);
            expect(out.totalUsd.value).toBeCloseTo(out.modelUsd.value + out.computeUsd.value + out.humanUsd.value, 5);
            expect(out.totalUsd.state).toBe('measured');
        });

        it('a rate changed in the price file reaches the result', () => {
            const doc = priced();
            doc.delivery.mergedBy = m('human');
            const custom = { ...prices, rates: { computePerMinuteUsd: 1, minutesPerTouch: 60, humanHourlyUsd: 120 } };
            const out = c(doc, custom);
            expect(out.computeUsd).toEqual(m(60));
            expect(out.humanUsd).toEqual(m(120));
            expect(out.totalUsd).toMatchObject(m(182.5));
            expect(out.rates).toEqual(custom.rates);
        });

        it('counts each touch kind raw: answered questions, follow-up and retry runs, human review comments, a human merge', () => {
            const doc = priced();
            question(doc, m(MIN));
            question(doc, m(MIN), m('automation'));
            secondRun(doc, 'follow_up', 'human');
            doc.runs.push({ ...doc.runs[1], id: 'run-3', index: 2, kind: 'retry', actor: 'human' });
            doc.runs.push({ ...doc.runs[1], id: 'run-4', index: 3, kind: 'rerun', actor: 'system' });
            doc.runs[2].failure = { class: 'none', kind: null, cause: null, gate: null };
            doc.runs[3].failure = { class: 'none', kind: null, cause: null, gate: null };
            doc.runs[2].status = 'failed';
            doc.events = ['human', 'human', 'automation'].map((actor, i) => ({
                at: at(9, 40 + i),
                type: 'review_comment',
                actor,
                detail: {},
                evidence: [`enrichment:pr/reviewComment#${i}`],
            }));
            doc.delivery.mergedBy = m('human');
            const touches = c(doc).touches;
            expect(touches).toEqual({
                answeredQuestions: m(1),
                followUpRuns: m(2),
                reviewComments: m(2),
                humanMerge: m(1),
            });
            const n = 1 + 2 + 2 + 1;
            expect(c(doc).humanUsd.value).toBeCloseTo((n * rates.minutesPerTouch * rates.humanHourlyUsd) / 60, 5);
        });

        it('an infrastructure rerun and a bot merge are no touch', () => {
            const doc = priced();
            doc.runs[0].failure = { class: 'infrastructure', kind: 'node', cause: 'preempted', gate: null };
            secondRun(doc, 'rerun', 'system');
            expect(c(doc).touches).toMatchObject({ followUpRuns: m(0), humanMerge: m(0) });
        });

        it('a touch whose actor is unknown is unmeasured with a lower bound, and so is humanUsd and totalUsd', () => {
            const doc = priced();
            question(doc, m(MIN), u('no answerer recorded'));
            const out = c(doc);
            expect(out.touches.answeredQuestions).toMatchObject({ state: 'unmeasured', lowerBound: 0 });
            expect(out.humanUsd).toMatchObject({ state: 'unmeasured', lowerBoundUsd: 0 });
            expect(out.totalUsd.state).toBe('unmeasured');
        });

        it('unmeasured tokens leave totalUsd unmeasured and list the measured parts, never 0', () => {
            const doc = plain();
            doc.cost.usd = u('no tokens recorded');
            const out = c(doc);
            expect(out.modelUsd).toMatchObject({
                state: 'unmeasured',
                reason: expect.stringMatching(/no tokens recorded/),
            });
            expect(out.totalUsd).toMatchObject({
                state: 'unmeasured',
                reason: expect.stringMatching(/modelUsd/),
                measuredParts: { computeUsd: out.computeUsd.value, humanUsd: out.humanUsd.value },
                lowerBoundUsd: out.computeUsd.value + out.humanUsd.value,
            });
            expect(out.totalUsd).not.toHaveProperty('value');
        });

        it('a document with no usd field at all is an unmeasured model cost', () => {
            const doc = plain();
            delete doc.cost.usd;
            expect(c(doc).modelUsd.state).toBe('unmeasured');
        });

        it('an unmeasured wall clock leaves computeUsd unmeasured', () => {
            const doc = priced();
            doc.cost.wallClockMs = u('no wall clock');
            expect(c(doc).computeUsd.state).toBe('unmeasured');
            expect(c(doc).totalUsd.state).toBe('unmeasured');
        });
    });
});

describe('evaluate-task validator: the goal-met table and the never-0 rule', () => {
    const doc = evidence('healthy-clarification');
    const out = () => score(doc, { outcome: { acceptanceMet: 'met' } });
    const violations = (o: Scored) => validate([o], []).ruleViolations;

    it('accepts scorer output', () => {
        expect(violations(out())).toEqual([]);
    });

    it('rejects an unmeasured systemMs or totalUsd that carries a value, or reads 0', () => {
        const o = out();
        o.time.systemMs = { state: 'unmeasured', reason: 'x', value: 0 };
        o.cost.totalUsd = { state: 'unmeasured', reason: 'x', value: 0 };
        expect(violations(o).map((v) => [v.dimension, v.reason])).toEqual([
            ['time', expect.stringMatching(/systemMs.*unmeasured.*value/)],
            ['cost', expect.stringMatching(/totalUsd.*unmeasured.*value/)],
        ]);
    });

    it('rejects a measured total that is not the sum of its measured parts, and a measured total with an unmeasured part', () => {
        const o = out();
        o.cost.modelUsd = { state: 'unmeasured', reason: 'x' };
        o.cost.totalUsd = { state: 'measured', value: 3 };
        expect(violations(o).map((v) => v.reason)).toEqual([expect.stringMatching(/totalUsd is measured.*modelUsd/)]);
        const p = out();
        p.cost.modelUsd = { state: 'measured', value: 1 };
        p.cost.computeUsd = { state: 'measured', value: 1 };
        p.cost.humanUsd = { state: 'measured', value: 1 };
        p.cost.totalUsd = { state: 'measured', value: 4 };
        expect(violations(p).map((v) => v.reason)).toEqual([expect.stringMatching(/not the sum/)]);
    });

    it('rejects a negative time, and a remainder that does not close the elapsed time', () => {
        const o = out();
        o.time.systemMs = { state: 'measured', value: -5 };
        expect(violations(o).map((v) => v.reason)).toEqual([expect.stringMatching(/systemMs is negative/)]);
        const p = out();
        p.time.systemMs = { state: 'measured', value: 10 };
        p.time.humanWaitMs = { state: 'measured', value: 5 };
        p.time.otherMs = { state: 'measured', value: 1 };
        p.time.elapsedMs = { state: 'measured', value: 20 };
        expect(violations(p).map((v) => v.reason)).toEqual([expect.stringMatching(/not elapsedMs/)]);
        p.time.otherMs = { state: 'measured', value: 5 };
        expect(violations(p)).toEqual([]);
    });
});

describe('evaluate-task evidence: model usage the board reports per run', () => {
    const board = () => json(join(EVIDENCE_FIXTURES, 'board-model-usage.json'));

    it('fills cost.tokens from the runs per-model usage and runs[].costUsd from their reported dollars', () => {
        const doc = extractBoard(board());
        expect(doc.cost.tokens).toEqual({
            state: 'measured',
            value: { input: 35, output: 80, cacheRead: 600, cacheCreation: 200 },
        });
        expect(doc.cost.usd.state).toBe('measured');
        expect((doc.runs as { costUsd: unknown }[]).map((r) => r.costUsd)).toEqual([
            { state: 'measured', value: 0.75 },
            { state: 'measured', value: 0.25 },
        ]);
    });

    it('makes modelUsd measured, from the reported dollars, on a task of claude runs', () => {
        const { modelUsd } = score(extractBoard(board())).cost;
        expect(modelUsd).toMatchObject({ state: 'measured', value: 1, basis: 'reported' });
    });

    it('prices the tokens when a run reports no dollars', () => {
        const input = board();
        for (const run of input.data.thread) run.runtime.costUsd = null;
        const { modelUsd } = score(extractBoard(input)).cost;
        expect(modelUsd).toMatchObject({ state: 'measured', basis: 'priced' });
    });

    it('is unmeasured, never zero, when a run reports nothing or a counter is missing', () => {
        const silent = board();
        delete silent.data.thread[0].runtime.modelUsage;
        expect(extractBoard(silent).cost.tokens).toMatchObject({ state: 'unmeasured' });
        expect(extractBoard(silent).cost.usd).toMatchObject({ state: 'unmeasured' });

        const partial = board();
        partial.data.thread[0].runtime.modelUsage[0].cacheRead = null;
        expect(extractBoard(partial).cost.tokens).toMatchObject({
            state: 'unmeasured',
            reason: expect.stringContaining('cacheRead'),
        });

        const none = board();
        for (const run of none.data.thread) delete run.runtime;
        const doc = extractBoard(none);
        expect(doc.cost.tokens.state).toBe('unmeasured');
        expect((doc.runs as { costUsd: { state: string } }[]).map((r) => r.costUsd.state)).toEqual([
            'unmeasured',
            'unmeasured',
        ]);
    });
});
