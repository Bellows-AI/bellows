import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

/**
 * The evaluate-task evidence extractor: one board task (`bellows job investigate --json`) or one
 * local Claude Code transcript in, one executor-neutral evidence document out. The schema is
 * versioned, the output deterministic, and a fact the source does not carry is `unmeasured`, never 0.
 */

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const DIR = join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'evidence');
const EXTRACT = join(DIR, 'extract.mjs');
const FIXTURES = join(ROOT, 'core', 'test', 'fixtures', 'evidence');

const CASES = [
    { name: 'board-delivered-after-failed-run', flag: '--board', input: 'board-delivered-after-failed-run.json' },
    {
        name: 'board-interruption-and-question-wait',
        flag: '--board',
        input: 'board-interruption-and-question-wait.json',
    },
    { name: 'local-session-no-gates', flag: '--local', input: 'local-session-no-gates.jsonl' },
    { name: 'local-session-edit-trace', flag: '--local', input: 'local-session-edit-trace.jsonl' },
    { name: 'local-session-late-meta', flag: '--local', input: 'local-session-late-meta.jsonl' },
    { name: 'local-session-no-reply', flag: '--local', input: 'local-session-no-reply.jsonl' },
    { name: 'local-session-api-error-gap', flag: '--local', input: 'local-session-api-error-gap.jsonl' },
    { name: 'local-session-api-error-disordered', flag: '--local', input: 'local-session-api-error-disordered.jsonl' },
    { name: 'local-session-api-error-meta', flag: '--local', input: 'local-session-api-error-meta.jsonl' },
    {
        name: 'local-session-api-error-unrecovered',
        flag: '--local',
        input: 'local-session-api-error-unrecovered.jsonl',
    },
    { name: 'local-session-end-before-request', flag: '--local', input: 'local-session-end-before-request.jsonl' },
    { name: 'local-session-idle-gap', flag: '--local', input: 'local-session-idle-gap.jsonl' },
] as const;

const extract = (flag: string, input: string, extra: string[] = []) =>
    spawnSync('node', [EXTRACT, flag, join(FIXTURES, input), ...extra], { encoding: 'utf8' });
const run = (name: string) => {
    const c = CASES.find((x) => x.name === name);
    if (!c) throw new Error(name);
    const r = extract(c.flag, c.input);
    expect(r.status, r.stderr).toBe(0);
    return { text: r.stdout, doc: JSON.parse(r.stdout) };
};

const validator = () => {
    const ajv = new Ajv2020({ strict: true, formats: { 'date-time': true } });
    return ajv.compile(JSON.parse(readFileSync(join(DIR, 'schema.v1.json'), 'utf8')));
};

