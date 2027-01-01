import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../src/run.js';
import { USAGE } from '../src/usage.js';
import { recordingBoard, ENV, json, NO_SETTINGS, refusal, runCli, steppingClock } from './harness.js';

const job = (overrides: Record<string, unknown> = {}) => ({
    id: 'job-1',
    command: 'fix the login bug',
    status: 'running',
    attempts: 1,
    maxAttempts: 3,
    claimedBy: 'driver-1',
    createdBy: 'user-1',
    author: { id: 'user-1', login: 'octocat', name: null, avatarUrl: null },
    stoppedBy: null,
    doneBy: null,
    sessionId: 'session-1',
    exitCode: null,
    output: 'line one\nline two',
    summary: 'started looking at auth',
    failureKind: null,
    failureCause: null,
    gates: [{ name: 'lint', status: 'passed', exitCode: 0, output: null }],
    runtime: null,
    repo: 'owner/name',
    executor: 'my-claude',
    followUpTo: null,
    rootJobId: 'job-1',
    workflowNode: null,
    workflowName: null,
    mode: 'objective',
    doneAt: null,
    cancelRequestedAt: null,
    workspacePath: null,
    createdAt: '2026-09-29T13:00:00.000Z',
    startedAt: '2026-09-29T13:00:05.000Z',
    finishedAt: null,
    wallClockMs: null,
    taskWallClockMs: null,
    waitReason: null,
    waitingSince: null,
    waitTerminalReason: null,
    ...overrides,
});

function harness(env: NodeJS.ProcessEnv, respond: (index: number) => Response, now?: () => number) {
    const { out, err, sent: calls, io } = recordingBoard((_, index) => respond(index), { env, now });
    return { out, err, calls, io };
}

/**
 * A clock that reads the given milliseconds in order — the settle loop's deadline, spelled out
 * stamp by stamp rather than inferred from how often it looks. Running out throws rather than
 * repeating the last stamp: a loop that grew a clock read would otherwise slide silently into a
 * different schedule and still pass.
 */
function clockOf(...stamps: readonly number[]): () => number {
    let read = 0;
    return () => {
        const stamp = stamps[read++];
        if (stamp === undefined) throw new Error(`the clock was read ${read} times, ${stamps.length} stamps given`);
        return stamp;
    };
}

/** The board's answer to a settle long-poll: the explicit result, the thread identity, the run row. */
const waitBody = (
    result: 'terminal' | 'parked' | 'question' | 'timeout',
    jobOverrides: Record<string, unknown> = {},
    overrides: Record<string, unknown> = {}
) => ({
    result,
    rootJobId: 'job-1',
    headJobId: 'job-1',
    headStatus: result === 'terminal' ? 'succeeded' : 'running',
    waitReason: null,
    job: job({ status: result === 'terminal' ? 'succeeded' : 'running', ...jobOverrides }),
    ...overrides,
});

describe('bellows job create', () => {
    it('posts the joined command, prints the queued id, and exits 0', async () => {
        const { out, calls, io } = harness(ENV, () => json({ id: 'job-1', status: 'queued' }, 201));

        const code = await run(['job', 'create', '--repo', 'owner/name', '--', 'npm', 'test', '--watch'], io);

        expect(code).toBe(0);
        expect(out.join('')).toContain('queued');
        expect(out.join('')).toContain('job-1');
        expect(calls[0]!.url).toBe('http://board/api/jobs');
        expect(calls[0]!.body).toEqual({ command: 'npm test --watch', repo: 'owner/name' });
    });

    it('rides the executor scope the flag names into the body (issue 391)', async () => {
        const { calls, io } = harness(ENV, () => json({ id: 'job-1', status: 'queued' }, 201));

        const code = await run(
            ['job', 'create', '--executor', 'team-runner', '--executor-scope', 'org', '--', 'npm test'],
            io
        );

        expect(code).toBe(0);
        expect(calls[0]!.body).toEqual({
            command: 'npm test',
            executor: 'team-runner',
            executorScope: 'org',
        });
    });

    it('sends each repeated --skill as the skills list (issue #545), and no key when none is given', async () => {
        const { calls, io } = harness(ENV, () => json({ id: 'job-1', status: 'queued' }, 201));

        expect(await run(['job', 'create', '--skill', 'github', '--skill', 'jira', '--', 'npm test'], io)).toBe(0);
        expect(await run(['job', 'create', '--', 'npm test'], io)).toBe(0);

        expect(calls[0]!.body).toEqual({ command: 'npm test', skills: ['github', 'jira'] });
        expect(calls[1]!.body).toEqual({ command: 'npm test' });
    });

    it('job create --base-branch sends baseBranch', async () => {
        const { calls, io } = harness(ENV, () => json({ id: 'job-1', status: 'queued' }, 201));

        const code = await run(['job', 'create', '--base-branch', 'release/1.2', '--', 'npm test'], io);

        expect(code).toBe(0);
        expect(calls[0]!.body).toEqual({ command: 'npm test', baseBranch: 'release/1.2' });
    });

    it('job create --title sends title verbatim, and the board normalizes it', async () => {
        const { calls, io } = harness(ENV, () => json({ id: 'job-1', status: 'queued' }, 201));

        const code = await run(['job', 'create', '--title', '  Fix   the login  ', '--', 'npm test'], io);

        expect(code).toBe(0);
        expect(calls[0]!.body).toEqual({ command: 'npm test', title: '  Fix   the login  ' });
    });

    it('job create --model sends model, and omitted sends none', async () => {
        const { calls, io } = harness(ENV, () => json({ id: 'job-1', status: 'queued' }, 201));

        expect(await run(['job', 'create', '--model', 'claude-opus-4-1', '--', 'npm test'], io)).toBe(0);
        expect(await run(['job', 'create', '--', 'npm test'], io)).toBe(0);

        expect(calls[0]!.body).toEqual({ command: 'npm test', model: 'claude-opus-4-1' });
        expect(calls[1]!.body).toEqual({ command: 'npm test' });
    });

    it('usage names --model on create and on follow-up', () => {
        expect(USAGE).toMatch(/bellows job create [^\n]*\n[^\n]*\[--model <name>\]/);
        expect(USAGE).toMatch(/bellows job follow-up <id> [^\n]*\[--model <name>\]/);
    });

    it('omitted --title sends no title', async () => {
        const { calls, io } = harness(ENV, () => json({ id: 'job-1', status: 'queued' }, 201));

        expect(await run(['job', 'create', '--', 'npm test'], io)).toBe(0);

        expect(calls[0]!.body).not.toHaveProperty('title');
    });

    it('omitted --base-branch sends no baseBranch', async () => {
        const { calls, io } = harness(ENV, () => json({ id: 'job-1', status: 'queued' }, 201));

        expect(await run(['job', 'create', '--', 'npm test'], io)).toBe(0);

        expect(calls[0]!.body).toEqual({ command: 'npm test' });
    });

    it('sends no scope when the flag is absent — the board defaults to personal', async () => {
        const { calls, io } = harness(ENV, () => json({ id: 'job-1', status: 'queued' }, 201));

        const code = await run(['job', 'create', '--executor', 'main', '--', 'npm test'], io);

        expect(code).toBe(0);
        expect(calls[0]!.body).toEqual({ command: 'npm test', executor: 'main' });
    });
});

