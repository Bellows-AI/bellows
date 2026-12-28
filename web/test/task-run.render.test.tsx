import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job, RuntimeVitals } from '../src/api/useJobs.js';
import { job, question, renderDetail } from './tasks-fixtures.js';

describe('TaskRun', () => {
    const root = job({ command: 'first command' });
    const child = (over: Partial<Job> = {}): Job => ({
        ...job(),
        id: '44444444-4444-4444-8444-444444444444',
        followUpTo: root.id,
        rootJobId: root.id,
        command: 'second command',
        ...over,
    });
    /** One run's article slice — the markup between its marker and its close. */
    const articleOf = (html: string, marker: string): string => {
        const start = html.indexOf(marker);
        return html.slice(start, html.indexOf('</article>', start));
    };
    const runtime = (over: Partial<RuntimeVitals> = {}): RuntimeVitals => ({
        cpuPercent: null,
        memUsedMb: null,
        memPercent: null,
        activity: null,
        sampledAt: '2026-09-01T12:02:00.000Z',
        ...over,
    });

    it('names each run Run N, oldest first, with no section labels — the member\u2019s words as a bubble', () => {
        const html = renderDetail({ jobs: [root, child()] });
        expect(html.indexOf('aria-label="Run 1"')).toBeGreaterThan(-1);
        expect(html.indexOf('aria-label="Run 1"')).toBeLessThan(html.indexOf('aria-label="Run 2"'));
        expect(html.match(/<article/g)?.length).toBe(2);
        expect(html.match(/<p class="msg-user">/g)?.length).toBe(2);
        for (const label of ['>Request<', '>Follow-up<', 'Agent response', 'Agent activity', 'run-label']) {
            expect(html).not.toContain(label);
        }
        expect(html.indexOf('first command')).toBeLessThan(html.indexOf('second command'));
        // One conversation: the newest run carries the composer.
        expect(html).toContain('<textarea');
    });

    it('shows each finished run’s response and keeps its raw output behind one disclosure per run', () => {
        const html = renderDetail({
            jobs: [
                { ...root, summary: 'first answer', output: 'first log' },
                child({ summary: 'second answer', output: 'second log' }),
            ],
        });
        expect(html.match(/<details class="run-output"(?! open)/g)?.length).toBe(2);
        expect(html.match(/View raw output/g)?.length).toBe(2);
        expect(html).toContain('first answer');
        expect(html).toContain('second answer');
    });

    it('a live run offers the same disclosure, expanded, beside its activity', () => {
        const live = articleOf(
            renderDetail({
                jobs: [job({ status: 'running', output: 'tail', runtime: runtime({ activity: '→ Bash npm test' }) })],
            }),
            '<article'
        );
        expect(live).toMatch(/<details class="run-output" open="">/);
        expect(live).toContain('View raw output');
        expect(live.indexOf('→ Bash npm test')).toBeLessThan(live.indexOf('View raw output'));
    });

    it('a live follow-up collapses independently of the finished run before it', () => {
        const html = renderDetail({
            jobs: [
                { ...root, summary: 'first answer', output: 'first log' },
                child({ status: 'running', output: 'second log' }),
            ],
        });
        const [first, second] = html.split('<article').slice(1);
        expect(first).not.toMatch(/<details[^>]*open/);
        expect(second).toMatch(/<details class="run-output" open="">/);
    });

    it('a live run without output keeps the waiting message and offers no disclosure', () => {
        const html = articleOf(renderDetail({ jobs: [job({ status: 'queued', output: null })] }), '<article');
        expect(html).toContain('Waiting for the executor…');
        expect(html).not.toContain('View raw output');
    });

    it('does not say it waits for the executor while it waits for a person', () => {
        const asking = job({ status: 'running', output: null, questions: [question()] });
        expect(renderDetail({ jobs: [asking] })).not.toContain('Waiting for the executor…');
        const connecting = job({
            status: 'running',
            output: null,
            integrationRequirements: [
                {
                    provider: 'jira',
                    label: 'Jira',
                    reason: 'missing',
                    source: 'runtime',
                    connectionId: null,
                    target: null,
                    createdAt: '2026-09-01T12:05:00.000Z',
                },
            ],
        });
        expect(renderDetail({ jobs: [connecting] })).not.toContain('Waiting for the executor…');
        // Answered: nobody is being waited for any more, so the executor line returns.
        const answered = question({ status: 'answered', answerable: false, answers: { 'Which database?': 'SQLite' } });
        expect(renderDetail({ jobs: [job({ status: 'running', output: null, questions: [answered] })] })).toContain(
            'Waiting for the executor…'
        );
    });

    it('keeps the failure note after the response and its output, and leaves status and exit to the rail', () => {
        const html = articleOf(
            renderDetail({
                jobs: [job({ status: 'failed', exitCode: 2, failureKind: 'timeout', output: 'raw lines' })],
            }),
            '<article'
        );
        expect(html.indexOf('</details>')).toBeLessThan(html.indexOf('timed out'));
        expect(html).not.toContain('exit 2');
    });

    it('a running run with activity reads the activity sentence, not a verdict', () => {
        const html = articleOf(
            renderDetail({ jobs: [job({ status: 'running', runtime: runtime({ activity: '→ Bash npm test' }) })] }),
            '<article'
        );
        expect(html).toContain('→ Bash npm test');
    });

    it('a running run with output renders it live and bounded, after the activity', () => {
        const html = articleOf(
            renderDetail({
                jobs: [
                    job({
                        status: 'running',
                        runtime: runtime({ activity: 'reading logs' }),
                        output: 'tail line\nnewer tail line',
                    }),
                ],
            }),
            '<article'
        );
        expect(html).toContain('<pre class="chat-output"');
        expect(html).toContain('newer tail line');
        expect(html.indexOf('reading logs')).toBeLessThan(html.indexOf('<pre'));
    });

    it('a queued or running run without output is waiting for the executor', () => {
        expect(renderDetail({ jobs: [job({ status: 'queued', startedAt: null, finishedAt: null })] })).toContain(
            'Waiting for the executor…'
        );
        expect(renderDetail({ jobs: [job({ status: 'running', output: null })] })).toContain(
            'Waiting for the executor…'
        );
    });

    it('a terminal run renders its stored summary as flowing prose, the primary response', () => {
        const html = articleOf(renderDetail({ jobs: [job({ summary: 'Fixed the login retry.' })] }), '<article');
        expect(html).toContain('run-summary');
        expect(html).toContain('Fixed the login retry.');
        expect(html).not.toContain('<pre');
    });

    it('a terminal run with summary and output shows the summary first, output collapsed', () => {
        const html = articleOf(
            renderDetail({ jobs: [job({ summary: 'Fixed the login retry.', output: 'raw lines' })] }),
            '<article'
        );
        expect(html.indexOf('Fixed the login retry.')).toBeLessThan(html.indexOf('View raw output'));
        const output = html.slice(html.indexOf('<details'));
        expect(output).toContain('run-output');
        expect(output).not.toMatch(/<details[^>]*open/);
    });

    it('a terminal run without a summary says so, and shows its output expanded', () => {
        const html = articleOf(renderDetail({ jobs: [job({ output: 'raw lines' })] }), '<article');
        expect(html).toContain('No agent summary was captured.');
        expect(html.slice(html.indexOf('No agent summary'))).toMatch(/<details[^>]*open/);
        expect(html).toContain('raw lines');
    });

    it('a terminal run with neither summary nor output carries the explanatory copy', () => {
        expect(renderDetail({ jobs: [job({ output: null })] })).toContain(
            'This run finished without a captured agent response. Check its exit status and checks below.'
        );
    });
});

