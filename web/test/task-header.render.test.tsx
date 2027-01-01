import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { listedTitle } from '../src/task-title.js';
import { taskLine, taskTree, treeAnswer } from './fixtures.js';
import { describe, expect, it } from 'vitest';
import type { JobAgent } from '../src/api/useJobs.js';
import { archiveDialogBody, archiveDialogTitle, archivePreviewSentence } from '../src/components/TaskArchiveDialog.js';
import { taskTitleText } from '../src/task-title.js';
import { needsAnotherPass, primaryAction, TaskHeader, taskClock } from '../src/panels/TaskHeader.js';
import { job, question, renderHeader } from './tasks-fixtures.js';
import { expectNoPlaceholder } from './fixtures.js';

describe('the task page header', () => {
    /**
     * The page-level head of `/tasks/:id`: the task's name as the page's one `h1`, its status,
     * wall clock and live activity in the meta slots, and every action the task can take in the
     * actions slot — lifted out of the conversation panel.
     */

    it("names the task after its opening command, as the page's one h1", () => {
        const html = renderHeader({ jobs: [job()] });
        expect(html.match(/<h1/g)?.length).toBe(1);
        expect(html).toMatch(/<h1[^>]*>fix the flaky login test<\/h1>/);

        // A multi-line command is prose; the header carries its first line, the turn carries it all.
        const multiline = renderHeader({ jobs: [job({ command: 'first line\nsecond line' })] });
        expect(multiline).toMatch(/<h1[^>]*>first line<\/h1>/);
        expect(multiline).not.toContain('second line');
    });

    it('keeps the plain Tasks heading while nothing is loaded', () => {
        // No task yet, so there is nothing to name — the detail poll has not landed.
        const html = renderHeader({ jobs: null });
        expect(html).toContain('<h1>Tasks</h1>');
        expect(html).not.toContain('>Stop run<');
        expect(html).not.toContain('>Mark done<');
        expect(html).not.toContain('More task actions');
    });

    it('wears the name the list already shows while the thread is loading', () => {
        const html = renderHeader({ jobs: null, knownTitle: 'Upgrade Node' });
        expect(html).toMatch(/<h1[^>]*>Upgrade Node<\/h1>/);
        expect(html).not.toContain('>Tasks<');
    });

    it('finds that name in every place the list shows a task', () => {
        const named = (id: string, title: string) => taskTree({ id, title, titleOrigin: 'user' });
        const row = taskTree({ below: { total: 1, lines: [taskLine({ id: 'line', title: 'Below a row' })] } });
        const asking = taskTree({
            id: 'asks',
            title: 'Asks',
            titleOrigin: 'user',
            below: { total: 1, lines: [taskLine({ id: 'asks-line', title: 'Below an asking row' })] },
        });
        const lists = {
            items: [row, named('row', 'A row')],
            asking: { total: 1, items: [asking] },
            navigation: { ...treeAnswer().navigation, running: [named('nav', 'In the sidebar')] },
        };
        const names = ['row', 'line', 'asks', 'asks-line', 'nav', 'unknown'].map((id) => listedTitle(lists, id));
        expect(names).toEqual(['A row', 'Below a row', 'Asks', 'Below an asking row', 'In the sidebar', null]);
    });

    it('says a rejected key as Provider key rejected, linking to the providers page', () => {
        const held = {
            status: 'queued' as const,
            finishedAt: null,
            exitCode: null,
            providerHold: { reason: 'key_rejected' as const, message: 'Waiting: provider Team key refused its key' },
        };
        const html = renderHeader({ jobs: [job(held)] });

        expect(html).toContain('Provider key rejected.');
        expect(html).toContain('Waiting: provider Team key refused its key');
        expect(html).toMatch(/<a [^>]*href="\/settings\/providers"[^>]*>Providers and executors<\/a>/);
    });

    it('says an exhausted budget as Provider out of budget, linking to the providers page', () => {
        const held = {
            status: 'queued' as const,
            finishedAt: null,
            exitCode: null,
            providerHold: {
                reason: 'budget_exhausted' as const,
                message: 'Waiting: provider Team key is out of budget',
            },
        };
        const html = renderHeader({ jobs: [job(held)] });

        expect(html).toContain('Provider out of budget.');
        expect(html).toContain('Waiting: provider Team key is out of budget');
        expect(html).toMatch(/<a [^>]*href="\/settings\/providers"[^>]*>Providers and executors<\/a>/);
    });

    it('says a provider hold in its own line, not as a review wait', () => {
        const held = {
            status: 'queued' as const,
            finishedAt: null,
            exitCode: null,
            providerHold: { reason: 'deactivated' as const, message: 'Waiting: provider Team key is deactivated' },
        };
        const html = renderHeader({ jobs: [job(held)] });

        expect(html).toContain('Waiting: provider Team key is deactivated. It starts once the provider is back');
        expect(html).not.toContain('is waiting for review');
        expect(renderHeader({ jobs: [job({ status: 'queued', finishedAt: null, exitCode: null })] })).not.toContain(
            'Waiting: provider'
        );
    });

    it('shows the status in the controls tile as the shared label in its tone', () => {
        const html = renderHeader({ jobs: [job()] });
        expect(html).toContain('<section class="panel task-controls" aria-label="Task controls">');
        expect(html).not.toContain('page-header-meta');
        // The page writes the status word even for a plain success; no status here is a pill.
        expect(html).toMatch(/<span aria-live="polite"><span class="task-status">.*<span>Succeeded<\/span>/);
        const running = renderHeader({ jobs: [job({ status: 'running', finishedAt: null, exitCode: null })] });
        expect(running).toMatch(/<span aria-live="polite"><span class="task-status">.*>Running<\/span>/);
        const waiting = { status: 'queued' as const, waitReason: 'review' as const, finishedAt: null, exitCode: null };
        expect(renderHeader({ jobs: [job(waiting)] })).toMatch(
            /<span class="task-status">.*>Waiting for review<\/span>/
        );
        const done = renderHeader({ jobs: [job({ doneAt: '2026-09-01T13:00:00.000Z' })] });
        expect(done).toMatch(/<span>Done<\/span>/);
        expect(done).not.toContain('visually-hidden');
        expect(html).not.toMatch(/<span class="pill[^"]*"[^>]*>(<[^>]*>)*(Succeeded|Running|Done)/);
    });

    it('shows Needs answer ahead of Running while any question in the thread is answerable', () => {
        const live = { status: 'running' as const, finishedAt: null, exitCode: null };
        const asking = renderHeader({ jobs: [job(), job({ ...live, id: 'head', questions: [question()] })] });
        expect(asking).toMatch(
            /<span aria-live="polite"><span class="task-status">.*<span class="is-answer">Needs answer<\/span>/
        );
        expect(asking).not.toContain('Running');
        const answered = question({ status: 'answered', answerable: false, answers: { 'Which database?': 'SQLite' } });
        const after = renderHeader({ jobs: [job({ ...live, questions: [answered] })] });
        expect(after).toContain('Running');
        expect(after).not.toContain('Needs answer');
    });

    it('names the task #id · Opened …, leaving the author and repo to the task activity tile', () => {
        const author = { id: 'a', login: 'octocat', name: 'Octo Cat', avatarUrl: null };
        const html = renderHeader({ jobs: [job({ author, repo: 'acme/web' })] });
        expect(html).toContain('page-header-description');
        expect(html).toContain('title="11111111-1111-4111-8111-111111111111">#11111111<');
        expect(html).toContain('<time dateTime="2026-09-01T12:00:00.000Z"');
        expect(html).not.toContain('octocat');
        expect(html).not.toContain('acme/web');
    });

    describe('the one status line', () => {
        const failedGate = (name: string) => ({ name, status: 'failed' as const, exitCode: 1, output: 'nope' });
        /** The status line's text, tags stripped, and its markup. */
        const statusLine = (html: string): { text: string; markup: string } => {
            const markup = html.slice(
                html.indexOf('<p class="task-controls-state"'),
                html.indexOf('</p>', html.indexOf('task-controls-state'))
            );
            return { text: markup.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, ''), markup };
        };

        it('says the failed check and the duration in one line, with one emphasised element', () => {
            const TASK_MS = 1_800_000;
            for (const status of ['failed', 'succeeded'] as const) {
                const html = renderHeader({
                    jobs: [job({ status, gates: [failedGate('lint')], taskWallClockMs: TASK_MS })],
                });
                const line = statusLine(html);
                expect(line.text, status).toBe('Failed: lint · 30m');
                expect(line.markup.match(/is-failed/g), status).toHaveLength(1);
                expect(html).not.toContain('Verification failed');
                expect(html).not.toContain('pill-bad');
            }
        });

        it('names every failed check', () => {
            const html = renderHeader({
                jobs: [job({ gates: [failedGate('lint'), failedGate('test')], taskWallClockMs: 1_800_000 })],
            });
            expect(statusLine(html).text).toBe('Failed: lint, test · 30m');
        });

        it('keeps the status alone, with no failure wording, while every check passed', () => {
            const gates = [{ name: 'lint', status: 'passed' as const, exitCode: 0, output: '' }];
            const html = renderHeader({ jobs: [job({ gates, taskWallClockMs: 1_800_000 })] });
            expect(statusLine(html).text).toBe('Succeeded · 30m');
            expect(html).not.toContain('Failed');
        });

        it('writes the status word in plain ink for a plain success, never a bare dot before the separator', () => {
            const html = renderHeader({ jobs: [job({ taskWallClockMs: 1_800_000 })] });
            const line = statusLine(html);
            expect(line.markup).not.toContain('visually-hidden');
            expect(line.markup).toContain('<span>Succeeded</span>');
            expect(line.markup).not.toContain('is-failed');
            expect(line.text).toBe('Succeeded · 30m');
        });

        it('keeps the duration out of the live region, so a tick announces nothing', () => {
            const html = renderHeader({ jobs: [job({ taskWallClockMs: 1_800_000 })] });
            const live = html.slice(html.indexOf('<span aria-live="polite">'), html.indexOf('</span></span>') + 14);
            expect(live).not.toContain('30m');
        });

        it('a queued task never wears the failed wording, whatever its earlier gates said', () => {
            const html = renderHeader({
                jobs: [job({ status: 'queued', finishedAt: null, exitCode: null, gates: [failedGate('lint')] })],
            });
            expect(statusLine(html).text).toMatch(/^Queued/);
        });
    });

    it('preserves Stop run while waiting, and says the board waits for review', () => {
        const html = renderHeader({
            jobs: [
                job({
                    status: 'queued',
                    waitReason: 'review',
                    exitCode: null,
                    finishedAt: null,
                    startedAt: null,
                    output: null,
                }),
            ],
        });
        expect(html).toContain('>Stop run<');
        expect(html).toContain('is waiting for review — no executor is occupied while it waits.');
        // No help sentence under the actions: the controls tile is buttons only.
        expect(html).not.toMatch(/cancels remaining automation/i);
    });

    it('says Stopping while the stop request itself is in flight, and cannot be re-clicked', () => {
        const task = job({ status: 'running', exitCode: null, finishedAt: null, startedAt: null, output: null });
        const html = renderHeader({ jobs: [task], stoppingId: task.id });
        expect(html).toContain('Stopping…');
        expect(html).not.toContain('>Stop run<');
        const LOOKBEHIND_CHARS = 300;
        const stop = html.slice(html.indexOf('Stopping…') - LOOKBEHIND_CHARS, html.indexOf('Stopping…'));
        expect(stop).toContain('disabled');
    });
});