describe('bellows job list', () => {
    it('prints one line per job', async () => {
        const { out, io } = harness(ENV, () =>
            json({ jobs: [job(), job({ id: 'job-2', status: 'queued', command: 'second task' })] })
        );

        const code = await run(['job', 'list'], io);

        expect(code).toBe(0);
        const printed = out.join('');
        expect(printed).toContain('job-1');
        expect(printed).toContain('running');
        expect(printed).toContain('fix the login bug');
        expect(printed).toContain('job-2');
    });

    it('prints the envelope around the jobs with --json', async () => {
        const jobs = [job()];
        const { out, err, io } = harness(ENV, () => json({ jobs }));

        const code = await run(['job', 'list', '--json'], io);

        expect(code).toBe(0);
        expect(err).toEqual([]);
        expect(JSON.parse(out.join(''))).toEqual({
            ok: true,
            command: 'job list',
            outcome: 'ok',
            exitCode: 0,
            data: { jobs },
            error: null,
        });
    });
});

describe('bellows job investigate', () => {
    it('prints the job header, gates, output tail, and every thread member', async () => {
        const detail = job();
        const thread = {
            jobs: [detail, job({ id: 'job-0', status: 'succeeded', command: 'earlier turn', sessionId: 'session-0' })],
        };
        const { out, calls, io } = harness(ENV, (index) => (index === 0 ? json(detail) : json(thread)));

        const code = await run(['job', 'investigate', 'job-1'], io);

        expect(code).toBe(0);
        const printed = out.join('');
        expect(printed).toContain('running');
        expect(printed).toContain('session-1');
        expect(printed).toContain('lint passed');
        expect(printed).toContain('line one');
        expect(printed).toContain('earlier turn');
        expect(printed).toContain('session-0');
        expect(calls[0]!.url).toBe('http://board/api/jobs/job-1');
        expect(calls[1]!.url).toBe('http://board/api/jobs/job-1/thread');
    });

    it('carries each run’s model usage in --json, an unreported figure null', async () => {
        const modelUsage = [
            { model: 'model-a', input: 3, output: 0, cacheRead: null, cacheCreation: null, costUsd: null },
        ];
        const detail = { ...job({ status: 'succeeded' }), runtime: { modelUsage } };
        const { out, io } = harness(ENV, (index) => (index === 0 ? json(detail) : json({ jobs: [detail] })));

        const code = await run(['job', 'investigate', 'job-1', '--json'], io);

        expect(code).toBe(0);
        const printed = JSON.parse(out.join(''));
        expect(printed.data.job.runtime.modelUsage).toEqual(modelUsage);
        expect(printed.data.thread[0].runtime.modelUsage).toEqual(modelUsage);
    });

    it('prints "not run" for a pending gate of a finished job, and "pending" while it runs', async () => {
        const gates = [
            { name: 'test', status: 'failed', exitCode: 1, output: null },
            { name: 'lint', status: 'pending', exitCode: null, output: null },
        ];
        const printed = async (detail: ReturnType<typeof job>) => {
            const { out, io } = harness(ENV, (index) => (index === 0 ? json(detail) : json({ jobs: [detail] })));
            await run(['job', 'investigate', 'job-1'], io);
            return out.join('');
        };

        expect(await printed(job({ status: 'failed', gates }))).toContain('lint not run');
        const live = await printed(job({ status: 'running', gates }));
        expect(live).toContain('lint pending');
        expect(live).not.toContain('not run');
    });

    it('separates the executor scope label from its value in the detail block', async () => {
        const detail = job({ executorScope: 'org' });
        const thread = { jobs: [detail] };
        const { out, io } = harness(ENV, (index) => (index === 0 ? json(detail) : json(thread)));

        const code = await run(['job', 'investigate', 'job-1'], io);

        expect(code).toBe(0);
        expect(out.join('')).toMatch(/scope:\s+org/);
    });

    it('job investigate renders base: <branch> and base: default', async () => {
        for (const [baseBranch, expected] of [
            ['release/1.2', /base:\s+release\/1\.2/],
            [null, /base:\s+default/],
        ] as const) {
            const detail = job({ baseBranch });
            const { out, io } = harness(ENV, (index) => (index === 0 ? json(detail) : json({ jobs: [detail] })));

            expect(await run(['job', 'investigate', 'job-1'], io)).toBe(0);
            expect(out.join('')).toMatch(expected);
        }
    });

    it('prints a failure cause beside its kind', async () => {
        const detail = job({ status: 'failed', failureKind: 'gate', failureCause: 'verification' });
        const kindOnly = job({ status: 'failed', failureKind: 'timeout' });
        const caused = harness(ENV, (index) => (index === 0 ? json(detail) : json({ jobs: [detail] })));
        const plain = harness(ENV, (index) => (index === 0 ? json(kindOnly) : json({ jobs: [kindOnly] })));

        await run(['job', 'investigate', 'job-1'], caused.io);
        await run(['job', 'investigate', 'job-1'], plain.io);

        expect(caused.out.join('')).toMatch(/failure:\s+gate \(cause verification\)/);
        expect(plain.out.join('')).toMatch(/failure:\s+timeout\n/);
    });

    it('prints the task mode in the detail block', async () => {
        const detail = job({ mode: 'objective' });
        const thread = { jobs: [detail] };
        const { out, io } = harness(ENV, (index) => (index === 0 ? json(detail) : json(thread)));

        const code = await run(['job', 'investigate', 'job-1'], io);

        expect(code).toBe(0);
        expect(out.join('')).toMatch(/mode:\s+objective/);
    });

    it('prints { job, thread } with --json', async () => {
        const detail = job();
        const threadJobs = [detail];
        const { out, io } = harness(ENV, (index) => (index === 0 ? json(detail) : json({ jobs: threadJobs })));

        const code = await run(['job', 'investigate', 'job-1', '--json'], io);

        expect(code).toBe(0);
        expect(JSON.parse(out.join('')).data).toEqual({ job: detail, thread: threadJobs });
    });
});