describe('TaskRun — gates, publication and metadata', () => {
    const root = job({ command: 'first command' });
    const child = (over: Partial<Job> = {}): Job => ({
        ...job(),
        id: '44444444-4444-4444-8444-444444444444',
        followUpTo: root.id,
        rootJobId: root.id,
        command: 'second command',
        ...over,
    });
    /** One run's article slice — the markup between its marker and its close. */
    const articleOf = (html: string, marker: string): string => {
        const start = html.indexOf(marker);
        return html.slice(start, html.indexOf('</article>', start));
    };
    const runtime = (over: Partial<RuntimeVitals> = {}): RuntimeVitals => ({
        cpuPercent: null,
        memUsedMb: null,
        memPercent: null,
        activity: null,
        sampledAt: '2026-09-01T12:02:00.000Z',
        ...over,
    });

    it('carries no gates or publication of its own — those are the task panels', () => {
        const gates = [{ name: 'test', status: 'passed' as const, exitCode: 0, output: 'ok' }];
        const html = renderDetail({
            jobs: [{ ...root, gates }, child({ output: '[driver] published fix/2 — https://github.com/o/r/pull/2' })],
        });
        for (const marker of ['first command', 'second command']) {
            const article = articleOf(html, marker);
            expect(article, marker).not.toContain('chat-gate-list');
            expect(article, marker).not.toContain('Pull request');
        }
    });

    it('notes follow the work in markup order, and repeat nothing the right column carries', () => {
        const gates = [{ name: 'test', status: 'passed' as const, exitCode: 0, output: 'ok' }];
        const html = renderDetail({
            jobs: [
                job({
                    executor: 'main',
                    workflowName: 'fix-issue',
                    workflowNode: 'implement',
                    gates,
                    runtime: runtime({ contextTokens: 3000, costUsd: 0.01 }),
                }),
            ],
        });
        const article = articleOf(html, 'fix the flaky login test');
        const responseAt = article.indexOf('This run finished without a captured agent response');
        const metaAt = article.indexOf('msg-meta', responseAt);
        expect(responseAt).toBeGreaterThan(-1);
        expect(metaAt).toBeGreaterThan(responseAt);
        // The node is the run's own; the workflow, executor, duration, exit and tokens are the
        // Task activity tile's.
        expect(article).toContain('node implement');
        expect(article).not.toContain('workflow fix-issue');
        expect(article).not.toContain('exit 0');
        expect(article).not.toContain('ctx 3,000 tok');
        expect(article).not.toContain('$0.0100');

        const bare = articleOf(renderDetail({ jobs: [job()] }), 'fix the flaky login test');
        expect(bare).not.toContain('msg-meta');
    });

    it('labels no run as an automatic gate fix: a red gate is repaired inside the run, not by a queued follow-up', () => {
        // A stray round on the payload is not a Job field; the run renders no note for it.
        const stray = { gateFixRound: 2, gateFixLimit: 3 } as Partial<Job>;
        const html = renderDetail({ jobs: [root, child({ command: 'the gate failed', ...stray })] });
        expect(html).not.toContain('automatic gate fix');
        expect(articleOf(html, 'the gate failed')).not.toContain('msg-meta');
    });
});

