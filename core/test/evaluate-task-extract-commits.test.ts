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
const FIXTURES = join(ROOT, 'core', 'test', 'fixtures', 'evidence');
const withCommits = (name: string, commits: { sha: string; at: string }[]) => ({
    ...JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')),
    enrichment: { commits },
});
const newCommits = (doc: any) => doc.runs.map((r: any) => r.newCommit);

// Fixture windows (createdAt to finishedAt): run-a1 10:00-11:40, run-a2 12:00-12:30 (a gate-only retry), run-a3 13:00-13:20.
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
                { sha: 'a', at: '2030-01-01T12:00:00.000Z' },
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

    it('a commit in two windows goes to the later run', () => {
        const raw = input([{ sha: 'a', at: '2030-01-01T12:10:00.000Z' }]);
        // Make run-a1 reach into run-a2's window.
        raw.data.thread.find((r: any) => r.id === 'run-a1').finishedAt = '2030-01-01T12:20:00.000Z';
        const doc = extractBoard(raw);
        expect(newCommits(doc).map((c: any) => c.value)).toEqual([false, true, false]);
        expect(doc.delivery.outsideRunCommits).toEqual({ state: 'measured', value: 0 });
    });

    it('a run with no createdAt cannot place a commit', () => {
        const raw = input([IN_A1, IN_A3]);
        raw.data.thread.find((r: any) => r.id === 'run-a2').createdAt = null;
        const doc = extractBoard(raw);
        expect(doc.runs.find((r: any) => r.id === 'run-a2').newCommit.state).toBe('unmeasured');
    });
});

describe('a run claimed again after an infrastructure loss keeps its commits', () => {
    it('driver drained and runner pod deleted: commits made before the loss belong to the run', () => {
        const doc = extractBoard(
            withCommits('board-resumed-after-drain.json', [
                { sha: 'a', at: '2030-03-01T11:08:00.000Z' },
                { sha: 'b', at: '2030-03-01T11:12:00.000Z' },
                { sha: 'c', at: '2030-03-01T11:15:00.000Z' },
                { sha: 'd', at: '2030-03-01T11:18:00.000Z' },
            ])
        );
        expect(doc.runs[0].newCommit).toEqual({ state: 'measured', value: true });
        expect(doc.delivery.outsideRunCommits).toEqual({ state: 'measured', value: 0 });
    });

    it('repeated lease expiry: commits before and after the loss belong to the run', () => {
        const doc = extractBoard(
            withCommits('board-resumed-after-lease-expiry.json', [
                { sha: 'a', at: '2030-03-01T21:27:00.000Z' },
                { sha: 'b', at: '2030-03-01T21:27:00.000Z' },
                { sha: 'c', at: '2030-03-01T21:27:00.000Z' },
                { sha: 'd', at: '2030-03-01T22:58:00.000Z' },
            ])
        );
        expect(doc.runs[0].newCommit).toEqual({ state: 'measured', value: true });
        expect(doc.delivery.outsideRunCommits).toEqual({ state: 'measured', value: 0 });
    });

    it('startedAt stays the latest claim and the task starts at the first run creation', () => {
        const doc = extractBoard(withCommits('board-resumed-after-drain.json', []));
        expect(doc.runs[0].startedAt).toEqual({ state: 'measured', value: '2030-03-01T23:54:00.000Z' });
        expect(doc.runs[0].createdAt).toEqual({ state: 'measured', value: '2030-03-01T11:06:00.000Z' });
        expect(doc.task.startedAt).toEqual({ state: 'measured', value: '2030-03-01T11:06:00.000Z' });
    });

    it('a commit before the run was created is still outside every run', () => {
        const doc = extractBoard(
            withCommits('board-resumed-after-drain.json', [{ sha: 'a', at: '2030-03-01T11:05:00.000Z' }])
        );
        expect(doc.delivery.outsideRunCommits).toEqual({ state: 'measured', value: 1 });
        expect(doc.runs[0].newCommit.value).toBe(false);
    });
});
