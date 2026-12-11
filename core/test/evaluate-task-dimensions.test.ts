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
const EVIDENCE_FIXTURES = join(ROOT, 'core', 'test', 'fixtures', 'evidence');
const EVIDENCE_DIR = join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'evidence');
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
    score: (doc: unknown, judgments?: unknown) => Scored;
    main: (argv: string[]) => Cli;
};
const { main: extractMain, extractBoard } = (await import(new URL('extract.mjs', `file://${EVIDENCE_DIR}/`).href)) as {
    main: (argv: string[]) => Cli;
    extractBoard: (input: unknown) => { delivery: Record<string, unknown> };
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
const DIMENSIONS = ['outcome', 'autonomy', 'efficiency', 'discipline', 'inputReadiness'];
const MIN = 60000;
/** inputReadiness changed its complexity scale (S/M/L/XL to human-time buckets), so it and the spec are v2. */
const SCALE_CHANGED_VERSION = 2;

describe('evaluate-task dimensions: spec', () => {
    const spec = json(join(DIR, 'spec.v2.json'));

    it('defines exactly the five dimensions, each versioned, with a missingness rule and no total', () => {
        expect(spec.version).toBe(2);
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
        expect(readdirSync(DIR).filter((f) => f.startsWith('spec.'))).toEqual(['spec.v2.json']);
    });

    it('the complexity protocol answers with an estimated human-time bucket', () => {
        const answer: string = spec.protocols['complexity-stratum'].answer;
        for (const b of ['<15m', '15-60m', '1-4h', '>4h']) expect(answer).toContain(b);
        expect(answer).not.toMatch(/\bXL\b/);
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
            expect(out.specVersion).toBe(2);
            for (const d of DIMENSIONS)
                expect(out.dimensions[d]?.version).toBe(d === 'inputReadiness' ? SCALE_CHANGED_VERSION : 1);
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
        expect(o?.band).toMatchObject({ state: 'needs_judge' });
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
            expect(out[d]?.subMeasures[m]?.protocol).toMatch(/^spec\.v2\.json#\/protocols\//);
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
        const spec = json(join(DIR, 'spec.v2.json'));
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
            protocol: 'spec.v2.json#/protocols/plan-fidelity',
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
        expect(report.dimensions.outcome).toMatchObject({
            tasks: 8,
            compared: 0,
            outputNeedsJudge: 6,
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

describe('evaluate-task dimensions: outcome scores acceptance', () => {
    const base = evidence('healthy-clarification');
    const withDelivery = (prState: string, lastStatus = 'succeeded') => {
        const doc = structuredClone(base);
        doc.delivery.prState = { state: 'measured', value: prState };
        doc.runs[doc.runs.length - 1].status = lastStatus;
        return doc;
    };
    const outcomeOf = (doc: unknown, acceptanceMet?: string) =>
        score(doc, acceptanceMet === undefined ? {} : { outcome: { acceptanceMet } }).dimensions.outcome as Dimension;

    it.each([
        ['met', 'merged', 1],
        ['met', 'open', 2],
        ['partly', 'merged', 2],
        ['partly', 'open', 3],
        ['not_met', 'merged', 3],
        ['not_met', 'open', 4],
        ['met', 'closed', 4],
        ['partly', 'closed', 4],
        ['not_met', 'closed', 4],
        ['met', 'none', 2],
        ['not_met', 'none', 4],
    ])('acceptance %s with delivery %s is band %i', (acceptance, delivery, band) => {
        expect(outcomeOf(withDelivery(delivery), acceptance).band).toEqual({
            state: 'measured',
            value: band,
            basis: 'deterministic',
        });
    });

    it('writes the table in the spec, matching what the scorer computes', () => {
        const spec = json(join(DIR, 'spec.v2.json'));
        expect(spec.dimensions.outcome.bandTable).toEqual({
            met: { merged: 1, open: 2, closed: 4 },
            partly: { merged: 2, open: 3, closed: 4 },
            not_met: { merged: 3, open: 4, closed: 4 },
        });
    });

    it('without a judged acceptanceMet the band is needs_judge, whatever the merge state', () => {
        for (const state of ['merged', 'open', 'closed']) {
            const o = outcomeOf(withDelivery(state));
            expect(o.band).toEqual({ state: 'needs_judge', protocol: 'spec.v2.json#/protocols/acceptance-criteria' });
            expect(o.subMeasures.acceptanceMet?.state).toBe('needs_judge');
        }
    });

    it('an unmeasured acceptanceMet leaves the band unmeasured, never a guess from merge state', () => {
        for (const answer of ['unmeasured', 'unmet']) {
            const o = outcomeOf(withDelivery('merged'), answer);
            expect(o.subMeasures.acceptanceMet?.state).toBe('unmeasured');
            expect(o.band.state).toBe('unmeasured');
        }
    });

    it('unmeasured delivery leaves the band unmeasured even with a judged acceptanceMet', () => {
        expect(outcomeOf(evidence('unmerged-no-pr-state'), 'met').band.state).toBe('unmeasured');
    });

    it('a failed last run no longer lowers the band; it stays a sub-measure', () => {
        const ok = outcomeOf(withDelivery('merged'), 'met');
        const failed = outcomeOf(withDelivery('merged', 'failed'), 'met');
        expect(failed.band).toEqual(ok.band);
        expect(failed.band).toMatchObject({ value: 1 });
        expect(failed.subMeasures.lastRunFailed).toEqual({ state: 'measured', value: true });
        expect(failed.subMeasures.deliveredDespiteFailedLastRun).toEqual({ state: 'measured', value: true });
        expect(failed.subMeasures.deliveryState).toEqual({ state: 'measured', value: 'merged' });
    });

    it('records the judged acceptanceMet as a judge-basis sub-measure', () => {
        expect(outcomeOf(withDelivery('merged'), 'partly').subMeasures.acceptanceMet).toEqual({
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

    it('rejects an outcome band that is not the acceptanceMet and delivery band, or has no judged acceptanceMet', () => {
        const out = judged({ outcome: { acceptanceMet: 'met' } });
        out.dimensions.outcome!.band = { state: 'measured', value: 2, basis: 'deterministic' } as Measure;
        expect(violations(out)).toEqual([
            { task: doc.source.id, dimension: 'outcome', reason: expect.stringMatching(/not the acceptanceMet met/) },
        ]);
        const guess = judged({});
        guess.dimensions.outcome!.band = { state: 'measured', value: 1, basis: 'deterministic' } as Measure;
        expect(violations(guess)).toEqual([
            {
                task: doc.source.id,
                dimension: 'outcome',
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
        expect(out.dimensions.outcome?.band).toMatchObject({ state: 'measured', value: 2 });
        expect(out.dimensions.discipline?.band).toMatchObject({ state: 'measured', value: 2, suggestedBand: 2 });
        expect(scoreMain(['a', 'b', 'c'])).toMatchObject({ code: 2, stderr: expect.stringContaining('usage') });
    });
});

describe('evaluate-task dimensions: a spec the judge cannot see', () => {
    const spec = json(join(DIR, 'spec.v2.json'));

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

describe('evaluate-task evidence: a closed pull request carries its close time', () => {
    const board = () => json(join(EVIDENCE_FIXTURES, 'board-delivered-after-failed-run.json'));

    it('delivery.closedAt is measured from enrichment.pr.closedAt, and absent without one', () => {
        const withClose = { ...board(), enrichment: { pr: { state: 'closed', mergedAt: null, closedAt: '2030-01-02T00:00:00.000Z', mergedBy: null, reviewComments: [] } } };
        expect(extractBoard(withClose).delivery.closedAt).toEqual({ state: 'measured', value: '2030-01-02T00:00:00.000Z' });
        const without = { ...board(), enrichment: { pr: { state: 'closed', mergedAt: null, mergedBy: null, reviewComments: [] } } };
        expect(extractBoard(without).delivery).not.toHaveProperty('closedAt');
    });
});