describe('the path up', () => {
    const below = () => job({ orchestratorRootJobId: '22222222-2222-4222-8222-222222222222' });
    const render = (above: { taskId: string; title: string }[] | undefined) =>
        renderToStaticMarkup(
            <MemoryRouter>
                <TaskHeader jobs={[below()]} above={above} />
            </MemoryRouter>
        );

    it('links every task above, top first; without the tree the parent’s link stays', () => {
        const html = render([
            { taskId: '33333333-3333-4333-8333-333333333333', title: 'Top task' },
            { taskId: '22222222-2222-4222-8222-222222222222', title: 'Middle task' },
        ]);
        expect(html).toMatch(
            /<nav class="task-path" aria-label="Started by">Started by <span><a [^>]*href="\/tasks\/3333[^"]*"[^>]*>Top task<\/a><\/span><span><span aria-hidden="true"> › <\/span><a [^>]*href="\/tasks\/2222[^"]*"[^>]*>Middle task<\/a><\/span><\/nav>/
        );
        // The way up is one line of its own, not part of the id line.
        expect(html).not.toContain('Started by task');
        // Guard: loading and failed reads keep today's link, so there is always a way up.
        for (const without of [undefined, []]) {
            const plain = render(without);
            expect(plain).toContain('Started by task');
            expect(plain).toContain('href="/tasks/22222222-2222-4222-8222-222222222222"');
            expect(plain).not.toContain('aria-label="Started by"');
        }
    });
});

