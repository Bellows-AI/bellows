import { describe, expect, it } from 'vitest';
import { json, refusal, runCli, steppingClock, type Sent } from './harness.js';

const ACCEPTED = { invocation_id: 'inv-1', task_id: 'task-1', url: 'http://board/tasks/task-1' };
const INVOKE_PATH = '/api/agents/triage/invoke';
const POLL_PATH = '/api/agents/triage/invocations/inv-1';

const view = (status: string, extra: Record<string, unknown> = {}) => ({
    invocation_id: 'inv-1',
    agent_id: 'agent-1',
    status,
    source: 'api',
    task_id: 'task-1',
    url: 'http://board/tasks/task-1',
    summary: null,
    pr_url: null,
    reply: null,
    created_at: '2026-01-02T00:00:00.000Z',
    ...extra,
});

const HTML_PAGE = () =>
    new Response('<html>bad gateway</html>', { status: 503, headers: { 'content-type': 'text/html' } });

/** An invoke that answers 202 and polls answered from `polls`, one per call (the last repeats). */
const board =
    (polls: Array<() => Response>, seen: number[] = []) =>
    (sent: Sent) => {
        if (sent.method === 'POST') return json(ACCEPTED, 202);
        const index = Math.min(seen.length, polls.length - 1);
        seen.push(index);
        return (polls[index] as () => Response)();
    };

const recordingClock = () => {
    let t = 0;
    const slept: number[] = [];
    return {
        slept,
        now: () => t,
        sleep: async (ms: number) => {
            slept.push(ms);
            t += ms;
        },
    };
};

describe('bellows agent list', () => {
    it('lists the agents with their state and declared inputs', async () => {
        const agents = [
            {
                slug: 'triage',
                name: 'Triage issues',
                enabled: true,
                repo: 'acme/web',
                executor: 'default',
                workflow: null,
                params: [
                    { name: 'issue', type: 'string', required: true },
                    { name: 'area', type: 'enum', required: false },
                ],
            },
            {
                slug: 'docs',
                name: 'Docs bot',
                enabled: false,
                repo: 'acme/api',
                executor: 'fast',
                workflow: { id: 'w1', name: 'Review flow' },
                params: [],
            },
            {
                slug: 'look',
                name: 'Looker',
                enabled: true,
                access: 'read',
                repo: 'acme/web',
                executor: 'fast',
                workflow: null,
                params: [],
            },
        ];
        const result = await runCli(['agent', 'list'], () => json({ agents }));
        expect(result.code).toBe(0);
        expect(result.sent.map((s) => `${s.method} ${s.path}`)).toEqual(['GET /api/agents']);
        expect(result.out).toBe(
            'triage  enabled  acme/web  default  Triage issues\n  input: issue*:string, area:enum\ndocs  disabled  acme/api  fast  workflow Review flow  Docs bot\nlook  enabled  acme/web  fast  read-only  Looker\n'
        );
    });

    it('prints no agents and the envelope for an empty list', async () => {
        const plain = await runCli(['agent', 'list'], () => json({ agents: [] }));
        expect(plain.code).toBe(0);
        expect(plain.out).toBe('no agents\n');
        const enveloped = await runCli(['agent', 'list', '--json'], () => json({ agents: [] }));
        const envelope = JSON.parse(enveloped.out);
        expect(envelope).toMatchObject({ command: 'agent list', outcome: 'ok', data: { agents: [] } });
    });

    it('ends 1 with the code the board refused with', async () => {
        const result = await runCli(['agent', 'list'], () =>
            refusal(503, 'AGENTS_UNAVAILABLE', 'No agent store for this organization')
        );
        expect(result.code).toBe(1);
        expect(result.err).toContain('[AGENTS_UNAVAILABLE]');
    });
});