describe('evaluate-task evidence extractor', () => {
    it.each(CASES)('$name matches its expected document and validates against the schema', ({ name }) => {
        const { doc } = run(name);
        expect(doc).toEqual(JSON.parse(readFileSync(join(FIXTURES, `${name}.expected.json`), 'utf8')));
        const validate = validator();
        expect(validate(doc), JSON.stringify(validate.errors)).toBe(true);
        expect(doc.schemaVersion).toBe(1);
    });

    it.each(CASES)('$name prints the same bytes on every run', ({ name }) => {
        expect(run(name).text).toBe(run(name).text);
    });

    it('a merged PR after a failed last run: delivery is its own fact', () => {
        const { doc } = run('board-delivered-after-failed-run');
        const last = doc.runs[doc.runs.length - 1];
        expect(last.status).toBe('failed');
        expect(last.failure).toEqual({ class: 'gate', kind: 'gate', cause: 'verification', gate: 'test' });
        expect(doc.delivery.prState).toEqual({ state: 'measured', value: 'merged' });
    });

    it('a failed gate is its own class, never the agent and never infrastructure, with its name', () => {
        const { doc } = run('board-delivered-after-failed-run');
        expect(doc.runs[0].failure).toEqual({ class: 'gate', kind: 'gate', cause: 'environment', gate: 'test' });
        expect(doc.runs[1].failure.class).toBe('none');
    });

    it('an unstamped gate killed at its deadline is a timeout read from the output, with a lower bound only', () => {
        const { doc } = run('board-delivered-after-failed-run');
        const gate = doc.gates.value.find(
            (g: { run: string; name: string }) => g.run === 'run-a1' && g.name === 'test'
        );
        expect(gate.timedOut).toEqual({ state: 'measured', value: true });
        expect(gate.timeoutMs).toEqual({ state: 'measured', value: 1800000 });
        expect(gate.failedTests).toEqual({ state: 'measured', value: 0 });
        expect(gate.durationMs.state).toBe('unmeasured');
        expect(gate.durationLowerBoundMs).toEqual({ state: 'measured', value: 1800000 });
        expect(gate.evidence).toEqual(['run:run-a1/gate:test#1', 'run:run-a1/gate:test#1/output']);
    });

    it('an unstamped gate with no deadline text has an unmeasured timeout, never false', () => {
        const { doc } = run('board-delivered-after-failed-run');
        const gate = doc.gates.value.find(
            (g: { run: string; name: string }) => g.run === 'run-a3' && g.name === 'test'
        );
        expect(gate.timedOut.state).toBe('unmeasured');
        const lint = doc.gates.value.find(
            (g: { run: string; name: string }) => g.run === 'run-a1' && g.name === 'lint'
        );
        expect(lint.timedOut.state).toBe('unmeasured');
        expect(lint.durationLowerBoundMs.state).toBe('unmeasured');
    });

    it('gate time: the exact sum stays unmeasured, the lower bound counts what it covers and what it does not', () => {
        const { doc } = run('board-delivered-after-failed-run');
        expect(doc.cost.gateMs.state).toBe('unmeasured');
        // run-a2 test 20 min stamped + run-a1 test 1800000 ms deadline; uncovered: a1 lint, a2 build, a3 test.
        expect(doc.cost.gateMsLowerBound).toEqual({
            state: 'measured',
            value: { ms: 1200000 + 1800000, uncovered: 3, unlistedRuns: 0 },
        });
    });

    it('a reused gate did not run and adds no gate time; a pending gate is not a run', () => {
        const { doc } = run('board-delivered-after-failed-run');
        const reused = doc.gates.value.find(
            (g: { run: string; name: string }) => g.run === 'run-a2' && g.name === 'lint'
        );
        expect(reused.reused).toBe(true);
        const pending = doc.gates.value.find(
            (g: { run: string; name: string }) => g.run === 'run-a1' && g.name === 'build'
        );
        expect(pending.status).toBe('pending');
        expect(pending.reused).toBe(false);
        expect(pending.timedOut.state).toBe('unmeasured');
        // Neither is counted as uncovered gate time (see the sum above).
    });

    it('a stamped gate keeps the measured path', () => {
        const { doc } = run('board-delivered-after-failed-run');
        const gate = doc.gates.value.find(
            (g: { run: string; name: string }) => g.run === 'run-a2' && g.name === 'test'
        );
        expect(gate.durationMs).toEqual({ state: 'measured', value: 1200000 });
        expect(gate.timedOut).toEqual({ state: 'measured', value: false });
    });

    it('a retry that changed no code is told apart from one that did', () => {
        const { doc } = run('board-delivered-after-failed-run');
        expect(doc.runs.map((r: { newCommit: unknown }) => r.newCommit)).toEqual([
            { state: 'measured', value: true },
            { state: 'measured', value: false },
            { state: 'measured', value: true },
        ]);
        expect(doc.runs[1].kind).toBe('retry');
    });

    it('an infrastructure interruption has its timestamp and an unmeasured duration on the board', () => {
        const { doc } = run('board-interruption-and-question-wait');
        expect(doc.interruptions.map((i: { at: string; kind: string }) => [i.at, i.kind])).toEqual([
            ['2030-02-01T08:30:00.000Z', 'node_loss'],
            ['2030-02-01T08:45:00.000Z', 'interruption'],
        ]);
        expect(doc.interruptions[0].durationMs.state).toBe('unmeasured');
    });

    it('a long question wait is measured, and an unanswered question is not a zero wait', () => {
        const { doc } = run('board-interruption-and-question-wait');
        expect(doc.questions[0].waitMs).toEqual({ state: 'measured', value: 745 * 60000 });
        expect(doc.questions[0].answeredBy).toEqual({ state: 'measured', value: 'human' });
        expect(doc.questions[0].answeredByBasis).toBe('recorded');
        expect(doc.questions[0].evidence).toContain('run:run-b1/question:q-1#0/answeredBy');
        expect(doc.questions[2].answeredBy).toEqual({ state: 'measured', value: 'human' });
        expect(doc.questions[2].answeredByBasis).toBe('no answerer recorded');
        expect(doc.questions[1].answeredBy.state).toBe('unmeasured');
        expect(JSON.stringify(doc)).not.toMatch(/dev-b|Dev B|avatar/);
        expect(doc.questions[1].waitMs.state).toBe('unmeasured');
    });

    it('an answer by a task is no person’s', () => {
        const input = JSON.parse(readFileSync(join(FIXTURES, 'board-interruption-and-question-wait.json'), 'utf8'));
        const [answered] = input.data.thread[0].questions;
        answered.answeredBy = null;
        answered.answeredByTask = { taskId: 'task-above' };
        const dir = mkdtempSync(join(tmpdir(), 'evidence-'));
        const file = join(dir, 'input.json');
        writeFileSync(file, JSON.stringify(input));
        const r = spawnSync('node', [EXTRACT, '--board', file], { encoding: 'utf8' });
        expect(r.status, r.stderr).toBe(0);
        const doc = JSON.parse(r.stdout);
        expect(doc.questions[0].answeredBy).toEqual({ state: 'measured', value: 'agent' });
        expect(doc.questions[0].answeredByBasis).toBe('recorded');
        expect(doc.questions[0].evidence).toContain('run:run-b1/question:q-1#0/answeredBy');
        expect(
            doc.events.find(
                (e: { type: string; evidence: string[] }) =>
                    e.type === 'question_answered' && e.evidence[0] === 'run:run-b1/question:q-1#0'
            )?.actor
        ).toBe('agent');
        // A person's answer without a recorded person is still a person's.
        expect(doc.questions[2].answeredBy).toEqual({ state: 'measured', value: 'human' });
        const validate = validator();
        expect(validate(doc), JSON.stringify(validate.errors)).toBe(true);
    });

    it('a local session leaves gates unmeasured, and still measures what the transcript carries', () => {
        const { doc } = run('local-session-no-gates');
        expect(doc.gates.state).toBe('unmeasured');
        expect(doc.cost.gateMs.state).toBe('unmeasured');
        expect(doc.completeness.unmeasured).toContain('gates');
        expect(doc.questions[0].waitMs).toEqual({ state: 'measured', value: 1800000 });
        expect(doc.interruptions[0].durationMs).toEqual({ state: 'measured', value: 300000 });
        // Two requests: 09:00:00 to 09:31:40 less the 30 minute question wait, plus 10:00:00 to 10:06:00 less the 5 minute API error downtime.
        expect(doc.cost.wallClockMs).toEqual({ state: 'measured', value: 160000 });
    });

    it('every run carries a stop reason that is one of the enum, never forced into a class', () => {
        const reasons = (name: string) => run(name).doc.runs.map((r: { stopReason: string }) => r.stopReason);
        // A gate failure, a success, then a last run that failed on a gate again.
        expect(reasons('board-delivered-after-failed-run')).toEqual(['gate_failed', 'finished', 'gate_failed']);
        // A run ending with an unanswered question asked; a stop by a recorded person is a stop by a person.
        expect(reasons('board-interruption-and-question-wait')).toEqual(['asked', 'stopped_by_person']);
        // The session ends on a person's interrupt.
        expect(reasons('local-session-no-gates')).toEqual(['stopped_by_person']);
        expect(reasons('local-session-edit-trace')).toEqual(['finished']);
    });

    it('a stopped run with no recorded person, and a failed agent run, stay unknown', () => {
        const input = JSON.parse(readFileSync(join(FIXTURES, 'board-interruption-and-question-wait.json'), 'utf8'));
        const thread = input.data.thread;
        thread[1].stoppedBy = null;
        thread[0].status = 'failed';
        thread[0].failureKind = 'agent_error';
        thread[0].questions = [];
        const dir = mkdtempSync(join(tmpdir(), 'evidence-'));
        const file = join(dir, 'input.json');
        writeFileSync(file, JSON.stringify(input));
        const r = spawnSync('node', [EXTRACT, '--board', file], { encoding: 'utf8' });
        expect(r.status, r.stderr).toBe(0);
        expect(JSON.parse(r.stdout).runs.map((x: { stopReason: string }) => x.stopReason)).toEqual([
            'unknown',
            'unknown',
        ]);
    });

    it('a board task has no tool-call order: the trace is unmeasured, not empty', () => {
        expect(run('board-delivered-after-failed-run').doc.trace.state).toBe('unmeasured');
    });

    it('a local session traces edits and test runs in order, classing files and reading the result', () => {
        const trace = run('local-session-edit-trace').doc.trace;
        expect(trace.state).toBe('measured');
        const rows = trace.value.map((t: { kind: string; fileClass: string | null; outcome: string | null }) =>
            [t.kind, t.fileClass, t.outcome].join(':')
        );
        expect(rows).toEqual([
            'edit:code:',
            'test_run::failed',
            'edit:test:',
            'test_run::passed',
            'edit:doc:',
            'edit:code:',
        ]);
    });

    it('a local session with no edit or test call has an empty measured trace; a passing npm test is a test run', () => {
        const trace = run('local-session-no-gates').doc.trace;
        expect(trace.value).toHaveLength(1);
        expect(trace.value[0]).toMatchObject({ kind: 'test_run', outcome: 'passed' });
    });

    it('a local turn ends at its last entry before the next person message, so idle time is never agent time', () => {
        const { doc } = run('local-session-idle-gap');
        const ends = doc.events.filter((e: { type: string }) => e.type === 'turn_finished');
        expect(ends.map((e: { at: string }) => e.at)).toEqual(['2030-05-02T10:01:00.000Z', '2030-05-03T10:02:00.000Z']);
        expect(ends[0].actor).toBe('agent');
    });

    it('a late meta or notification entry never becomes the turn end or worked time', () => {
        const { doc } = run('local-session-late-meta');
        const ends = doc.events.filter((e: { type: string }) => e.type === 'turn_finished');
        expect(ends.map((e: { at: string }) => e.at)).toEqual(['2030-05-06T10:01:00.000Z', '2030-05-07T09:01:00.000Z']);
        expect(doc.runs[0].wallClockMs).toEqual({ state: 'measured', value: 2 * 60000 });
    });

    it('a span with no assistant entry has no turn end, and borrows no other entry timestamp', () => {
        const { doc } = run('local-session-no-reply');
        const ends = doc.events.filter((e: { type: string }) => e.type === 'turn_finished');
        expect(ends.map((e: { at: string }) => e.at)).toEqual(['2030-05-08T10:01:00.000Z']);
        // The second request has no agent entry: its worked time is unknown, not 0.
        expect(doc.runs[0].wallClockMs.state).toBe('unmeasured');
        // The last request got no reply: the agent did not finish, whatever its earlier turn said.
        expect(doc.runs[0].stopReason).toBe('unknown');
    });

    it('downtime across an API error is taken out of worked time by its measured duration', () => {
        const { doc } = run('local-session-api-error-gap');
        expect(doc.interruptions[0].durationMs).toEqual({ state: 'measured', value: 24 * 3600000 });
        expect(doc.runs[0].wallClockMs).toEqual({ state: 'measured', value: 60000 });
    });

    it('worked time is unmeasured when an interruption inside it has no measured duration', () => {
        const { doc } = run('local-session-api-error-disordered');
        expect(doc.interruptions[0].durationMs.state).toBe('unmeasured');
        expect(doc.runs[0].wallClockMs.state).toBe('unmeasured');
    });

    it('an interruption recovers at the next agent entry, never a meta notification in between', () => {
        const { doc } = run('local-session-api-error-meta');
        expect(doc.interruptions[0].resumedAt).toEqual({ state: 'measured', value: '2030-05-14T10:01:00.000Z' });
        expect(doc.interruptions[0].durationMs).toEqual({ state: 'measured', value: 24 * 3600000 });
        expect(doc.runs[0].wallClockMs).toEqual({ state: 'measured', value: 60000 });
    });

    it('a recovery that is missing, earlier than the error, or after the next request leaves resumedAt and duration unmeasured', () => {
        for (const name of ['local-session-api-error-disordered', 'local-session-api-error-unrecovered']) {
            const [it] = run(name).doc.interruptions;
            expect(it.resumedAt.state, name).toBe('unmeasured');
            expect(it.durationMs.state, name).toBe('unmeasured');
        }
    });

    it('an agent entry dated before its request is no turn end and makes worked time unmeasured, never 0', () => {
        const { doc } = run('local-session-end-before-request');
        expect(doc.events.filter((e: { type: string }) => e.type === 'turn_finished')).toEqual([]);
        expect(doc.runs[0].wallClockMs.state).toBe('unmeasured');
        expect(doc.runs[0].wallClockMs.reason).toMatch(/dated after/);
        // The run-end boundary is the same entry: invalid, so no end, no task end, and no stop reason.
        expect(doc.runs[0].finishedAt.state).toBe('unmeasured');
        expect(doc.task.endedAt.state).toBe('unmeasured');
        expect(doc.runs[0].stopReason).toBe('unknown');
    });

    it('a malformed usage counter leaves tokens unmeasured, and an absent cache counter is none', () => {
        const lines = readFileSync(join(FIXTURES, 'local-session-end-before-request.jsonl'), 'utf8').trim().split('\n');
        const bad = JSON.parse(lines[1] ?? '');
        bad.message.usage.output_tokens = 'many';
        const dir = mkdtempSync(join(tmpdir(), 'evidence-'));
        const write = (usage: unknown) => {
            const file = join(dir, `${Math.random()}.jsonl`);
            const entry = { ...bad, message: { ...bad.message, usage } };
            writeFileSync(file, `${lines[0]}\n${JSON.stringify(entry)}\n`);
            return JSON.parse(spawnSync('node', [EXTRACT, '--local', file], { encoding: 'utf8' }).stdout).cost.tokens;
        };
        expect(write(bad.message.usage).state).toBe('unmeasured');
        expect(write({ input_tokens: 3, output_tokens: 4 })).toEqual({
            state: 'measured',
            value: { input: 3, output: 4, cacheRead: 0, cacheCreation: 0 },
        });
    });

    it('a malformed usage counter leaves dollars unmeasured, never a price of the valid part', () => {
        const lines = readFileSync(join(FIXTURES, 'local-session-end-before-request.jsonl'), 'utf8').trim().split('\n');
        const base = JSON.parse(lines[1] ?? '');
        const dir = mkdtempSync(join(tmpdir(), 'evidence-'));
        const usd = (usage: unknown) => {
            const file = join(dir, `${Math.random()}.jsonl`);
            const message = { ...base.message, model: 'model-priced-a', usage };
            writeFileSync(file, `${lines[0]}\n${JSON.stringify({ ...base, message })}\n`);
            return JSON.parse(spawnSync('node', [EXTRACT, '--local', file], { encoding: 'utf8' }).stdout).cost.usd;
        };
        expect(usd({ input_tokens: 1000000, output_tokens: 'many' }).state).toBe('unmeasured');
        expect(usd({ input_tokens: 1000000, output_tokens: 0 }).value).toBe(2);
    });

    it('a verification command named by the caller is a test run with its result; read-only calls are not', () => {
        const trace = (extra: string[]) => {
            const r = extract('--local', 'local-session-gate-runs.jsonl', extra);
            expect(r.status, r.stderr).toBe(0);
            return JSON.parse(r.stdout).trace.value.map(
                (s: { kind: string; fileClass: string | null; outcome: string | null }) =>
                    [s.kind, s.fileClass, s.outcome].join(':')
            );
        };
        const expected = ['edit:code:', 'test_run::failed', 'edit:test:', 'test_run::passed', 'test_run::passed'];
        expect(trace(['--verify-command', 'factory-gate\\s+[^-\\s]', '--verify-command', 'verify:ui'])).toEqual(
            expected
        );
        // A broad pattern still skips the read-only reads of a stored report and the list.
        expect(trace(['--verify-command', 'factory-gate', '--verify-command', 'verify:ui'])).toEqual(expected);
        // With no extra pattern the plugin knows only generic runners.
        expect(trace([])).toEqual(['edit:code:', 'edit:test:']);
    });

    it('refuses a missing or unreadable input with exit 2 and no document', () => {
        const none = spawnSync('node', [EXTRACT], { encoding: 'utf8' });
        expect(none.status).toBe(2);
        expect(none.stdout).toBe('');
        const bad = extract('--board', 'local-session-no-gates.jsonl');
        expect(bad.status).toBe(2);
        expect(bad.stdout).toBe('');
    });

    it('ships the README beside the schema', () => {
        expect(existsSync(join(DIR, 'README.md'))).toBe(true);
    });
});

