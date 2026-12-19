import { describe, expect, it } from 'vitest';
import { json, refusal, runCli } from './harness.js';

const VIEW = {
    replay: {
        id: 'rep-1',
        sourceId: 'task-1',
        status: 'failed',
        executor: null,
        model: 'm1',
        overrides: { model: 'm1' },
        startRevision: 'abc123',
        startExact: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        wallClockMs: 300000,
        agentTurns: 5,
    },
    comparison: {
        source: {
            jobId: 'task-1',
            status: 'succeeded',
            wallClockMs: 600000,
            agentTurns: 12,
            tokens: { input: 7, output: 100, cacheRead: null, cacheCreation: null },
            tokenState: 'measured',
            gates: [{ name: 'test', status: 'passed' }],
            prUrl: 'https://github.com/acme/web/pull/7',
        },
        replay: {
            jobId: 'rep-1',
            status: 'failed',
            wallClockMs: 300000,
            agentTurns: 5,
            tokens: null,
            tokenState: 'unmeasured',
            gates: [{ name: 'test', status: 'failed' }],
            prUrl: null,
        },
        diff: { files: 3, insertions: 10, deletions: 2 },
    },
};
const CREATED = { id: 'rep-1', status: 'queued', approximate: true };
const WAIT = {
    result: 'terminal',
    rootJobId: 'rep-1',
    headJobId: 'rep-1',
    headStatus: 'failed',
    waitReason: null,
    job: { id: 'rep-1', status: 'failed', createdAt: '2026-01-01T00:00:00.000Z', repo: null, command: 'x' },
};
const STREAM = {
    attempt: 1,
    executor: 'claude',
    session: 's',
    stream: 'replay-diff',
    state: 'complete',
    terminalCause: null,
    chunks: 1,
    bytes: 16,
};
const SEGMENT = {
    attempt: 1,
    executor: 'claude',
    session: 's',
    stream: 'replay-diff',
    offset: 0,
    length: 16,
    gapBefore: 0,
    state: 'ok',
    text: 'diff --git a/x b/x\n',
};