describe('bellows agent invoke', () => {
    it('posts every flag as the invoke body under the dedupe key', async () => {
        const result = await runCli(
            [
                'agent',
                'invoke',
                'triage',
                '--input',
                '{"issue":"x","n":2}',
                '--repo',
                'acme/web',
                '--base-branch',
                'main',
                '--dedupe-key',
                'run-0001',
            ],
            () => json(ACCEPTED, 202)
        );
        expect(result.code).toBe(0);
        expect(result.sent).toHaveLength(1);
        expect(result.sent[0]).toMatchObject({
            method: 'POST',
            path: INVOKE_PATH,
            key: 'run-0001',
            body: { input: { issue: 'x', n: 2 }, repo: 'acme/web', base_branch: 'main', dedupe_key: 'run-0001' },
        });
        expect(result.out).toBe('invoked triage: invocation inv-1, task task-1\nhttp://board/tasks/task-1\n');
    });

    it('sends only the given fields under a generated dedupe key', async () => {
        const first = await runCli(['agent', 'invoke', 'triage'], () => json(ACCEPTED, 202));
        const second = await runCli(['agent', 'invoke', 'a/b'], () => json(ACCEPTED, 202));
        const keyOf = (sent: Sent) => (sent.body as { dedupe_key: string }).dedupe_key;
        for (const run of [first, second]) {
            const sent = run.sent[0] as Sent;
            expect(Object.keys(sent.body as object)).toEqual(['dedupe_key']);
            expect(keyOf(sent)).toMatch(/^bellows-cli-[0-9a-f-]{36}$/);
            expect(sent.key).toBe(keyOf(sent));
        }
        expect(keyOf(first.sent[0] as Sent)).not.toBe(keyOf(second.sent[0] as Sent));
        expect(second.sent[0]?.path).toBe('/api/agents/a%2Fb/invoke');
    });

    it('names a replay and the ignored input keys', async () => {
        const answer = {
            invocation_id: 'inv-1',
            task_id: 'task-1',
            url: null,
            replayed: true,
            ignored_keys: ['pr_title'],
        };
        const result = await runCli(['agent', 'invoke', 'triage'], () => json(answer, 200));
        expect(result.code).toBe(0);
        expect(result.out).toBe('invoked triage: invocation inv-1, task task-1\n');
        expect(result.err).toBe(
            'replayed: the board already started this invocation for this dedupe key\nignored input keys (the agent does not declare them): pr_title\n'
        );
        const enveloped = await runCli(['agent', 'invoke', 'triage', '--json'], () => json(answer, 200));
        expect(JSON.parse(enveloped.out).data).toMatchObject({ replayed: true, ignored_keys: ['pr_title'] });
    });

    it('refuses bad invoke arguments before any request', async () => {
        const cases: Array<[string[], string]> = [
            [['agent', 'invoke'], 'agent invoke needs <id|slug>'],
            [['agent', 'invoke', 'a', 'b'], 'agent invoke needs <id|slug>'],
            [['agent', 'invoke', 'a', '--input', 'abc'], '--input must be a JSON object'],
            [['agent', 'invoke', 'a', '--input', '[1]'], '--input must be a JSON object'],
            [['agent', 'invoke', 'a', '--input', 'null'], '--input must be a JSON object'],
            [
                ['agent', 'invoke', 'a', '--dedupe-key', 'short'],
                '--dedupe-key must be 8-128 characters of letters, digits, ".", "_", ":" or "-"',
            ],
            [['agent', 'invoke', 'a', '--timeout', '5'], '--timeout needs --wait'],
            [
                ['agent', 'invoke', 'a', '--wait', '--timeout', '0'],
                '--timeout must be a positive integer number of seconds, got "0"',
            ],
        ];
        for (const [argv, message] of cases) {
            const result = await runCli(argv, () => json(ACCEPTED, 202));
            expect(result.code, argv.join(' ')).toBe(2);
            expect(result.sent, argv.join(' ')).toHaveLength(0);
            expect(result.err, argv.join(' ')).toContain(message);
        }
    });

    it('ends 1 with the refusal code of the board', async () => {
        const result = await runCli(['agent', 'invoke', 'triage'], () =>
            refusal(409, 'AGENT_DISABLED', 'agent is disabled')
        );
        expect(result.code).toBe(1);
        expect(result.err).toBe('error: agent is disabled [AGENT_DISABLED]\n');
        expect(result.sent).toHaveLength(1);
    });

    it('re-issues a lost invoke under the same dedupe key', async () => {
        const result = await runCli(['agent', 'invoke', 'triage'], (_sent, index) =>
            index === 0 ? Promise.reject(new TypeError('fetch failed')) : json(ACCEPTED, 202)
        );
        expect(result.code).toBe(0);
        expect(result.sent).toHaveLength(2);
        const keys = result.sent.map((s) => (s.body as { dedupe_key: string }).dedupe_key);
        expect(keys[0]).toBe(keys[1]);
        expect(result.sent.map((s) => s.key)).toEqual([keys[0], keys[0]]);
    });

    it('names the dedupe key when the answer never arrived', async () => {
        const result = await runCli(['agent', 'invoke', 'triage'], HTML_PAGE, { now: steppingClock(1000) });
        expect(result.code).toBe(7);
        expect(result.err).toContain(
            'the agent may already have been invoked — repeat the same command with --dedupe-key bellows-cli-'
        );
        expect(result.err).not.toContain('<');
    });
});