describe('evaluate-task evidence: variant and dollars', () => {
    const local = (name: string) => {
        const r = extract('--local', name);
        expect(r.status, r.stderr).toBe(0);
        return JSON.parse(r.stdout);
    };
    const prices = JSON.parse(readFileSync(join(DIR, '..', 'cost', 'prices.v1.json'), 'utf8'));

    it('ships a price table with its version and date', () => {
        expect(prices.version).toBe(1);
        expect(prices.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(Object.keys(prices.models).length).toBeGreaterThan(0);
    });

    it('prices tokens by message and model against the table, and names the table', () => {
        const doc = local('local-session-priced.jsonl');
        const p = prices.models['model-priced-a'];
        const per = (1000000 * p.input + 100000 * p.output + 2000000 * p.cacheRead + 400000 * p.cacheCreation) / 1e6;
        expect(doc.cost.usd).toEqual({
            state: 'measured',
            value: Math.round(per * 2 * 1e6) / 1e6,
            priceTable: { version: prices.version, date: prices.date },
        });
        expect(doc.variant.model).toEqual({ state: 'measured', value: 'model-priced-a' });
        expect(validator()(doc)).toBe(true);
    });

    it('a model missing from the price table is unmeasured cost, never zero', () => {
        const doc = local('local-session-unpriced.jsonl');
        expect(doc.cost.usd.state).toBe('unmeasured');
        expect(doc.cost.usd.reason).toContain('model-not-in-table');
        expect(doc.variant.model).toEqual({ state: 'measured', value: 'model-not-in-table+model-priced-a' });
        expect(validator()(doc)).toBe(true);
    });

    it('a source without a model, executor or skill version leaves the variant unmeasured', () => {
        for (const doc of [local('local-session-no-gates.jsonl'), run('board-delivered-after-failed-run').doc]) {
            expect(doc.cost.usd.state).toBe('unmeasured');
            for (const k of ['executor', 'model', 'skillVersion']) expect(doc.variant[k].state).toBe('unmeasured');
        }
    });
});