describe('bellows replay', () => {
    it('posts the replay request and prints the queued id', async () => {
        const argv = [
            'replay',
            'create',
            'task-1',
            '--model',
            'm1',
            '--skill',
            'a',
            '--skill',
            'b',
            '--prompt',
            'do x',
        ];
        const plain = await runCli(argv, () => json(CREATED, 201));
        expect(plain.code).toBe(0);
        expect(plain.sent[0]).toMatchObject({
            path: '/api/replays',
            method: 'POST',
            body: { source: 'task-1', model: 'm1', skills: ['a', 'b'], prompt: 'do x' },
        });
        expect(plain.out).toBe('queued rep-1  (approximate start)\n');
        const enveloped = await runCli([...argv, '--json'], () => json(CREATED, 201));
        const envelope = JSON.parse(enveloped.out);
        expect(envelope).toMatchObject({ ok: true, outcome: 'ok', exitCode: 0, error: null });
        expect(envelope.data).toEqual(CREATED);
    });

    it('takes the prompt from one source', async () => {
        const both = await runCli(['replay', 'create', 'task-1', '--prompt', 'a', '--prompt-file', 'n.txt'], () =>
            json(CREATED, 201)
        );
        expect(both.code).toBe(2);
        expect(both.err).toContain('give the prompt from one source, not --prompt and --prompt-file');
        expect(both.sent).toHaveLength(0);
        const file = await runCli(
            ['replay', 'create', 'task-1', '--prompt-file', 'notes.txt'],
            () => json(CREATED, 201),
            {
                readFile: async () => 'from file',
            }
        );
        expect(file.code).toBe(0);
        expect(file.sent[0]?.body).toMatchObject({ prompt: 'from file' });
    });

    it('waits on the replay like a job wait and exits with its outcome', async () => {
        const respond = (_sent: unknown, index: number) => (index === 0 ? json(CREATED, 201) : json(WAIT));
        const waited = await runCli(['replay', 'create', 'task-1', '--wait', '--timeout', '60'], respond, {
            now: () => 0,
        });
        expect(waited.code).toBe(4);
        expect(waited.sent[1]?.path).toBe('/api/jobs/rep-1?waitFor=terminal&timeout=60');
        const enveloped = await runCli(['replay', 'create', 'task-1', '--wait', '--timeout', '60', '--json'], respond, {
            now: () => 0,
        });
        const envelope = JSON.parse(enveloped.out);
        expect(envelope.data).toMatchObject({ id: 'rep-1', status: 'failed', runId: 'rep-1' });
    });

    it('names the queued replay when the wait then fails', async () => {
        const result = await runCli(['replay', 'create', 'task-1', '--wait'], (_sent, index) =>
            index === 0 ? json(CREATED, 201) : refusal(404, 'NOT_FOUND', 'job not found')
        );
        expect(result.code).toBe(1);
        expect(result.err).toContain('replay rep-1 was queued; job not found');
    });

    it('ends refused when the board refuses the replay', async () => {
        const result = await runCli(['replay', 'create', 'task-1'], () =>
            refusal(429, 'REPLAY_LIMIT', 'replay limit reached: 2 active replays')
        );
        expect(result.code).toBe(1);
        expect(result.err).toContain('replay limit reached: 2 active replays');
    });

    it('lists replays with the source and limit filters', async () => {
        const row = VIEW.replay;
        const result = await runCli(['replay', 'list', '--source', 'task-1', '--limit', '5'], () =>
            json({ replays: [row] })
        );
        expect(result.code).toBe(0);
        expect(result.sent[0]?.path).toBe('/api/replays?source=task-1&limit=5');
        expect(result.out).toBe('rep-1  failed  task-1  2026-01-01T00:00:00.000Z  -  m1  approximate\n');
        const enveloped = await runCli(['replay', 'list', '--json'], () => json({ replays: [row] }));
        expect(JSON.parse(enveloped.out).data).toEqual({ replays: [row] });
    });

    it('prints the source comparison', async () => {
        const result = await runCli(['replay', 'show', 'rep-1'], () => json(VIEW));
        expect(result.code).toBe(0);
        expect(result.sent[0]?.path).toBe('/api/replays/rep-1');
        for (const line of [
            'replay      rep-1  failed',
            'status      succeeded       failed',
            'wall time   600 s           300 s',
            'agent turns 12              5',
            'source PR   https://github.com/acme/web/pull/7',
        ]) {
            expect(result.out).toContain(line);
        }
        const enveloped = await runCli(['replay', 'show', 'rep-1', '--json'], () => json(VIEW));
        const envelope = JSON.parse(enveloped.out);
        expect(envelope.data).toMatchObject({
            id: 'rep-1',
            status: 'failed',
            replay: VIEW.replay,
            comparison: VIEW.comparison,
        });
    });

    it('prints the replay-diff stream and refuses when there is none', async () => {
        const page = { jobId: 'rep-1', streams: [STREAM], segments: [SEGMENT], nextCursor: null };
        const found = await runCli(['replay', 'diff', 'rep-1'], () => json(page));
        expect(found.code).toBe(0);
        expect(found.sent[0]?.path).toBe('/api/jobs/rep-1/artifacts/read?stream=replay-diff');
        expect(found.out).toBe('diff --git a/x b/x\n');
        const split = await runCli(['replay', 'diff', 'rep-1'], (_sent, index) =>
            json(
                index === 0
                    ? { ...page, segments: [{ ...SEGMENT, text: 'diff --git a/x b/x\n+one' }], nextCursor: 'c1' }
                    : { ...page, segments: [{ ...SEGMENT, offset: 22, text: ' two\n' }], nextCursor: null }
            )
        );
        expect(split.sent[1]?.path).toBe('/api/jobs/rep-1/artifacts/read?stream=replay-diff&cursor=c1');
        expect(split.out).toBe('diff --git a/x b/x\n+one two\n');
        const deleted = await runCli(['replay', 'diff', 'rep-1'], () =>
            json({ ...page, segments: [{ ...SEGMENT, state: 'deleted', text: null }] })
        );
        expect(deleted.code).toBe(0);
        expect(deleted.err).toContain('# deleted: 16 bytes at offset 0');
        const empty = await runCli(['replay', 'diff', 'rep-1'], () =>
            json({ jobId: 'rep-1', streams: [], segments: [], nextCursor: null })
        );
        expect(empty.code).toBe(1);
        expect(empty.err).toContain('no replay-diff stream on rep-1');
    });

    it('exits 2 on usage errors without a request', async () => {
        const cases: [string[], string][] = [
            [['replay', 'create'], 'replay create needs <task>'],
            [['replay', 'show'], 'replay show needs <id>'],
            [['replay', 'list', 'extra'], 'replay list needs no arguments'],
            [['replay', 'list', '--limit', '0'], '--limit must be an integer 1..100, got "0"'],
            [['replay', 'create', 'task-1', '--timeout', '5'], '--timeout needs --wait'],
            [
                ['replay', 'create', 'task-1', '--wait', '--timeout', 'soon'],
                '--timeout must be a positive integer number of seconds, got "soon"',
            ],
            [['replay', 'bogus'], 'usage: bellows'],
        ];
        for (const [argv, message] of cases) {
            const result = await runCli(argv, () => json(CREATED, 201));
            expect({ argv, code: result.code, sent: result.sent.length }).toEqual({ argv, code: 2, sent: 0 });
            expect(result.err).toContain(message);
        }
    });

    it('sends the executor scope with the executor and none when absent', async () => {
        const created = { id: 'rep-1', status: 'queued', approximate: false };
        const scoped = await runCli(
            ['replay', 'create', 'task-1', '--executor', 'team-runner', '--executor-scope', 'org'],
            () => json(created, 201)
        );
        expect(scoped.code).toBe(0);
        expect(scoped.sent[0]?.body).toEqual({ source: 'task-1', executor: 'team-runner', executorScope: 'org' });
        const plain = await runCli(['replay', 'create', 'task-1', '--executor', 'mine'], () => json(created, 201));
        expect(plain.code).toBe(0);
        expect(Object.keys(plain.sent[0]?.body ?? {})).toEqual(['source', 'executor']);
    });

    it('refuses an unknown executor scope before any request', async () => {
        const result = await runCli(['replay', 'create', 'task-1', '--executor', 'x', '--executor-scope', 'repo'], () =>
            json(CREATED, 201)
        );
        expect(result.code).toBe(2);
        expect(result.err).toContain('--executor-scope must be "user" or "org", got "repo"');
        expect(result.sent).toHaveLength(0);
    });
});