describe('bellows job wait', () => {
    it("re-issues on the board's timeout result until a terminal one, then prints the row and exits 0", async () => {
        // Only the board's `timeout` result is re-issued; there is no sleep between the polls.
        const { out, calls, io } = harness(
            ENV,
            (index) => json(index === 0 ? waitBody('timeout') : waitBody('terminal')),
            // The deadline, then one read per loop turn.
            clockOf(0, 0, 60_000)
        );

        const code = await run(['job', 'wait', 'job-1', '--timeout', '120'], io);

        expect(code).toBe(0);
        expect(out.join('')).toContain('succeeded');
        expect(calls).toHaveLength(2);
        expect(calls[0]!.url).toBe('http://board/api/jobs/job-1?waitFor=terminal&timeout=60');
        expect(calls[1]!.url).toBe('http://board/api/jobs/job-1?waitFor=terminal&timeout=60');
    });

    it('holds only for what is left of the budget, then exits 3 naming the last status', async () => {
        // 70s gone of a 120s wait leaves 50, so the poll asks for 50 rather than the cap; the
        // board answers a timeout and the budget is then spent.
        const { err, calls, io } = harness(ENV, () => json(waitBody('timeout')), clockOf(0, 70_000, 120_000));

        const code = await run(['job', 'wait', 'job-1', '--timeout', '120'], io);

        expect(code).toBe(3);
        expect(err.join('')).toContain('running');
        expect(calls).toHaveLength(1);
        expect(calls[0]!.url).toBe('http://board/api/jobs/job-1?waitFor=terminal&timeout=50');
    });

    it('does not treat a quick timeout result as parked', async () => {
        // The old rule read a hold that ended early as parked. The board's result is the only
        // signal now: a `timeout` that came back instantly is simply re-issued.
        const { calls, io } = harness(
            ENV,
            (index) => json(index === 0 ? waitBody('timeout') : waitBody('terminal')),
            clockOf(0, 0, 1)
        );

        const code = await run(['job', 'wait', 'job-1', '--timeout', '120'], io);

        expect(code).toBe(0);
        expect(calls).toHaveLength(2);
    });

    it('prints the wait envelope with the task, run and head identities with --json', async () => {
        const settled = job({ status: 'failed' });
        const { out, err, io } = harness(
            ENV,
            () => json(waitBody('terminal', { status: 'failed' }, { headStatus: 'failed', headJobId: 'job-9' })),
            clockOf(0, 0)
        );

        const code = await run(['job', 'wait', 'job-1', '--json'], io);

        expect(code).toBe(4);
        expect(err).toEqual([]);
        expect(JSON.parse(out.join(''))).toEqual({
            ok: false,
            command: 'job wait',
            outcome: 'failed',
            exitCode: 4,
            data: {
                result: 'terminal',
                taskId: 'job-1',
                runId: 'job-1',
                headRunId: 'job-9',
                headStatus: 'failed',
                waitReason: null,
                questionId: null,
                budgetSeconds: 300,
                job: settled,
            },
            error: null,
        });
    });

    // Every way a wait can end, against the one exit code and outcome each owns.
    it.each([
        { label: 'succeeded', body: waitBody('terminal'), exitCode: 0, outcome: 'succeeded', stream: 'stdout' },
        {
            label: 'failed',
            body: waitBody('terminal', {}, { headStatus: 'failed' }),
            exitCode: 4,
            outcome: 'failed',
            stream: 'stdout',
        },
        {
            label: 'dead',
            body: waitBody('terminal', {}, { headStatus: 'dead' }),
            exitCode: 4,
            outcome: 'failed',
            stream: 'stdout',
        },
        {
            label: 'stopped',
            body: waitBody('terminal', {}, { headStatus: 'stopped' }),
            exitCode: 5,
            outcome: 'cancelled',
            stream: 'stdout',
        },
        {
            label: 'parked',
            body: waitBody('parked', {}, { waitReason: 'pr_review' }),
            exitCode: 6,
            outcome: 'needs_attention',
            stream: 'stderr',
        },
        {
            label: 'an unanswered agent question',
            body: waitBody('question', {}, { questionId: 'toolu_1' }),
            exitCode: 6,
            outcome: 'needs_attention',
            stream: 'stderr',
            stderr: 'job questions job-1',
            requests: 1,
        },
        {
            label: 'a non-head run on a failed head',
            body: waitBody('terminal', {}, { headStatus: 'failed', headJobId: 'job-9' }),
            exitCode: 4,
            outcome: 'failed',
            stream: 'stdout',
        },
        {
            // No clock reads past the poll's own: the result says parked, so nothing about timing
            // is consulted — a parked thread ends the wait at once, however fast it came back.
            label: 'parked on a queued head within a longer budget',
            body: waitBody('parked', {}, { headStatus: 'queued', waitReason: 'pr_review' }),
            args: ['--timeout', '120'],
            exitCode: 6,
            outcome: 'needs_attention',
            stream: 'stderr',
            stderr: 'pr_review',
            requests: 1,
        },
        {
            label: 'a spent budget',
            body: waitBody('timeout'),
            args: ['--timeout', '1'],
            clock: [0, 0, 1_000],
            exitCode: 3,
            outcome: 'timeout',
            stream: 'stderr',
        },
    ])('ends $label with exit $exitCode and outcome $outcome', async (row) => {
        const { body, args = [], clock = [0, 0], exitCode, outcome, stream, stderr, requests } = row;
        const human = harness(ENV, () => json(body), clockOf(...clock));
        expect(await run(['job', 'wait', 'job-1', ...args], human.io)).toBe(exitCode);
        expect((stream === 'stdout' ? human.out : human.err).join('')).not.toBe('');
        if (stderr !== undefined) expect(human.err.join('')).toContain(stderr);
        if (requests !== undefined) expect(human.calls).toHaveLength(requests);

        const machine = harness(ENV, () => json(body), clockOf(...clock));
        expect(await run(['job', 'wait', 'job-1', ...args, '--json'], machine.io)).toBe(exitCode);
        expect(JSON.parse(machine.out.join('')).outcome).toBe(outcome);
        expect(machine.err).toEqual([]);
    });

    it('refuses an answer with no wait result as a malformed response, not a guess', async () => {
        // A board that answers the bare row (the old shape) is refused, never inferred from.
        const { err, io } = harness(ENV, () => json(job({ status: 'succeeded' })), clockOf(0, 0));

        const code = await run(['job', 'wait', 'job-1'], io);

        expect(code).toBe(1);
        expect(err.join('')).toContain('MALFORMED_RESPONSE');
    });
});