describe('TaskRun — footer attribution, prompt and output wells', () => {
    const articleOf = (html: string, marker: string): string => {
        const start = html.indexOf(marker);
        return html.slice(start, html.indexOf('</article>', start));
    };
    const runtime = (over: Partial<RuntimeVitals> = {}): RuntimeVitals => ({
        cpuPercent: null,
        memUsedMb: null,
        memPercent: null,
        activity: null,
        sampledAt: '2026-09-01T12:02:00.000Z',
        ...over,
    });

    it('carries the stop and done attributions in the footer', () => {
        const stopped = articleOf(
            renderDetail({
                jobs: [job({ status: 'stopped', stoppedBy: { id: 'u', login: 'lee', name: null, avatarUrl: null } })],
            }),
            'fix the flaky login test'
        );
        expect(stopped).toContain('stopped by lee');
        const requested = articleOf(
            renderDetail({
                jobs: [job({ status: 'running', stoppedBy: { id: 'u', login: 'lee', name: null, avatarUrl: null } })],
            }),
            'fix the flaky login test'
        );
        expect(requested).toContain('stop requested by lee');
        const done = articleOf(
            renderDetail({ jobs: [job({ doneBy: { id: 'u', login: 'kim', name: null, avatarUrl: null } })] }),
            'fix the flaky login test'
        );
        expect(done).toContain('done by kim');
        // A run that finished on its own after somebody asked keeps the ask as a request.
        const finished = articleOf(
            renderDetail({
                jobs: [job({ stoppedBy: { id: 'u', login: 'lee', name: null, avatarUrl: null } })],
            }),
            'fix the flaky login test'
        );
        expect(finished).toContain('stop requested by lee');
        expect(finished).not.toContain('stopped by lee');
        const plain = renderDetail({ jobs: [job()] });
        for (const label of ['stopped by', 'stop requested by', 'done by']) expect(plain).not.toContain(label);
    });

    it('renders the prompt as prose with preserved line breaks, never as mono code', () => {
        const html = renderDetail({ jobs: [job({ command: 'line one\nline two' })] });
        const article = articleOf(html, 'msg-user');
        expect(article).toContain('msg-user');
        expect(article).not.toContain('<pre');
        expect(article).toContain('line two');
    });

    it('keeps summary and output as untrusted text', () => {
        const html = renderDetail({
            jobs: [job({ summary: '**bold** and <script>alert(1)</script>', output: '<script>alert(1)</script>' })],
        });
        expect(html).not.toContain('<script>');
        expect(html).toContain('&lt;script&gt;');
        expect(html).toContain('<pre');
    });

    it('output wells are keyboard scrollable, and the live well carries a label', () => {
        // A clipped well nobody can focus is a log nobody can read: the pre itself is the
        // focusable scroll target, and the live one — whose only visible label sits above it —
        // is named by its wrapping region.
        const live = renderDetail({
            jobs: [job({ status: 'running', output: 'tail', runtime: runtime({ activity: 'working' }) })],
        });
        expect(live).toMatch(/<section[^>]*class="run-well"[^>]*aria-label="Raw output"[^>]*>\s*<pre[^>]*tabindex="0"/);

        const finished = articleOf(
            renderDetail({
                jobs: [
                    job({
                        output: 'raw lines',
                        gates: [{ name: 'test', status: 'passed', exitCode: 0, output: 'gate log' }],
                    }),
                ],
            }),
            '<article'
        );
        // The run's own raw output well; the gate's well is Verification's, outside the article.
        expect(finished.match(/tabindex="0"/g)?.length).toBe(1);
    });
});