describe('bellows agent invoke --wait', () => {
    it('waits through queued and running to succeeded', async () => {
        const clock = recordingClock();
        const final = view('succeeded', {
            summary: 'Done',
            pr_url: 'https://github.com/acme/web/pull/3',
        });
        const result = await runCli(
            ['agent', 'invoke', 'triage', '--wait'],
            board([() => json(view('queued')), () => json(view('running')), () => json(final)], []),
            { now: () => 0, sleep: clock.sleep }
        );
        expect(result.code).toBe(0);
        expect(result.sent.map((s) => `${s.method} ${s.path}`)).toEqual([
            `POST ${INVOKE_PATH}`,
            `GET ${POLL_PATH}`,
            `GET ${POLL_PATH}`,
            `GET ${POLL_PATH}`,
        ]);
        expect(clock.slept).toEqual([10000, 10000]);
        expect(result.out).toContain('status: succeeded\n');
        expect(result.out).toContain('summary: Done\npull request: https://github.com/acme/web/pull/3\n');
        const enveloped = await runCli(['agent', 'invoke', 'triage', '--wait', '--json'], board([() => json(final)]), {
            now: () => 0,
            sleep: clock.sleep,
        });
        expect(JSON.parse(enveloped.out).data).toMatchObject({ status: 'succeeded', budgetSeconds: 300 });
    });

    it('ends each settled status with its own exit code', async () => {
        const cases: Array<[Record<string, unknown>, number, string]> = [
            [view('failed', { summary: 'tests red' }), 4, 'the agent task ended failed: tests red\n'],
            [view('canceled'), 5, 'the agent task was canceled\n'],
            [view('blocked', { summary: 'needs a decision' }), 6, 'the agent task is blocked: needs a decision\n'],
            [
                view('question'),
                6,
                'the agent asked a question only a person can answer: bellows job questions task-1\n',
            ],
        ];
        for (const [polled, code, note] of cases) {
            const result = await runCli(['agent', 'invoke', 'triage', '--wait'], board([() => json(polled)]), {
                now: () => 0,
            });
            expect(result.code, String(polled.status)).toBe(code);
            expect(result.sent.filter((s) => s.method === 'GET')).toHaveLength(1);
            expect(result.err).toBe(note);
        }
    });

    it('ends 3 when the budget is spent and leaves the task running', async () => {
        const run = (extra: string[]) => {
            const clock = recordingClock();
            const polledAt: number[] = [];
            return runCli(
                ['agent', 'invoke', 'triage', '--wait', '--timeout', '25', ...extra],
                (sent) => {
                    if (sent.method === 'POST') return json(ACCEPTED, 202);
                    polledAt.push(clock.now());
                    return json(view('running'));
                },
                { now: clock.now, sleep: clock.sleep }
            ).then((result) => ({ result, clock, polledAt }));
        };
        const { result, clock, polledAt } = await run([]);
        expect(result.code).toBe(3);
        expect(polledAt).toEqual([0, 10000, 20000, 25000]);
        expect(clock.slept).toEqual([10000, 10000, 5000]);
        expect(result.err).toBe(
            'still running after 25s: inv-1 (the agent task keeps running on the board; read it with bellows agent invocations triage inv-1)\n'
        );
        const enveloped = await run(['--json']);
        expect(JSON.parse(enveloped.result.out).data).toMatchObject({ status: 'running', budgetSeconds: 25 });
    });

    it('keeps asking through no verdict, a malformed answer and an unknown status', async () => {
        const polls = [
            HTML_PAGE,
            () => refusal(503, 'UNAVAILABLE', 'unavailable'),
            () => refusal(500, 'INTERNAL', 'internal'),
            () => json({}),
            () => json(view('thinking')),
            () => json(view('succeeded')),
        ];
        const seen: number[] = [];
        const clock = recordingClock();
        const ok = await runCli(['agent', 'invoke', 'triage', '--wait'], board(polls, seen), {
            now: clock.now,
            sleep: clock.sleep,
        });
        expect(ok.code).toBe(0);
        expect(seen).toEqual([0, 1, 2, 3, 4, 5]);

        const noAnswer = await runCli(['agent', 'invoke', 'triage', '--wait'], board([HTML_PAGE]), {
            now: steppingClock(1000),
        });
        expect(noAnswer.code).toBe(7);
        expect(noAnswer.err).not.toContain('<');

        const bad = await runCli(['agent', 'invoke', 'triage', '--wait'], board([() => json({})]), {
            now: steppingClock(1000),
        });
        expect(bad.code).toBe(1);
        expect(bad.err).toContain('[MALFORMED_RESPONSE]');
    });

    it('ends 1 on a coded refusal of a poll', async () => {
        const gone = await runCli(
            ['agent', 'invoke', 'triage', '--wait'],
            board([() => refusal(404, 'UNKNOWN_INVOCATION', 'no such invocation')]),
            { now: () => 0 }
        );
        expect(gone.code).toBe(1);
        expect(gone.sent.filter((s) => s.method === 'GET')).toHaveLength(1);
        expect(gone.err).toContain('[UNKNOWN_INVOCATION]');
        const forbidden = await runCli(
            ['agent', 'invoke', 'triage', '--wait'],
            board([() => refusal(403, 'AGENT_TOKEN_FORBIDDEN', 'forbidden')]),
            { now: () => 0 }
        );
        expect(forbidden.code).toBe(1);
        expect(forbidden.sent.filter((s) => s.method === 'GET')).toHaveLength(1);
        expect(forbidden.err).toContain('[AGENT_TOKEN_FORBIDDEN]');
    });

    it('ends 130 on a local interrupt and leaves the task running', async () => {
        const result = await runCli(
            ['agent', 'invoke', 'triage', '--wait'],
            (sent) =>
                sent.method === 'POST'
                    ? json(ACCEPTED, 202)
                    : Promise.reject(new DOMException('aborted', 'AbortError')),
            { signal: AbortSignal.abort() }
        );
        expect(result.code).toBe(130);
        expect(result.err).toBe('interrupted — this process stopped; the task on the board was not touched\n');
    });
});