describe('bellows job follow-up', () => {
    it('posts the joined command to the follow-up route and prints the new queued id', async () => {
        const { out, calls, io } = harness(ENV, () => json({ id: 'job-2', status: 'queued' }, 201));

        const code = await run(['job', 'follow-up', 'job-1', '--', 'now', 'add', 'a', 'test'], io);

        expect(code).toBe(0);
        expect(out.join('')).toContain('job-2');
        expect(calls[0]!.url).toBe('http://board/api/jobs/job-1/follow-up');
        expect(calls[0]!.body).toEqual({ command: 'now add a test' });
    });

    it('--model sends the model beside the command, never an agent', async () => {
        const { calls, io } = harness(ENV, () => json({ id: 'job-2', status: 'queued' }, 201));

        expect(await run(['job', 'follow-up', 'job-1', '--model', 'm-next', '--', 'again'], io)).toBe(0);

        expect(calls[0]!.body).toEqual({ command: 'again', model: 'm-next' });
    });
});

describe('bellows job stop', () => {
    it('reports the settled stop', async () => {
        const { out, calls, io } = harness(ENV, () => json({ id: 'job-1', status: 'stopped' }));

        const code = await run(['job', 'stop', 'job-1'], io);

        expect(code).toBe(0);
        expect(out.join('')).toContain('stopped');
        expect(calls[0]!.url).toBe('http://board/api/jobs/job-1/stop');
        expect(calls[0]!.method).toBe('POST');
    });

    it('says the stop was only requested when the worker still holds the run', async () => {
        // 202: the request rides to the worker and the settle lands moments later, so "stopped"
        // would be a lie here.
        const { out, io } = harness(ENV, () =>
            json({ id: 'job-1', status: 'running', cancelRequestedAt: '2026-09-29T13:01:00.000Z' }, 202)
        );

        const code = await run(['job', 'stop', 'job-1'], io);

        expect(code).toBe(0);
        expect(out.join('')).toContain('stop requested');
        expect(out.join('')).toContain('2026-09-29T13:01:00.000Z');
    });
});