describe('TaskRun — failure kind (issue #339)', () => {
    const articleOf = (html: string, marker: string): string => {
        const start = html.indexOf(marker);
        return html.slice(start, html.indexOf('</article>', start));
    };

    it('a failed run with a structured kind renders the named bad pill', () => {
        const html = articleOf(
            renderDetail({ jobs: [job({ status: 'failed', exitCode: null, failureKind: 'timeout' })] }),
            'fix the flaky login test'
        );
        expect(html).toMatch(/<span class="pill pill-bad">timed out<\/span>/);
    });

    it('a run without a kind renders no failure pill', () => {
        const html = articleOf(renderDetail({ jobs: [job()] }), 'fix the flaky login test');
        expect(html).not.toContain('pill-bad');
    });
});

describe('TaskRun — questions (issue #534)', () => {
    const articleOf = (html: string, marker: string): string => {
        const start = html.indexOf(marker);
        return html.slice(start, html.indexOf('</article>', start));
    };

    it('renders a run’s questions after its response and before its raw output, in askedAt order', () => {
        const later = question({
            id: 'toolu_02',
            askedAt: '2026-09-01T12:03:00.000Z',
            questions: [{ question: 'Second ask?', header: 'Two', multiSelect: false, options: [{ label: 'Yes' }] }],
        });
        const earlier = question({ status: 'answered', answerable: false, answers: { 'Which database?': 'SQLite' } });
        const html = articleOf(
            renderDetail({
                jobs: [job({ summary: 'the answer', output: 'the log', questions: [later, earlier] })],
            }),
            'fix the flaky login test'
        );
        const order = ['the answer', 'Which database?', 'Second ask?', 'View raw output'].map((text) =>
            html.indexOf(text)
        );
        expect(order.every((at) => at > -1)).toBe(true);
        expect(order).toEqual([...order].sort((a, b) => a - b));
    });

    it('a live run’s question sits after its activity line and before its raw output', () => {
        const html = articleOf(
            renderDetail({
                jobs: [
                    job({
                        status: 'running',
                        finishedAt: null,
                        exitCode: null,
                        output: 'tail',
                        runtime: {
                            cpuPercent: null,
                            memUsedMb: null,
                            memPercent: null,
                            activity: 'asking a question',
                            sampledAt: '2026-09-01T12:02:00.000Z',
                        },
                        questions: [question()],
                    }),
                ],
            }),
            'fix the flaky login test'
        );
        expect(html.indexOf('asking a question')).toBeLessThan(html.indexOf('Which database?'));
        expect(html.indexOf('Which database?')).toBeLessThan(html.indexOf('View raw output'));
        expect(html).toContain('Claude is waiting for your answer');
    });
});