describe('a task that waits for tasks', () => {
    const WAIT = {
        waitId: 'w1',
        requestId: 'r1',
        answered: 0,
        expected: 2,
        mode: 'all' as const,
        deadlineAt: '2026-09-01T13:00:00.000Z',
    };
    const waiting = () => job({ status: 'succeeded', waitingFor: [WAIT] });

    it('offers Stop task as its primary, not Mark done, and says Waiting for tasks', () => {
        const html = renderHeader({ jobs: [waiting()] });
        expect(html).toContain('>Stop task<');
        expect(html).toContain('chat-stop');
        expect(html).toContain('Waiting for tasks');
        expect(html).not.toContain('>Stop run<');
        expect(html).not.toContain('>Mark done<');
        expect(html).not.toContain('Ask for another pass');
        expect(renderHeader({ jobs: [waiting()], stoppingId: waiting().id })).toContain('Stopping…');
    });

    it('needs no other pass, whatever its last run says', () => {
        expect(needsAnotherPass({ ...job({ status: 'failed' }), waitingFor: [WAIT] })).toBe(false);
        expect(primaryAction({ ...job({ status: 'failed' }), waitingFor: [WAIT] }, null, 'eligible')).toBe('stop');
    });

    it('shows how long it has waited, from the end of its last run, and nothing when that is not known', () => {
        const ended = { ...waiting(), finishedAt: '2026-09-01T12:00:00.000Z', taskWallClockMs: 60_000 };
        const at = new Date('2026-09-01T13:12:00.000Z');
        expect(taskClock(ended, at)).toEqual({ text: '1.2h', title: 'Waiting since its last run ended' });
        expect(taskClock({ ...ended, finishedAt: null }, at)).toBeNull();
        const html = renderHeader({ jobs: [{ ...ended, finishedAt: null }] });
        expect(html).toContain('Waiting for tasks');
        expect(html).not.toContain('task-clock');
        expect(html).not.toContain('<span aria-hidden="true"> · </span>');
    });

    // guards: pass before the change.
    it('a task that does not wait keeps its wall clock, a dash where nothing was banked', () => {
        expect(taskClock(job({ status: 'succeeded', taskWallClockMs: null }))).toEqual({
            text: '—',
            title: 'Wall clock',
        });
        expect(taskClock(job({ status: 'succeeded', taskWallClockMs: 1_800_000 }))?.text).toBe('30m');
    });

    it('a running task that already registered a wait says Running and keeps its running clock', () => {
        const running = job({
            status: 'running',
            waitingFor: [WAIT],
            startedAt: '2026-09-01T12:00:00.000Z',
            finishedAt: null,
            taskWallClockMs: null,
        });
        const now = new Date('2026-09-01T12:30:00.000Z');
        expect(taskClock(running, now)).toEqual(taskClock({ ...running, waitingFor: [] }, now));
        expect(taskClock(running, now)?.text).toBe('30m');
        const html = renderHeader({ jobs: [running] });
        expect(html).toContain('Running');
        expect(html).not.toContain('Waiting for tasks');
    });

    it('an ended task with no wait keeps its own primary', () => {
        expect(primaryAction(job({ status: 'succeeded', waitingFor: [] }), null, 'eligible')).toBe('mark-done');
        expect(primaryAction(job({ status: 'succeeded' }), null, 'eligible')).toBe('mark-done');
        expect(primaryAction({ ...waiting(), doneAt: '2026-09-01T13:00:00.000Z' }, null, 'eligible')).toBe('none');
    });
});