describe('bellows job done', () => {
    it('marks the task done and prints the stamp', async () => {
        const { out, calls, io } = harness(ENV, () =>
            json({ id: 'job-1', status: 'succeeded', doneAt: '2026-09-29T13:02:00.000Z' })
        );

        const code = await run(['job', 'done', 'job-1'], io);

        expect(code).toBe(0);
        expect(out.join('')).toContain('done');
        expect(out.join('')).toContain('2026-09-29T13:02:00.000Z');
        expect(calls[0]!.url).toBe('http://board/api/jobs/job-1/done');
        expect(calls[0]!.method).toBe('POST');
        expect(calls[0]!.body).toBeUndefined();
    });
});

describe('bellows job archive and unarchive', () => {
    /** A board that counts what an archive takes along and archives. */
    const archiveBoard = (preview: () => Response = () => json({ below: 7, running: 2 })) => {
        const { out, err, sent, io } = recordingBoard((call) =>
            call.path.endsWith('/archive-preview') ? preview() : json({ id: 'job-1', archived: true })
        );
        return { out, err, calls: sent, io };
    };

    it('archives the thread, with nothing to confirm: unarchive brings it back', async () => {
        const { out, calls, io } = archiveBoard();

        const code = await run(['job', 'archive', 'job-1'], io);

        expect(code).toBe(0);
        expect(out.join('')).toBe(
            '7 tasks it started are archived too, 2 of them are running and will be stopped.\narchived job-1\n'
        );
        expect(calls[1]!.url).toBe('http://board/api/jobs/job-1/archive');
        expect(calls[1]!.method).toBe('POST');
    });

    it('the count is printed before the request', async () => {
        const order: string[] = [];
        const { io } = recordingBoard((call) => {
            order.push(call.path.endsWith('/archive-preview') ? 'preview' : 'archive');
            return call.path.endsWith('/archive-preview')
                ? json({ below: 0, running: 0 })
                : json({ id: 'job-1', archived: true });
        });
        const stdout = io.stdout;
        io.stdout = (text) => {
            order.push(`says: ${text.trim()}`);
            stdout(text);
        };

        await run(['job', 'archive', 'job-1'], io);

        expect(order).toEqual([
            'preview',
            'says: No task it started is archived with it.',
            'archive',
            'says: archived job-1',
        ]);
    });

    it('says the count on stderr with --json, which keeps stdout to the envelope', async () => {
        const { out, err, io } = archiveBoard(() => json({ below: 1, running: 1 }));

        const code = await run(['job', 'archive', 'job-1', '--json'], io);

        expect(code).toBe(0);
        expect(err.join('')).toBe('1 task it started is archived too, 1 of them is running and will be stopped.\n');
        expect(JSON.parse(out.join('')).data).toEqual({ id: 'job-1', archived: true });
    });

    it('an unread count is said and the archive goes on', async () => {
        const { out, calls, io } = archiveBoard(() => json({ error: 'down', code: 'UNAVAILABLE' }, 503));

        const code = await run(['job', 'archive', 'job-1'], io);

        expect(code).toBe(0);
        expect(out.join('')).toBe(
            'The tasks it started are archived too, and their number is not known.\narchived job-1\n'
        );
        expect(calls.at(-1)!.url).toBe('http://board/api/jobs/job-1/archive');
    });

    it('unarchives the thread', async () => {
        const { out, calls, io } = harness(ENV, () => json({ id: 'job-1', archived: false }));

        const code = await run(['job', 'unarchive', 'job-1'], io);

        expect(code).toBe(0);
        expect(out.join('')).toBe('unarchived job-1\n');
        expect(calls[0]!.url).toBe('http://board/api/jobs/job-1/unarchive');
    });

    it('is gone: there is no job remove', async () => {
        const { io } = harness(ENV, () => json({}));
        expect(await run(['job', 'remove', 'job-1', '--yes'], io)).toBe(2);
    });
});