describe('follow-up composer', () => {
    it('is the shared chat input: a hidden label, a one-line field, no helper copy, heading or shortcut hint', () => {
        const html = renderDetail({ jobs: [job()] });
        expect(html).toMatch(
            /<label for="follow-up-command" class="composer-visually-hidden">Ask for a follow-up<\/label>/
        );
        expect(html).toMatch(/<textarea id="follow-up-command" class="field chat-input-field" rows="1"/);
        expect(html).toContain('class="chat-input"');
        expect(html).not.toContain('The agent continues the same task');
        expect(html).not.toContain('<h2>Follow up</h2>');
        expect(html).not.toContain('Ctrl/⌘ + Enter');
    });

    it('carries no placeholder, and the send copy, including the sending state', () => {
        // The empty field is named by its hidden label alone (the Model chip's search field shows its value as one).
        expect(renderDetail({ jobs: [job()] })).not.toMatch(/<textarea[^>]*placeholder=/);
        // Send is the round arrow only: its words are the accessible name.
        expect(renderDetail({ jobs: [job()] })).toMatch(
            /class="primary chat-input-send"[^>]*aria-label="Send follow-up"/
        );
        expect(renderDetail({ jobs: [job()], sending: true })).toContain('Sending…');
    });

    it('a terminal open sessionless run still offers the composer', () => {
        const html = renderDetail({ jobs: [job({ sessionId: null })] });
        expect(html).toContain('Ask for a follow-up');
    });

    it('a closed task renders no composer', () => {
        const html = renderDetail({ jobs: [job({ doneAt: '2026-09-01T13:00:00.000Z' })] });
        expect(html).not.toContain('Ask for a follow-up');
    });
});

