import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

/**
 * `extract.mjs` places each `enrichment.commits[]` entry in the run whose `[startedAt, finishedAt]`
 * contains it. In-process: the extractor is imported, never spawned, and reads no clock or network.
 */

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const EVIDENCE = join(ROOT, 'plugins', 'dev-toolkit', 'skills', 'evaluate-task', 'evidence');
const FIXTURE = join(ROOT, 'core', 'test', 'fixtures', 'evidence', 'board-delivered-after-failed-run.json');

const { extractBoard } = (await import(new URL(`file://${join(EVIDENCE, 'extract.mjs')}`).href)) as any;
const input = (commits?: { sha: string; at: string }[]) => {
    const raw = JSON.parse(readFileSync(FIXTURE, 'utf8'));
    if (commits) raw.enrichment.commits = commits;
    else delete raw.enrichment.commits;
    return raw;
};
const newCommits = (doc: any) => doc.runs.map((r: any) => r.newCommit);

// Fixture windows: run-a1 10:01-11:40, run-a2 12:01-12:30 (a gate-only retry), run-a3 13:01-13:20.
const IN_A1 = { sha: 'aaaaaaa', at: '2030-01-01T10:30:00.000Z' };
const IN_A3 = { sha: 'bbbbbbb', at: '2030-01-01T13:10:00.000Z' };
const BETWEEN_RUNS = { sha: 'ccccccc', at: '2030-01-01T12:45:00.000Z' };

describe('extract.mjs maps commits to runs', () => {
    it('a run with a commit in its window has newCommit true; a gate-only retry has false', () => {
        const doc = extractBoard(input([IN_A1, IN_A3]));
        expect(newCommits(doc)).toEqual([
            { state: 'measured', value: true },
            { state: 'measured', value: false },
            { state: 'measured', value: true },
        ]);
        expect(doc.delivery.outsideRunCommits).toEqual({ state: 'measured', value: 0 });
    });

    it('the window is inclusive at both stamps', () => {
        const doc = extractBoard(
            input([
                { sha: 'a', at: '2030-01-01T12:01:00.000Z' },
                { sha: 'b', at: '2030-01-01T12:30:00.000Z' },
            ])
        );
        expect(newCommits(doc).map((c: any) => c.value)).toEqual([false, true, false]);
    });

    it('known commits with none in any window measure every run false', () => {
        const doc = extractBoard(input([BETWEEN_RUNS]));
        expect(newCommits(doc).map((c: any) => c.value)).toEqual([false, false, false]);
    });

    it('a commit outside every run window is counted, with a pointer to it', () => {
        const doc = extractBoard(input([IN_A1, BETWEEN_RUNS, IN_A3]));
        expect(doc.delivery.outsideRunCommits).toEqual({ state: 'measured', value: 1 });
        expect(doc.delivery.evidence).toContain('enrichment:commit#1');
        expect(doc.delivery.evidence).not.toContain('enrichment:commit#0');
        expect(newCommits(doc).map((c: any) => c.value)).toEqual([true, false, true]);
    });

    it('stays unmeasured when no commits were supplied, never false', () => {
        const doc = extractBoard(input());
        for (const c of newCommits(doc)) expect(c.state).toBe('unmeasured');
        expect(doc.delivery.outsideRunCommits.state).toBe('unmeasured');
    });

    it('stays unmeasured for a run without a start or finish stamp', () => {
        const raw = input([IN_A1, IN_A3]);
        const a2 = raw.data.thread.find((r: any) => r.id === 'run-a2');
        a2.finishedAt = null;
        const doc = extractBoard(raw);
        expect(newCommits(doc).map((c: any) => c.state)).toEqual(['measured', 'unmeasured', 'measured']);
        // With a run that has no window, "outside every run" cannot be said.
        expect(doc.delivery.outsideRunCommits.state).toBe('unmeasured');
    });

    it('the headShas input is gone: it no longer measures anything', () => {
        const raw = input();
        raw.enrichment.headShas = { 'run-a1': '1111111', 'run-a2': '1111111', 'run-a3': '2222222' };
        for (const c of newCommits(extractBoard(raw))) expect(c.state).toBe('unmeasured');
    });

    it('the document validates against the schema, and the output is deterministic', () => {
        const schema = JSON.parse(readFileSync(join(EVIDENCE, 'schema.v1.json'), 'utf8'));
        const validate = new Ajv2020({ strict: true, formats: { 'date-time': true } }).compile(schema);
        const doc = extractBoard(input([IN_A1, BETWEEN_RUNS, IN_A3]));
        expect(validate(doc), JSON.stringify(validate.errors)).toBe(true);
        expect(JSON.stringify(extractBoard(input([IN_A1, BETWEEN_RUNS, IN_A3])))).toBe(JSON.stringify(doc));
    });
});