describe('bellows agent invocations', () => {
    it('prints one invocation with its reply', async () => {
        const full = view('succeeded', {
            summary: 'Done',
            pr_url: 'https://github.com/acme/web/pull/3',
            reply: {
                state: 'delivered',
                comment_url: 'https://github.com/acme/web/pull/3#c1',
                error: null,
                version: 2,
                posted_version: 2,
                updated_at: 't',
            },
        });
        const result = await runCli(['agent', 'invocations', 'triage', 'inv-1'], () => json(full));
        expect(result.sent.map((s) => `${s.method} ${s.path}`)).toEqual([`GET ${POLL_PATH}`]);
        expect(result.code).toBe(0);
        expect(result.out).toBe(
            'invocation inv-1\nstatus: succeeded\nsource: api\ntask: task-1 (http://board/tasks/task-1)\nsummary: Done\npull request: https://github.com/acme/web/pull/3\nreply: delivered https://github.com/acme/web/pull/3#c1\ncreated: 2026-01-02T00:00:00.000Z\n'
        );
    });

    it('prints a page of invocations and the cursor of the next', async () => {
        const page = (next: string | null) => ({
            invocations: [
                view('running', { invocation_id: 'inv-2', task_id: 'task-2', created_at: '2026-01-03T00:00:00.000Z' }),
                view('succeeded', { invocation_id: 'inv-1' }),
            ],
            next_before: next,
        });
        const result = await runCli(['agent', 'invocations', 'triage', '--limit', '2', '--before', 'inv-3'], () =>
            json(page('inv-1'))
        );
        expect(result.sent[0]?.path).toBe('/api/agents/triage/invocations?limit=2&before=inv-3');
        expect(result.out).toBe(
            'inv-2  running  api  task-2  2026-01-03T00:00:00.000Z\ninv-1  succeeded  api  task-1  2026-01-02T00:00:00.000Z\nmore: bellows agent invocations triage --before inv-1\n'
        );
        const last = await runCli(['agent', 'invocations', 'triage'], () => json(page(null)));
        expect(last.out).not.toContain('more:');
    });

    it('refuses bad invocations arguments before any request', async () => {
        const first = await runCli(['agent', 'invocations'], () => json({}));
        expect(first.code).toBe(2);
        expect(first.sent).toHaveLength(0);
        expect(first.err.startsWith('agent invocations needs <id|slug> [<invocation-id>]')).toBe(true);
        for (const raw of ['0', '51', 'x']) {
            const result = await runCli(['agent', 'invocations', 'a', '--limit', raw], () => json({}));
            expect(result.code).toBe(2);
            expect(result.sent).toHaveLength(0);
            expect(result.err).toBe(`--limit must be an integer 1..50, got "${raw}"\n`);
        }
        const mixed = await runCli(['agent', 'invocations', 'a', 'inv-1', '--limit', '5'], () => json({}));
        expect(mixed.code).toBe(2);
        expect(mixed.sent).toHaveLength(0);
        expect(mixed.err).toBe('--limit and --before read a page; give them without an invocation id\n');
    });
});