describe('TaskRun close phase', () => {
    const STARTED = '2026-09-01T12:00:00.000Z';
    const gate = (
        name: string,
        status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped',
        startedAt?: string
    ) => ({
        name,
        status,
        exitCode: null,
        output: null,
        ...(startedAt === undefined ? {} : { startedAt }),
    });
    const closing = (startedAt: string | null = STARTED) => [
        gate('build', 'passed'),
        gate('test', 'passed'),
        gate('typecheck', 'passed'),
        gate('lint', 'running', startedAt ?? undefined),
        gate('prettier', 'pending'),
    ];
    const liveJob = (gates: ReturnType<typeof closing> | null, over: Partial<Job> = {}) =>
        job({ status: 'running', output: 'agent log', gates, ...over });
    const turn = (html: string): string => {
        const start = html.indexOf('<article');
        return html.slice(start, html.indexOf('</article>', start));
    };
    const tile = (html: string): string => html.slice(html.indexOf('task-verification'));
    const liveRuntime = {
        cpuPercent: null,
        memUsedMb: null,
        memPercent: null,
        activity: null,
        sampledAt: '2026-09-01T12:02:00.000Z',
    };
    const at = (iso: string) => vi.useFakeTimers({ now: new Date(iso), toFake: ['Date'] });

    afterEach(() => vi.useRealTimers());

    it('a running run with gates says Running checks with a spinner in the turn, and leaves the gates to the tile', () => {
        const html = renderDetail({
            jobs: [liveJob(closing(), { runtime: { ...liveRuntime, activity: '→ Bash npm test' } })],
        });
        const article = turn(html);
        expect(article).toMatch(
            /<p class="chat-activity run-checking" role="status"><span class="run-spinner"[^>]*><\/span>Running checks<\/p>/
        );
        expect(article.indexOf('Running checks')).toBeLessThan(article.indexOf('View raw output'));
        // The checks line replaces the agent's activity; no gate, pill or count is drawn in the turn.
        expect(article).not.toContain('→ Bash npm test');
        for (const gateText of ['lint', 'prettier', 'gates passed', '>pending<', 'Agent finished']) {
            expect(article).not.toContain(gateText);
        }
        expect(tile(html)).toContain('lint');
    });

    it('the tile opens while gates walk, and the running gate shows a spinner and elapsed seconds', () => {
        at('2026-09-01T12:02:14.000Z');
        const html = renderDetail({ jobs: [liveJob(closing())] });
        expect(html).toMatch(/<details class="panel task-section task-verification" open="">/);
        expect(tile(html)).toContain('2m 14s');
        expect(tile(html)).toMatch(
            /<span class="pill pill-done"><span class="run-spinner"[^>]*><\/span>running<\/span>/
        );
        for (const startedAt of ['garbage', null]) {
            expect(tile(renderDetail({ jobs: [liveJob(closing(startedAt))] }))).not.toMatch(/\d+s</);
        }
        const passed = [gate('test', 'passed')];
        expect(renderDetail({ jobs: [job({ gates: passed })] })).not.toMatch(/task-verification" open/);
        expect(renderDetail({ jobs: [job({ gates: passed })] })).not.toContain('run-spinner');
    });

    it('a failed gate lists its failed tests, selection, slowest files and resources beside its output', () => {
        const failed = {
            name: 'test',
            status: 'failed' as const,
            exitCode: 124,
            output: 'tail',
            result: {
                failures: [{ file: 'core/test/a.test.ts', test: 'adds two numbers', message: 'expected 3 to be 4' }],
                inFlight: ['driver/test/supervisor.test.ts'],
                selection: { mode: 'all', reason: 'a shared file changed' },
                slowest: [{ file: 'driver/test/takeover-sim.test.ts', ms: 156_000 }],
                resources: {
                    samples: 4,
                    seconds: 10,
                    cpu: { user: 10, system: 29, iowait: 24, steal: 20, idle: 17 },
                    throttledPeriods: 3,
                    throttledMs: 120,
                    load: { start: 1, max: 6.5, end: 2 },
                    memAvailableMb: { min: 512, end: 900 },
                    memTotalMb: 4000,
                },
            },
        };
        const html = renderDetail({ jobs: [job({ status: 'failed', gates: [failed] })] });
        const panel = html.slice(html.indexOf('task-verification'));
        expect(panel).toContain('1 failed test');
        expect(panel).toContain('core/test/a.test.ts');
        expect(panel).toContain('adds two numbers');
        expect(panel).toContain('expected 3 to be 4');
        expect(panel).toContain('Running when the deadline hit');
        expect(panel).toContain('driver/test/supervisor.test.ts');
        expect(panel).toContain('Selection: all');
        expect(panel).toContain('a shared file changed');
        expect(panel).toContain('driver/test/takeover-sim.test.ts');
        expect(panel).toContain('156s');
        expect(panel).toContain('steal 20%');
        expect(panel).toContain('iowait 24%');
        // A gate with nothing recorded shows none of it.
        const plain = renderDetail({
            jobs: [
                job({
                    status: 'failed',
                    gates: [
                        { name: failed.name, status: failed.status, exitCode: failed.exitCode, output: failed.output },
                    ],
                }),
            ],
        });
        expect(plain).not.toContain('gate-result');
    });

    it('a settled gate shows its duration, a timed-out one its deadline, and the panel the total', () => {
        const at = (minutes: number) => new Date(Date.UTC(2026, 10, 24, 10, minutes)).toISOString();
        const gates = [
            { name: 'lint', status: 'passed' as const, exitCode: 0, output: '', startedAt: at(0), finishedAt: at(2) },
            {
                name: 'slow',
                status: 'failed' as const,
                exitCode: 124,
                output: '',
                startedAt: at(2),
                finishedAt: at(17),
                timeoutMs: 15 * 60_000,
                timedOut: true as const,
            },
            { name: 'reused', status: 'skipped' as const, exitCode: null, output: 'reused' },
        ];
        const html = renderDetail({ jobs: [job({ status: 'failed', gates })] });
        const panel = html.slice(html.indexOf('task-verification'));
        expect(panel).toContain('data-gate-duration="lint">2m 0s<');
        expect(panel).toContain('data-gate-duration="slow">15m 0s<');
        expect(panel).toContain('timed out at 15m 0s');
        expect(panel).toContain('Total gate time 17m 0s');
        expect(panel).not.toContain('data-gate-duration="reused"');
    });

    // `finishedAt` is stamped after the terminal write and the log upload, so a gate that failed just short
    // of its deadline can read as having run past it: only the driver's own timeout outcome says it timed out.
    it('labels a timeout only from the outcome, never from elapsed time', () => {
        const at = (seconds: number) => new Date(Date.UTC(2026, 10, 24, 10, 0, seconds)).toISOString();
        const failed = {
            name: 'test',
            status: 'failed' as const,
            exitCode: 1,
            output: 'boom',
            startedAt: at(0),
            finishedAt: at(50),
            timeoutMs: 30_000,
        };
        const html = renderDetail({ jobs: [job({ status: 'failed', gates: [failed] })] });
        expect(html.slice(html.indexOf('task-verification'))).not.toContain('timed out');
    });

    it('a skipped gate renders a skipped pill and its "no changes" output', () => {
        const skipped = { name: 'test', status: 'skipped' as const, exitCode: null, output: 'no changes' };
        const html = renderDetail({ jobs: [job({ status: 'succeeded', gates: [skipped] })] });
        const panel = html.slice(html.indexOf('task-verification'));
        expect(panel).toContain('1 skipped');
        expect(panel).toContain('>skipped<');
        expect(panel).toContain('no changes');
    });

    it('a running run with no gates, and a finished run with gates, say nothing about checks', () => {
        expect(renderDetail({ jobs: [liveJob(null)] })).not.toContain('Running checks');
        expect(renderDetail({ jobs: [liveJob([])] })).not.toContain('Running checks');
        expect(renderDetail({ jobs: [job({ gates: closing() })] })).not.toContain('Running checks');
    });

    it('the Verification panel of a finished run reads "not run" for a pending gate, "pending" while running', () => {
        const finished = renderDetail({ jobs: [job({ status: 'failed', gates: closing() })] });
        const panel = finished.slice(finished.indexOf('task-verification'));
        expect(panel).toContain('1 not run');
        expect(panel).toContain('>not run<');
        expect(panel).not.toContain('>pending<');

        const live = renderDetail({ jobs: [liveJob(closing())] });
        const livePanel = live.slice(live.indexOf('task-verification'));
        expect(livePanel).toContain('1 pending');
        expect(livePanel).not.toContain('not run');
    });
});