describe('the task page header — Mark done, overflow and meta', () => {
    it('labels an in-flight Mark done and disables it', () => {
        const task = job();
        const html = renderHeader({ jobs: [task], doneId: task.id });
        expect(html).toContain('Marking done…');
        expect(html).not.toContain('>Mark done<');
        const LOOKBEHIND_CHARS = 300;
        const done = html.slice(html.indexOf('Marking done…') - LOOKBEHIND_CHARS, html.indexOf('Marking done…'));
        expect(done).toContain('disabled');
    });

    it('shows closure attribution as status text, never a disabled control', () => {
        const author = { id: 'a', login: 'octocat', name: null, avatarUrl: null };
        const attributed = renderHeader({ jobs: [job({ doneAt: '2026-09-01T13:00:00.000Z', doneBy: author })] });
        expect(attributed).toContain('Closed by octocat · <time dateTime="2026-09-01T13:00:00.000Z"');
        expect(attributed).not.toContain('disabled');

        // No actor recorded — pre-accounts row — still says the closure out loud.
        const plain = renderHeader({ jobs: [job({ doneAt: '2026-09-01T13:00:00.000Z' })] });
        expect(plain).toContain('Closed · <time dateTime="2026-09-01T13:00:00.000Z"');
        expect(plain).not.toContain('disabled');
        expect(plain).not.toContain('>Mark done<');
    });

    it('keeps More task actions while a member of the thread is running: Archive stops it first', () => {
        const moving = { exitCode: null, finishedAt: null, startedAt: null, output: null };
        expect(renderHeader({ jobs: [job({ status: 'running', ...moving })] })).toContain('More task actions');

        // A follow-up still going: the one menu still holds Archive for the whole thread.
        const root = job({ status: 'stopped' });
        const child = {
            ...job({ status: 'running', ...moving }),
            id: '44444444-4444-4444-8444-444444444444',
            followUpTo: root.id,
            rootJobId: root.id,
        };
        expect(renderHeader({ jobs: [root, child] }).match(/More task actions/g)).toHaveLength(1);
    });

    it('renders the actions on the newest run only — history runs grow none', () => {
        const root = job({ command: 'first command' });
        const child = {
            ...job({ command: 'second command', status: 'stopped' }),
            id: '44444444-4444-4444-8444-444444444444',
            followUpTo: root.id,
            rootJobId: root.id,
        };
        const html = renderHeader({ jobs: [root, child] });
        expect(html.match(/>Mark done</g)).toHaveLength(1);
        expect(html.match(/More task actions/g)).toHaveLength(1);
        expect(html).not.toContain('>Stop run<');
    });

    it('renders no empty action wrapper in any state', () => {
        for (const status of ['queued', 'running', 'succeeded', 'failed', 'dead', 'stopped'] as const) {
            const html = renderHeader({ jobs: [job({ status })] });
            expect(html, status).not.toContain('<div class="task-actions"></div>');
        }
    });

    it('shows the overall wall clock in the meta, and a dash where nothing is measurable', () => {
        const timed = renderHeader({ jobs: [job({ taskWallClockMs: 5_400_000 })] });
        expect(timed).toContain('1.5h');

        const untimed = renderHeader({ jobs: [job()] });
        expect(untimed).toContain('—');
    });

    it('shows the live activity line in the meta while the newest run is going', () => {
        // Same line the sidebar's "Task" row and the sidenav read — page level now.
        const runtime = {
            cpuPercent: 12,
            memUsedMb: 300,
            memPercent: null,
            activity: '→ Bash npm test',
            sampledAt: '2026-09-01T12:02:00.000Z',
        };
        const html = renderHeader({ jobs: [job({ status: 'running', runtime })] });
        expect(html).toContain('task-summary');
        expect(html).toContain('→ Bash npm test');

        // Not on a task whose newest run is not going.
        const quiet = renderHeader({ jobs: [job()] });
        expect(quiet).not.toContain('task-summary');
    });

    it('never emits a placeholder value', () => {
        const html = renderHeader({
            jobs: [job({ taskWallClockMs: null, output: null, exitCode: null, finishedAt: null, startedAt: null })],
        });
        expectNoPlaceholder(html);
    });
});