describe('--json on every outcome', () => {
    const refusal = () => json({ error: 'No such job', code: 'NOT_FOUND' }, 404);
    const unreachable = () => {
        throw new Error('fetch failed');
    };

    // Each row: a command line, what the board does, then the one outcome and exit code it must
    // end in. The same line runs with --json and must leave stderr empty and stdout one document;
    // without it, the failure lands on stderr naming `stderr` where the row gives one.
    const nonJson = () => new Response('<html>', { status: 200 });
    const FAILURES = [
        {
            label: 'a board refusal on a read',
            argv: ['job', 'investigate', 'nope'],
            respond: refusal,
            outcome: 'refused',
            exitCode: 1,
            stderr: 'No such job',
        },
        {
            label: 'a board refusal on an action',
            argv: ['job', 'stop', 'nope'],
            respond: refusal,
            outcome: 'refused',
            exitCode: 1,
        },
        {
            label: 'a board refusal on a wait',
            argv: ['job', 'wait', 'nope'],
            respond: refusal,
            outcome: 'refused',
            exitCode: 1,
        },
        {
            label: 'a network failure',
            argv: ['job', 'list'],
            respond: unreachable,
            outcome: 'unreachable',
            exitCode: 7,
            stderr: 'cannot reach http://board',
        },
        { label: 'a non-JSON 2xx body', argv: ['job', 'list'], respond: nonJson, outcome: 'refused', exitCode: 1 },
        {
            label: 'a missing config',
            argv: ['job', 'list'],
            respond: refusal,
            outcome: 'usage',
            exitCode: 2,
            env: {},
            stderr: 'FACTORY_URL',
        },
        {
            label: 'a bad flag value',
            argv: ['job', 'list', '--limit', 'many'],
            respond: refusal,
            outcome: 'usage',
            exitCode: 2,
            stderr: '--limit',
        },
        { label: 'an unknown flag', argv: ['job', 'list', '--frob'], respond: refusal, outcome: 'usage', exitCode: 2 },
        {
            label: 'a create with no command',
            argv: ['job', 'create'],
            respond: refusal,
            outcome: 'usage',
            exitCode: 2,
            stderr: 'usage:',
        },
        {
            label: 'a bad wait timeout',
            argv: ['job', 'wait', 'job-1', '--timeout', 'soon'],
            respond: refusal,
            outcome: 'usage',
            exitCode: 2,
            stderr: '--timeout',
        },
        {
            label: 'an unknown subcommand',
            argv: ['job', 'frobnicate'],
            respond: refusal,
            outcome: 'usage',
            exitCode: 2,
            stderr: 'usage:',
        },
        { label: 'an unknown topic', argv: ['nope'], respond: refusal, outcome: 'usage', exitCode: 2 },
        { label: 'no arguments at all', argv: [], respond: refusal, outcome: 'usage', exitCode: 2 },
    ];

    it.each(FAILURES)(
        '$label ends as one parseable document, and on stderr without --json',
        async ({ argv, respond, outcome, exitCode, env, stderr }) => {
            const human = harness(env ?? ENV, respond);
            expect(await run(argv, human.io)).toBe(exitCode);
            expect(human.err.join('')).toContain(stderr ?? '');
            expect(human.err.join('')).not.toBe('');
            if (outcome === 'usage') expect(human.calls).toHaveLength(0);

            const { out, err, calls, io } = harness(env ?? ENV, respond);

            const code = await run([...argv, '--json'], io);

            expect(code).toBe(exitCode);
            expect(err).toEqual([]);
            expect(out).toHaveLength(1);
            const envelope = JSON.parse(out[0]!);
            expect(envelope).toMatchObject({ ok: false, outcome, exitCode });
            expect(envelope.error.message).not.toBe('');
            if (outcome === 'usage') expect(calls).toHaveLength(0);
        }
    );

    it("carries the board's code and status on a refusal", async () => {
        const { out, io } = harness(ENV, refusal);

        await run(['job', 'investigate', 'nope', '--json'], io);

        expect(JSON.parse(out.join('')).error).toEqual({ message: 'No such job', code: 'NOT_FOUND', status: 404 });
    });

    it("honors --json even when it comes before the id and after a create command's `--`", async () => {
        const { out, io } = harness(ENV, () => json({ id: 'job-1', status: 'queued' }, 201));

        // After `--` the flag belongs to the task's own command, not to the CLI.
        const code = await run(['job', 'create', '--', 'npm', 'test', '--json'], io);

        expect(code).toBe(0);
        expect(out.join('')).toBe('queued job-1\n');
    });

    it.each([
        ['create', ['job', 'create', '--json', '--', 'npm test'], { id: 'job-1', status: 'queued' }],
        ['follow-up', ['job', 'follow-up', 'job-1', 'again', '--json'], { id: 'job-2', status: 'queued' }],
        ['retry', ['job', 'retry', 'job-1', '--json'], { id: 'job-3', status: 'queued' }],
        ['stop', ['job', 'stop', 'job-1', '--json'], { id: 'job-1', status: 'stopped' }],
        ['done', ['job', 'done', 'job-1', '--json'], { id: 'job-1', status: 'succeeded', doneAt: null }],
        ['unarchive', ['job', 'unarchive', 'job-1', '--json'], { id: 'job-1', archived: false }],
    ])('prints the %s payload inside the envelope', async (name, argv, payload) => {
        const { out, err, io } = harness(ENV, () => json(payload));

        const code = await run(argv, io);

        expect(code).toBe(0);
        expect(err).toEqual([]);
        expect(JSON.parse(out.join(''))).toEqual({
            ok: true,
            command: `job ${name}`,
            outcome: 'ok',
            exitCode: 0,
            data: payload,
            error: null,
        });
    });

    it('ends a wait interrupted during backoff without ever calling stop', async () => {
        const controller = new AbortController();
        const { out, calls, io } = harness(ENV, () => new Response('down', { status: 503 }));

        const code = await run(['job', 'wait', 'job-1', '--json'], {
            ...io,
            signal: controller.signal,
            sleep: async () => controller.abort(),
        });

        expect(code).toBe(130);
        expect(JSON.parse(out.join(''))).toMatchObject({ outcome: 'interrupted' });
        expect(calls.map((call) => call.method)).toEqual(['GET']);
    });

    it('ends a wait unreachable after its budget when every poll ends on a proxy 503', async () => {
        const { out, calls, io } = harness(
            { ...ENV, FACTORY_READ_RETRIES: '0' },
            () => new Response('down', { status: 503 }),
            steppingClock(1000)
        );

        const code = await run(['job', 'wait', 'job-1', '--timeout', '60', '--json'], io);

        expect(code).toBe(7);
        expect(JSON.parse(out.join(''))).toMatchObject({ outcome: 'unreachable', error: { status: 503 } });
        expect(calls.length).toBeGreaterThan(1);
    });

    it('keeps waiting through a proxy 502 that outlasts the read retries and ends on the terminal row', async () => {
        const { out, calls, io } = harness(
            { ...ENV, FACTORY_READ_RETRIES: '0' },
            (index) =>
                index === 0 ? new Response('<html>bad gateway</html>', { status: 502 }) : json(waitBody('terminal')),
            steppingClock(1000)
        );

        const code = await run(['job', 'wait', 'job-1', '--timeout', '60', '--json'], io);

        expect(code).toBe(0);
        expect(JSON.parse(out.join(''))).toMatchObject({ ok: true });
        expect(calls).toHaveLength(2);
    });

    it('ends a wait interrupted during its own pause after a no-verdict poll, with no further poll', async () => {
        const controller = new AbortController();
        const { out, calls, io } = harness(
            { ...ENV, FACTORY_READ_RETRIES: '0' },
            () => new Response('down', { status: 503 }),
            steppingClock(1000)
        );

        const code = await run(['job', 'wait', 'job-1', '--timeout', '60', '--json'], {
            ...io,
            signal: controller.signal,
            sleep: async () => controller.abort(),
        });

        expect(code).toBe(130);
        expect(JSON.parse(out.join(''))).toMatchObject({ outcome: 'interrupted' });
        expect(calls.map((call) => call.method)).toEqual(['GET']);
    });

    it('ends a wait on the terminal row when a 502 inside the read retries is followed by it', async () => {
        const { out, io } = harness(ENV, (index) =>
            index === 0 ? new Response('<html>bad gateway</html>', { status: 502 }) : json(waitBody('terminal'))
        );

        const code = await run(['job', 'wait', 'job-1', '--json'], io);

        expect(code).toBe(0);
        expect(JSON.parse(out.join(''))).toMatchObject({ ok: true });
    });

    it('ends interrupted, not unreachable or cancelled, when the local signal aborts the request', async () => {
        const controller = new AbortController();
        const fetch = (async () => {
            controller.abort();
            throw new DOMException('This operation was aborted', 'AbortError');
        }) as unknown as typeof globalThis.fetch;
        const out: string[] = [];
        const err: string[] = [];
        const io = {
            env: ENV,
            settings: NO_SETTINGS,
            fetch,
            signal: controller.signal,
            stdout: (text: string) => out.push(text),
            stderr: (text: string) => err.push(text),
        };

        const code = await run(['job', 'wait', 'job-1', '--json'], io);

        expect(code).toBe(130);
        expect(err).toEqual([]);
        expect(JSON.parse(out.join(''))).toMatchObject({ ok: false, outcome: 'interrupted', exitCode: 130 });
    });
});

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
            environment: { imageId: 'sha256:src-image', gateConfig: { sha256: 'ab'.repeat(32), text: 't' } },
            resultBundle: null,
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
            environment: { imageId: null, gateConfig: null },
            resultBundle: null,
        },
        diff: { files: 3, insertions: 10, deletions: 2 },
    },
    verdicts: [],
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

    it('prints the run environment of both sides', async () => {
        const result = await runCli(['replay', 'show', 'rep-1'], () => json(VIEW));
        for (const line of [
            'image       source  sha256:src-image',
            '            replay  -',
            'gate config source  abababababab',
        ]) {
            expect(result.out).toContain(line);
        }
        expect(result.out.match(/^ {12}replay {2}-$/gm)).toHaveLength(2);
        const enveloped = await runCli(['replay', 'show', 'rep-1', '--json'], () => json(VIEW));
        expect(JSON.parse(enveloped.out).data.comparison).toEqual(VIEW.comparison);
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

    it('replay bundle writes the bundle bytes to the file', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'replay-bundle-'));
        try {
            const file = join(dir, 'out.bundle');
            const bytes = () =>
                new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'application/octet-stream' } });
            const toReplay = await runCli(['replay', 'bundle', 'rep-1', '-o', file], bytes);
            expect(toReplay.code).toBe(0);
            expect([...(await readFile(file))]).toEqual([1, 2]);
            expect(toReplay.sent[0]?.path).toBe('/api/replays/rep-1/bundle?side=replay');
            const source = await runCli(['replay', 'bundle', 'rep-1', '--source', '-o', file], bytes);
            expect(source.code).toBe(0);
            expect(source.sent[0]?.path).toBe('/api/replays/rep-1/bundle?side=source');
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('replay bundle writes no file on a refusal', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'replay-bundle-'));
        try {
            const file = join(dir, 'out.bundle');
            const result = await runCli(['replay', 'bundle', 'rep-1', '-o', file], () =>
                refusal(409, 'RESULT_BUNDLE_UNAVAILABLE', 'The result bundle is truncated (result_bundle_cap)')
            );
            expect(result.code).not.toBe(0);
            expect(result.err).toContain('RESULT_BUNDLE_UNAVAILABLE');
            expect(existsSync(file)).toBe(false);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('replay show prints each side result bundle', async () => {
        const view = {
            ...VIEW,
            comparison: {
                ...VIEW.comparison,
                replay: {
                    ...VIEW.comparison.replay,
                    resultBundle: { jobId: 'rep-1', claimSeq: 1, state: 'complete', cause: null, bytes: 2048 },
                },
            },
        };
        const result = await runCli(['replay', 'show', 'rep-1'], () => json(view));
        expect(result.code).toBe(0);
        expect(result.out).toContain('result      none            complete, 2048 bytes');
    });

    it('prints the verdicts', async () => {
        const stamp = '2026-01-02T00:00:00.000Z';
        const withVerdicts = {
            ...VIEW,
            verdicts: [
                {
                    verifier: 'lint',
                    status: 'equivalent',
                    summary: 'clean',
                    detailsUrl: 'https://ci.example.test/lint/1',
                    reportedBy: 'u1',
                    createdAt: stamp,
                    updatedAt: stamp,
                },
                {
                    verifier: 'tests',
                    status: 'diverged',
                    summary: '3 failed',
                    detailsUrl: null,
                    reportedBy: null,
                    createdAt: stamp,
                    updatedAt: stamp,
                },
            ],
        };
        const text = await runCli(['replay', 'show', 'rep-1'], () => json(withVerdicts));
        expect(text.out).toContain('verdicts    lint  equivalent  clean  https://ci.example.test/lint/1');
        expect(text.out).toContain('            tests  diverged  3 failed');
        const enveloped = await runCli(['replay', 'show', 'rep-1', '--json'], () => json(withVerdicts));
        expect(JSON.parse(enveloped.out).data.verdicts).toEqual(withVerdicts.verdicts);
        const empty = await runCli(['replay', 'show', 'rep-1'], () => json(VIEW));
        expect(empty.out).toContain('verdicts    -');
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

describe('bellows replay review fixes', () => {
    it('prints only the latest claim of the replay-diff stream', async () => {
        const stream = (attempt: number) => ({ ...STREAM, attempt });
        const segment = (attempt: number, text: string) => ({ ...SEGMENT, attempt, text });
        const result = await runCli(['replay', 'diff', 'rep-1'], (sent) =>
            json(
                sent.path.includes('attempt=2')
                    ? { jobId: 'rep-1', streams: [stream(2)], segments: [segment(2, 'second\n')], nextCursor: null }
                    : {
                          jobId: 'rep-1',
                          streams: [stream(1), stream(2)],
                          segments: [segment(1, 'first\n'), segment(2, 'second\n')],
                          nextCursor: null,
                      }
            )
        );
        expect(result.code).toBe(0);
        expect(result.out).toBe('second\n');
        expect(result.sent.at(-1)?.path).toContain('attempt=2');
    });

    it('names the queued replay when the wait is interrupted', async () => {
        const controller = new AbortController();
        const argv = ['replay', 'create', 'task-1', '--wait'];
        const respond = (_sent: unknown, index: number) =>
            index === 0 ? json(CREATED, 201) : new Response('down', { status: 503 });
        const io = { signal: controller.signal, sleep: async () => controller.abort() };
        const result = await runCli(argv, respond, io);
        expect(result.code).toBe(130);
        expect(result.err).toContain('rep-1');
        const again = new AbortController();
        const enveloped = await runCli([...argv, '--json'], respond, {
            signal: again.signal,
            sleep: async () => again.abort(),
        });
        expect(JSON.parse(enveloped.out)).toMatchObject({ outcome: 'interrupted', data: { id: 'rep-1' } });
    });
});