describe('a board that cannot confirm the invocation', () => {
    const unavailable = () => refusal(503, 'UNAVAILABLE', 'the board could not confirm the invocation');

    it('ends 7 as unreachable, keeping the code, on all three invocation reads', async () => {
        const waited = await runCli(
            ['agent', 'invoke', 'triage', '--wait', '--json'],
            (sent) => (sent.method === 'POST' ? json(ACCEPTED, 202) : unavailable()),
            { now: steppingClock(1000) }
        );
        const page = await runCli(['agent', 'invocations', 'triage', '--json'], unavailable);
        const one = await runCli(['agent', 'invocations', 'triage', 'inv-1', '--json'], unavailable);
        for (const result of [waited, page, one]) {
            expect(result.code).toBe(7);
            const envelope = JSON.parse(result.out);
            expect(envelope.outcome).toBe('unreachable');
            expect(envelope.error).toMatchObject({ code: 'UNAVAILABLE', status: 503 });
        }
        const plain = await runCli(['agent', 'invocations', 'triage', 'inv-1'], unavailable);
        expect(plain.code).toBe(7);
        expect(plain.err).toContain('[UNAVAILABLE]');
    });

    it('ends 7 when the invoke itself is answered 503 UNAVAILABLE', async () => {
        const result = await runCli(['agent', 'invoke', 'triage'], unavailable, { now: steppingClock(1000) });
        expect(result.code).toBe(7);
        expect(result.err).toContain('[UNAVAILABLE]');
    });
});
