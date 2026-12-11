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
    score: (doc: unknown) => Scored;
    main: (argv: string[]) => Cli;
};
const { main: extractMain } = (await import(new URL('extract.mjs', `file://${EVIDENCE_DIR}/`).href)) as {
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
