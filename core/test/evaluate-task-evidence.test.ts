import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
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
] as const;

const extract = (flag: string, input: string) =>
    spawnSync('node', [EXTRACT, flag, join(FIXTURES, input)], { encoding: 'utf8' });
const run = (name: string) => {
    const c = CASES.find((x) => x.name === name);
    if (!c) throw new Error(name);
    const r = extract(c.flag, c.input);
    expect(r.status, r.stderr).toBe(0);
    return { text: r.stdout, doc: JSON.parse(r.stdout) };
};

const validator = () => {
    const ajv = new Ajv2020({ strict: true });
    addFormats(ajv);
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
        expect(last.failure.class).toBe('agent');
        expect(doc.delivery.prState).toEqual({ state: 'measured', value: 'merged' });
    });

    it('a gate timeout with every test passing is a measured timeout, classed as infrastructure', () => {
        const { doc } = run('board-delivered-after-failed-run');
        const gate = doc.gates.value.find(
            (g: { name: string; attempt: number }) => g.name === 'test' && g.attempt === 1
        );
        expect(gate.timedOut).toEqual({ state: 'measured', value: true });
        expect(gate.failedTests).toEqual({ state: 'measured', value: 0 });
        expect(gate.durationMs).toEqual({ state: 'measured', value: 3000000 });
        expect(doc.runs[0].failure.class).toBe('infrastructure');
    });

    it('a retry that changed no code is told apart from one that did', () => {
        const { doc } = run('board-delivered-after-failed-run');
        expect(doc.runs.map((r: { newCommit: unknown }) => r.newCommit)).toEqual([
            { state: 'measured', value: true },
            { state: 'measured', value: false },
            { state: 'measured', value: true },
        ]);
        expect(doc.runs[1].kind).toBe('rerun');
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
        expect(doc.questions[1].waitMs.state).toBe('unmeasured');
    });

    it('a local session leaves gates unmeasured, and still measures what the transcript carries', () => {
        const { doc } = run('local-session-no-gates');
        expect(doc.gates.state).toBe('unmeasured');
        expect(doc.cost.gateMs.state).toBe('unmeasured');
        expect(doc.completeness.unmeasured).toContain('gates');
        expect(doc.questions[0].waitMs).toEqual({ state: 'measured', value: 1800000 });
        expect(doc.interruptions[0].durationMs).toEqual({ state: 'measured', value: 300000 });
        expect(doc.cost.wallClockMs).toEqual({ state: 'measured', value: 460000 });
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