describe('the task page header — the action matrix (plan §3.2)', () => {
    /** The action matrix: stoppable = queued/running, done = the one primary, closed = text. */
    const me = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', login: 'me', name: null, avatarUrl: null };
    const other = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', login: 'kim', name: null, avatarUrl: null };
    const viewer = { loading: false, id: me.id, admin: false };
    const someoneElse = { loading: false, id: 'someone-else', admin: false };
    const stranger = { loading: false, id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', admin: false };
    const moving = { exitCode: null, finishedAt: null, output: null };
    const unstarted = { ...moving, startedAt: null };
    const wait = { waitReason: 'review', waitingSince: '2026-09-01T12:30:00.000Z' };
    const failedGate = [{ name: 'lint', status: 'failed' as const, exitCode: 1, output: 'nope' }];
    const doneAt = '2026-09-01T13:00:00.000Z';
    // The controls tile carries no help sentence any more; the copy below must stay gone.
    const MARK_DONE_COPY = 'Closes this task in Bellows. Does not merge or close the pull request.';
    const PARKED_COPY = 'is waiting for review — no executor is occupied while it waits.';
    const STOPPING_BUTTON =
        '<button type="button" class="chat-resume chat-stop" disabled="" aria-busy="true">Stopping…</button>';
    /** The primary button's markup: the one `class="primary"` button in the row. */
    const primaryOf = (html: string) => html.match(/<button type="button" class="primary"[^>]*>([^<]*)</)?.[1] ?? null;

    type Row = {
        label: string;
        args: Parameters<typeof renderHeader>[0];
        /** The one primary button's label; `null` = no primary; absent = not asserted. */
        primary?: string | null;
        has?: string[];
        lacks?: string[];
        /**
         * More task actions present (true) or hidden (false). Present also pins that Archive lives
         * only in the client-rendered menu and that the overflow trigger is never the primary.
         */
        more?: boolean;
    };

    const rows: Row[] = [
        // The board accepts queued stops, not just a moving run.
        ...(['queued', 'running'] as const).map((status) => ({
            label: `${status}: offers Stop run`,
            args: { jobs: [job({ status, ...unstarted })] },
            has: ['>Stop run<', 'chat-stop'],
        })),
        ...(['succeeded', 'failed', 'dead', 'stopped'] as const).map((status) => ({
            label: `${status}: no Stop run and no Stopping`,
            args: { jobs: [job({ status })] },
            lacks: ['>Stop run<', 'Stopping…'],
        })),
        {
            // The board settles the stop at the worker's next heartbeat: pending is not terminal,
            // so the pending state is a disabled, busy control. Archive stays on offer: it stops first.
            label: 'stop requested, not yet parked: Stopping, not Stop run, and More still holds Archive',
            args: {
                jobs: [job({ status: 'running', cancelRequestedAt: '2026-09-01T12:01:00.000Z', ...unstarted })],
            },
            has: ['Stopping…'],
            lacks: ['>Stop run<'],
            more: true,
        },
        {
            label: 'open task: Mark done is the one primary',
            args: { jobs: [job()] },
            primary: 'Mark done',
            has: ['>Mark done<'],
        },
        // Failed, dead and stopped are open too until somebody closes them; a failure the viewer
        // cannot follow up (another member's) offers Mark done as its primary.
        ...(['failed', 'dead', 'stopped'] as const).map((status) => ({
            label: `${status}, another member's: Mark done`,
            args: { jobs: [job({ status })], viewer: someoneElse },
            has: ['>Mark done<'],
        })),
        { label: 'done: no Mark done', args: { jobs: [job({ doneAt })] }, lacks: ['>Mark done<'] },
        {
            // Done is unrelated to sessions and stays available for a run without one.
            label: 'sessionless: Mark done',
            args: { jobs: [job({ sessionId: null })] },
            has: ['>Mark done<'],
        },
        ...(['queued', 'succeeded', 'failed', 'dead', 'stopped'] as const).map((status) => ({
            label: `${status}: Archive task behind More task actions`,
            args: { jobs: [job({ status })] },
            more: true,
        })),
        {
            label: 'queued: Stop run, with Archive in More and no Mark done',
            args: { jobs: [job({ status: 'queued', startedAt: null, ...moving })], viewer },
            primary: null,
            has: ['>Stop run<'],
            more: true,
        },
        {
            label: 'running: Stop run, and Archive in More, which stops it first',
            args: { jobs: [job({ status: 'running', ...moving })], viewer },
            has: ['>Stop run<'],
            more: true,
        },
        {
            label: 'running with a stop requested: one disabled, busy Stopping… button',
            args: {
                jobs: [job({ status: 'running', cancelRequestedAt: '2026-09-01T12:01:00.000Z', ...moving })],
                viewer,
            },
            has: [STOPPING_BUTTON],
            lacks: ['>Stop run<'],
            more: true,
        },
        // A failure parked on its review wait is the wait's to settle — no Ask for another pass.
        ...(['succeeded', 'failed'] as const).map((status) => ({
            label: `${status} with an open wait: Mark done and the parked copy, never Stop run`,
            args: { jobs: [job({ status, author: me, ...wait })], viewer },
            primary: 'Mark done',
            has: [PARKED_COPY],
            lacks: ['>Stop run<'],
            more: true,
        })),
        ...[
            ['failed', job({ status: 'failed', author: me })],
            ['dead', job({ status: 'dead', author: me })],
            ['verification failed', job({ author: me, gates: failedGate })],
            ['failed and sessionless', job({ status: 'failed', author: me, sessionId: null })],
        ].map(([what, latest]) => ({
            label: `${what as string}, and eligible: Ask for another pass, Mark done moves to More`,
            args: { jobs: [latest as ReturnType<typeof job>], viewer },
            primary: 'Ask for another pass',
            lacks: [MARK_DONE_COPY],
            more: true,
        })),
        {
            label: 'failed and not eligible, another member: Mark done',
            args: { jobs: [job({ status: 'failed', author: other })], viewer },
            primary: 'Mark done',
            lacks: ['Ask for another pass'],
        },
        {
            label: 'failed and not eligible, a session still loading: Mark done',
            args: { jobs: [job({ status: 'failed', author: me })], viewer: { loading: true, id: null, admin: false } },
            primary: 'Mark done',
            lacks: ['Ask for another pass'],
        },
        {
            label: 'stopped: Mark done',
            args: { jobs: [job({ status: 'stopped', author: me })], viewer },
            primary: 'Mark done',
        },
        {
            label: 'done, whatever the wait: no primary, the closure, and Archive in More',
            args: { jobs: [job({ status: 'failed', author: me, doneAt, doneBy: me, ...wait })], viewer },
            primary: null,
            has: ['Closed by me'],
            lacks: [PARKED_COPY],
            more: true,
        },
        // Stop, Mark done and Archive carry no author restriction.
        {
            label: "a stranger on another member's running task: Stop run",
            args: { jobs: [job({ status: 'running', author: other, ...moving })], viewer: stranger },
            has: ['>Stop run<'],
        },
        {
            label: "a stranger on another member's open task: Mark done, and Archive in More",
            args: { jobs: [job({ author: other })], viewer: stranger },
            primary: 'Mark done',
            more: true,
        },
    ];

    it.each(rows.map((row) => [row.label, row] as const))(
        '%s',
        (_label, { args, primary, has = [], lacks = [], more }) => {
            const html = renderHeader(args);
            if (primary !== undefined) expect(primaryOf(html)).toBe(primary);
            for (const text of has) expect(html).toContain(text);
            for (const text of lacks) expect(html).not.toContain(text);
            if (more === false) expect(html).not.toContain('More task actions');
            if (more === true) {
                expect(html).toContain('More task actions');
                // The archive item lives in the anchored menu, which only the client renders;
                // the server-rendered action row must carry no Archive control of its own, and
                // nothing deletes a task any more.
                expect(html).not.toContain('>Archive task<');
                expect(html).not.toContain('>Unarchive task<');
                expect(html).not.toContain('>Remove task<');
                // The overflow trigger is a secondary control — the page's one primary is Mark done.
                const at = html.indexOf('More task actions');
                expect(html.slice(html.lastIndexOf('<button', at), at)).not.toContain('primary');
            }
        }
    );

    it('succeeded with no wait: Mark done, with no help sentence beside it', () => {
        const html = renderHeader({ jobs: [job({ author: me })], viewer });
        expect(primaryOf(html)).toBe('Mark done');
        expect(html).not.toContain(MARK_DONE_COPY);
        expect(html).not.toContain(PARKED_COPY);
        expect(html).not.toContain('aria-describedby');
    });
});

describe('the task page header — the display title', () => {
    const LONG = 'word '.repeat(300).trim();
    const h1Of = (html: string) => /<h1([^>]*)>([^<]*)<\/h1>/.exec(html)!;
    const decode = (text: string) =>
        text
            .replace(/&quot;/g, '"')
            .replace(/&#x27;/g, "'")
            .replace(/&amp;/g, '&');

    it('is the stored title when present, never the full command', () => {
        const stored = { title: 'Fix the login crash', titleOrigin: 'agent' as const, titleRevision: 2 };
        const html = renderHeader({ jobs: [job({ ...stored, command: LONG })] });
        expect(h1Of(html)[2]).toBe('Fix the login crash');
        expect(html).not.toContain(LONG);
    });

    it('is the capped fallback while no title is stored, never the full command', () => {
        const html = renderHeader({ jobs: [job({ command: LONG })] });
        const text = decode(h1Of(html)[2]!);
        expect([...text].length).toBeLessThanOrEqual(81);
        expect(text.endsWith('…')).toBe(true);
        expect(html).not.toContain(LONG);
    });

    it('carries the full display title in title= and a one-line class for the clamp', () => {
        const stored = { title: 'Fix the login crash', titleOrigin: 'user' as const, titleRevision: 1 };
        const attrs = h1Of(renderHeader({ jobs: [job(stored)] }))[1]!;
        expect(attrs).toContain('title="Fix the login crash"');
        expect(attrs).toContain('class="task-heading"');
    });

    it('names an empty prompt Task #<short id>', () => {
        const html = renderHeader({ jobs: [job({ command: '   \n ' })] });
        expect(h1Of(html)[2]).toBe('Task #11111111');
    });

    it('keeps More task actions for every viewer: Archive is not author-gated, Rename is', () => {
        const author = { id: 'author-1', login: 'octocat', name: null, avatarUrl: null };
        // The menu portals its items, so a static render only shows the trigger: it is there for the
        // author, an admin and a stranger alike, because Archive is offered to all of them.
        const jobs = [job({ author, status: 'running', finishedAt: null, exitCode: null })];
        const viewer = (id: string | null, admin: boolean) => ({ loading: false, id, admin });
        for (const who of [viewer('author-1', false), viewer('someone-else', true), viewer('someone-else', false)]) {
            expect(renderHeader({ jobs, viewer: who })).toContain('More task actions');
        }
        expect(renderHeader({ jobs, viewer: { loading: true, id: null, admin: false } })).toContain(
            'More task actions'
        );
    });

    it('says an archived task is archived, by whom, and that follow-up waits for Unarchive', () => {
        const archivedBy = { id: 'author-1', login: 'octocat', name: null, avatarUrl: null };
        const html = renderHeader({
            jobs: [job({ status: 'succeeded', archivedAt: '2026-09-01T14:00:00.000Z', archivedBy })],
        });
        expect(html).toContain('Archived');
        expect(html).toContain('by octocat');
        expect(html).toContain('Unarchive it to follow it');
        expect(renderHeader({ jobs: [job({ status: 'succeeded' })] })).not.toContain('Unarchive it');
    });
});

describe('TaskArchiveDialog', () => {
    /**
     * The archive confirmation is a Headless UI Dialog, so it portals, and a static render does not
     * render portals. The in-dialog contracts (initial focus, Escape,
     * backdrop, focus restoration, the live error) are a real browser's to assert —
     * e2e/task-detail.spec.ts owns them. What a static render CAN hold is the copy the dialog
     * renders: the helpers below are the component's source of truth, exported pure.
     */
    it('names the task in the title \u2014 the root command\u2019s first line, whatever the prose', () => {
        // The dialog names the task as the page's h1 does: `taskTitleText` (first line, or a stored title).
        const named = (command: string) =>
            archiveDialogTitle(taskTitleText({ id: 'x', command, title: null, titleOrigin: null }));
        expect(named('fix the flaky login test')).toBe('Archive \u201Cfix the flaky login test\u201D?');
        expect(named('first line\nsecond line')).toBe('Archive \u201Cfirst line\u201D?');
    });

    it('says nothing is deleted and that Unarchive undoes it', () => {
        const body = archiveDialogBody(false);
        expect(body).toContain('leaves the task list');
        expect(body).toContain('stay readable under Archived');
        expect(body).toContain('Unarchive brings it back');
        expect(body).not.toMatch(/delet|cannot be undone|stopped first/);
    });

    it('says what comes back with it, and that no run starts again', () => {
        const body = archiveDialogBody(false);
        expect(body).toContain('with the tasks archived with it');
        expect(body).toContain('no run starts again');
    });

    it('says how many tasks go with it: a number, none, and not known', () => {
        expect(archivePreviewSentence({ below: 7, running: 2 })).toBe(
            '7 tasks it started are archived too, 2 of them are running and will be stopped.'
        );
        expect(archivePreviewSentence({ below: 1, running: 0 })).toBe('1 task it started is archived too.');
        expect(archivePreviewSentence({ below: 0, running: 0 })).toBe('No task it started is archived with it.');
        // While it loads, and when the read failed, the tasks below still go and the number is said to be unknown.
        for (const unread of ['loading', 'unknown'] as const) {
            expect(archivePreviewSentence(unread)).toBe(
                'The tasks it started are archived too, and their number is not known.'
            );
        }
    });

    it('warns that a running task is stopped first, and only then', () => {
        expect(archiveDialogBody(true)).toContain('The running task is stopped first.');
        expect(archiveDialogBody(false)).not.toContain('stopped first');
    });
});

describe('the archive flow', () => {
    /** The `window.confirm` path is the thing this dialog replaces — it must be gone outright. */
    it('carries no window.confirm anywhere in the task actions', () => {
        const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
        expect(read('../src/pages/TaskDetailPage.tsx')).not.toContain('window.confirm');
        expect(read('../src/panels/TaskHeader.tsx')).not.toContain('window.confirm');
    });
});

describe('the task page header — agent provenance', () => {
    const text = (html: string) => html.replace(/<[^>]+>/g, '');
    const agent: JobAgent = {
        id: 'a1',
        name: 'Triage',
        invocationId: 'i1',
        source: 'github_action',
        sourceRef: null,
        replyTarget: { github_pr: 'acme/web#7' },
    };

    it('says which agent started the task and links its source', () => {
        const html = renderHeader({ jobs: [job({ agent })] });
        expect(text(html)).toContain('Agent Triage via GitHub Action');
        expect(html).toContain('href="/settings/agents/a1"');
        expect(html).toContain('href="https://github.com/acme/web/pull/7"');
    });

    it('names a dashboard run without a source link', () => {
        const html = renderHeader({ jobs: [job({ agent: { ...agent, source: 'ui', replyTarget: null } })] });
        expect(text(html)).toContain('Agent Triage via Dashboard');
        expect(html).not.toContain('href="https://');
    });

    it('shows no agent line for a task no agent started', () => {
        for (const html of [renderHeader({ jobs: [job({ agent: null })] }), renderHeader({ jobs: [job()] })]) {
            expect(html).not.toContain('/settings/agents/');
        }
    });
});

describe('the task page header — the task that started this one', () => {
    const text = (html: string) => html.replace(/<[^>]+>/g, '');
    const parent = '0f1e2d3c-0000-4000-8000-000000000000';

    it('names the task that started this one and links to it', () => {
        const html = renderHeader({ jobs: [job({ orchestratorRootJobId: parent })] });
        expect(text(html)).toContain('Started by task #0f1e2d3c');
        expect(html).toContain(`href="/tasks/${parent}"`);
    });

    it('shows no parent segment on a task a person started', () => {
        expect(text(renderHeader({ jobs: [job({ orchestratorRootJobId: null })] }))).not.toContain('Started by task');
    });
});

describe('the task page header — the subagent', () => {
    it('names the subagent a task works as', () => {
        const subagent = {
            name: 'reviewer',
            source: 'repo',
            path: '.opencode/agents/reviewer.md',
            revision: '0f1e2d3c4b5a',
            description: null,
            model: null,
        } as const;
        const html = renderHeader({ jobs: [job({ subagent })] });
        expect(html.replace(/<[^>]+>/g, '')).toContain('Subagent reviewer');
        expect(html).toContain('title=".opencode/agents/reviewer.md at 0f1e2d3c"');
        const ofOrganization = { ...subagent, source: 'org', path: null, revision: 'v3' } as const;
        expect(renderHeader({ jobs: [job({ subagent: ofOrganization })] })).toContain('title="Organization, v3"');
        expect(renderHeader({ jobs: [job({ subagent: null })] })).not.toContain('Subagent');
    });
});
