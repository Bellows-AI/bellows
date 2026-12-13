import { describe, expect, it } from 'vitest';
import { isTerminal, type Job, type JobAgent, type RuntimeVitals } from '../src/api/useJobs.js';
import { runDuration, taskTime, wallClock } from '../src/format.js';
import {
    inClosePhase,
    closureOf,
    endedOnQuestion,
    FAILURE_KIND_LABEL,
    followUpEligibility,
    gateCounts,
    gateStatusLabel,
    issueUrl,
    newestTerminalExit,
    prNumber,
    publicationForRun,
    threadContextTokens,
    threadCostUsd,
    threadIssue,
    threadInterruptions,
    threadSetupMs,
    threadPublish,
} from '../src/task-outcome.js';
import { primaryAction } from '../src/panels/TaskHeader.js';
import { job, question } from './tasks-fixtures.js';

describe('endedOnQuestion (issue #226)', () => {
    it('is true for a settled run whose summary ends with a question mark, trailing whitespace included', () => {
        expect(endedOnQuestion(job({ summary: 'Which one should I use: Red or Blue?' }))).toBe(true);
        expect(endedOnQuestion(job({ summary: 'Red or Blue?  \n' }))).toBe(true);
    });

    it('is false when the summary does not end with a question mark, or there is none', () => {
        expect(endedOnQuestion(job({ summary: 'Which one? I picked Red.' }))).toBe(false);
        expect(endedOnQuestion(job({ summary: null }))).toBe(false);
    });

    it('is false while the run can still move', () => {
        expect(endedOnQuestion(job({ status: 'running', summary: 'Red or Blue?' }))).toBe(false);
    });

    it('is false when the run asked a question the channel handled', () => {
        for (const status of ['pending', 'answered'] as const) {
            expect(endedOnQuestion(job({ summary: 'Red or Blue?', questions: [question({ status })] })), status).toBe(
                false
            );
        }
        expect(endedOnQuestion(job({ summary: 'Red or Blue?', questions: [question({ status: 'expired' })] }))).toBe(
            true
        );
    });
});

describe('FAILURE_KIND_LABEL (issue #339)', () => {
    // The badge's one glance: the structured kind in the reader's words, every kind named.
    it('names all seven kinds', () => {
        expect(FAILURE_KIND_LABEL.timeout).toBe('timed out');
        expect(FAILURE_KIND_LABEL.cache_lost).toBe('cache lost');
        expect(FAILURE_KIND_LABEL.blocked).toBe('blocked');
        expect(FAILURE_KIND_LABEL.gate).toBe('gate failed');
        expect(FAILURE_KIND_LABEL.publish).toBe('publish failed');
        expect(FAILURE_KIND_LABEL.helper).toBe('helper failed');
        expect(FAILURE_KIND_LABEL.runner_error).toBe('runner error');
        expect(FAILURE_KIND_LABEL.checkpoint_unrestorable).toBe('checkpoint unrestorable');
        expect(FAILURE_KIND_LABEL.attachment_unavailable).toBe('attachment unavailable');
        expect(FAILURE_KIND_LABEL.skill_unavailable).toBe('skill unavailable');
        expect(FAILURE_KIND_LABEL.services).toBe('service failed');
    });
});

describe('isTerminal', () => {
    // This is what stops the detail poll: a finished job is never going to grow an output.
    it('is true for every status a worker or the board has finished with', () => {
        for (const status of ['succeeded', 'failed', 'dead', 'stopped'] as const) {
            expect(isTerminal(status), status).toBe(true);
        }
    });

    it('is false while the task can still move', () => {
        for (const status of ['queued', 'running'] as const) {
            expect(isTerminal(status), status).toBe(false);
        }
    });
});

describe('taskTime', () => {
    // A chat's stamp carries the time of day; the date is there to disambiguate older threads.
    it('renders the UTC date and clock, and a dash for anything absent or unparseable', () => {
        expect(taskTime('2026-09-01T12:04:00.000Z')).toBe('2026-09-01 12:04');
        expect(taskTime(null)).toBe('—');
        expect(taskTime('not a date')).toBe('—');
    });
});

describe('runDuration', () => {
    // The sidebar's "running time": the newest attempt's clock. Pure — the caller decides what
    // "now" is, so the tests pin spans instead of sleeping.
    it('renders the span of a finished run at minute granularity', () => {
        expect(runDuration('2026-09-01T12:00:01.000Z', '2026-09-01T12:04:00.000Z')).toBe('4m');
    });

    it('renders a live run up to the now it is handed', () => {
        expect(runDuration('2026-09-01T12:00:00.000Z', null, new Date('2026-09-01T12:30:00.000Z'))).toBe('30m');
    });

    it('renders a dash before the run starts, and for absent or nonsense stamps', () => {
        expect(runDuration(null, null)).toBe('—');
        expect(runDuration('not a date', null)).toBe('—');
        expect(runDuration('2026-09-01T12:04:00.000Z', '2026-09-01T12:00:00.000Z')).toBe('—');
    });
});

describe('wallClock', () => {
    // The task head's clock: everything the board has banked for the task so far, plus the head
    // run's live in-flight segment while it is going. Pure — the caller decides what "now" is.
    it('renders the persisted total', () => {
        const ONE_HOUR_MS = 3_600_000;
        const THIRTY_MINUTES_MS = 1_800_000;
        expect(wallClock(ONE_HOUR_MS, null)).toBe('1h');
        expect(wallClock(THIRTY_MINUTES_MS, null)).toBe('30m');
    });

    it('renders a dash where nothing has been banked and nothing is going', () => {
        expect(wallClock(null, null)).toBe('—');
    });

    /** A live run started at `startedAt`, with its questions' wait windows (`[asked, answered]`). */
    const live = (startedAt: string, waits: [string, string | null][] = []) => ({
        startedAt,
        questions: waits.map(([askedAt, answeredAt]) => ({ askedAt, answeredAt })),
    });
    const at = (hhmm: string) => `2026-09-01T${hhmm}:00.000Z`;

    it('adds the live run to the banked total, and ticks a live run alone', () => {
        const TEN_MINUTES_MS = 600_000;
        expect(wallClock(TEN_MINUTES_MS, live(at('12:00')), new Date(at('12:05')))).toBe('15m');
        expect(wallClock(null, live(at('12:00')), new Date(at('12:30')))).toBe('30m');
    });

    it('a finished run adds nothing, and a nonsense or future start is ignored rather than negative', () => {
        const TEN_MINUTES_MS = 600_000;
        expect(wallClock(TEN_MINUTES_MS, null)).toBe('10m');
        expect(wallClock(TEN_MINUTES_MS, live('not a date'))).toBe('10m');
        expect(wallClock(null, live(at('12:00')), new Date(at('11:00')))).toBe('—');
    });

    // Issue 738: time spent waiting for an answer is not wall clock.
    it('excludes an answered wait: 2m run, 10m waiting, 3m run reads 5m', () => {
        expect(wallClock(null, live(at('12:00'), [[at('12:02'), at('12:12')]]), new Date(at('12:15')))).toBe('5m');
    });

    it('a pending question stops the clock until it is answered', () => {
        expect(wallClock(null, live(at('12:00'), [[at('12:02'), null]]), new Date(at('12:12')))).toBe('2m');
    });

    it('excludes every question cycle, and counts overlapping questions once', () => {
        const cycles: [string, string | null][] = [
            [at('12:02'), at('12:05')],
            [at('12:07'), at('12:11')],
        ];
        expect(wallClock(null, live(at('12:00'), cycles), new Date(at('12:15')))).toBe('8m');
        const overlapping: [string, string | null][] = [
            [at('12:03'), at('12:09')],
            [at('12:05'), at('12:11')],
        ];
        expect(wallClock(null, live(at('12:00'), overlapping), new Date(at('12:15')))).toBe('7m');
    });

    it("ignores an earlier attempt's questions", () => {
        const TEN_MINUTES_MS = 600_000;
        // Asked before this attempt started and never answered: a closed question, not a wait.
        expect(wallClock(TEN_MINUTES_MS, live(at('12:00'), [[at('11:50'), null]]), new Date(at('12:05')))).toBe('15m');
    });
});

describe('thread derivations', () => {
    const base = job();
    const withCommand = (command: string, over: Partial<Job> = {}): Job => ({ ...base, command, ...over });
    /** A follow-up of `base`: the chain array is oldest first, so this is the newest run. */
    const followUp = (command: string, over: Partial<Job> = {}): Job => ({
        ...base,
        command,
        id: '44444444-4444-4444-8444-444444444444',
        followUpTo: base.id,
        rootJobId: base.id,
        ...over,
    });

    describe('threadIssue', () => {
        // The driver's publishPlan reads the same reference out of the command to name the branch
        // and close the issue from the PR — the sidebar shows the reader what the task is about.
        const ISSUE_NUMBER = 44;
        const FIX_COMMAND_NUMBER = 100;
        const NEWEST_ISSUE_NUMBER = 9;

        it('parses an issues/ URL and a bare #number', () => {
            expect(threadIssue([withCommand('fix https://github.com/o/r/issues/44 please')])).toBe(ISSUE_NUMBER);
            expect(threadIssue([withCommand('fix #44 please')])).toBe(ISSUE_NUMBER);
        });

        it('parses the /fix command forms — bare number, #number, and a full url after /fix', () => {
            expect(threadIssue([withCommand('/fix 100')])).toBe(FIX_COMMAND_NUMBER);
            expect(threadIssue([withCommand('/fix #44')])).toBe(ISSUE_NUMBER);
            expect(threadIssue([withCommand('/fix https://github.com/o/r/issues/44')])).toBe(ISSUE_NUMBER);
        });

        it('does not read an issue from a command that merely looks like /fix', () => {
            expect(threadIssue([withCommand('/fix-a 100')])).toBeNull();
        });

        it('prefers the /fix target over an incidental #mention', () => {
            expect(threadIssue([withCommand('/fix 44 but really #9')])).toBe(ISSUE_NUMBER);
        });

        it('rejects lookalike and impossible issue numbers', () => {
            expect(threadIssue([withCommand('/fix 44oops')])).toBeNull();
            expect(threadIssue([withCommand('see #44oops')])).toBeNull();
            expect(threadIssue([withCommand('/fix 0')])).toBeNull();
            expect(threadIssue([withCommand('/fix 99999999999999999999')])).toBeNull();
            expect(threadIssue([withCommand('fix #44.')])).toBe(ISSUE_NUMBER);
        });

        it('prefers the issues/ form over a bare #, like the driver does', () => {
            expect(threadIssue([withCommand('see #7, from issues/44')])).toBe(ISSUE_NUMBER);
        });

        it('reads the newest run first — the thread is one conversation', () => {
            expect(threadIssue([withCommand('fix #44'), followUp('also mentions #9')])).toBe(NEWEST_ISSUE_NUMBER);
        });

        it('answers null when no command names one', () => {
            expect(threadIssue([withCommand('tighten the retry logic')])).toBeNull();
        });
    });

    describe('threadPublish', () => {
        // The driver appends one line to the output when it publishes — the only place the board
        // carries a PR. The sidebar reads it; a structured field would be a follow-up.
        it('parses the published line into the branch and the PR url', () => {
            expect(
                threadPublish([
                    withCommand('x', { output: 'done\n[driver] published fix/44 — https://github.com/o/r/pull/9' }),
                ])
            ).toEqual({ branch: 'fix/44', url: 'https://github.com/o/r/pull/9' });
        });

        it('carries a null url when the publish pushed a branch without a PR', () => {
            expect(threadPublish([withCommand('x', { output: '[driver] published task/20260910' })])).toEqual({
                branch: 'task/20260910',
                url: null,
            });
        });

        it('reads the newest output first', () => {
            const root = withCommand('x', { output: '[driver] published fix/1 — https://github.com/o/r/pull/1' });
            expect(
                threadPublish([
                    root,
                    followUp('y', { output: '[driver] published fix/2 — https://github.com/o/r/pull/2' }),
                ])?.url
            ).toBe('https://github.com/o/r/pull/2');
        });

        it('answers null when nothing was published', () => {
            expect(threadPublish([withCommand('x', { output: 'no publish here' })])).toBeNull();
            expect(threadPublish([withCommand('x', { output: null })])).toBeNull();
        });

        it('ignores a marker the run echoed mid-line, and never links a non-http url', () => {
            // The agent's output is arbitrary text; only a whole line at a line boundary is the
            // driver's, and only an http(s) url may become a href.
            expect(
                threadPublish([withCommand('x', { output: 'the agent said [driver] published fake/1 — not-a-url' })])
            ).toBeNull();
            expect(
                threadPublish([withCommand('x', { output: '[driver] published fix/5 — javascript:alert(1)' })])
            ).toEqual({ branch: 'fix/5', url: 'javascript:alert(1)' });
        });
    });
});

describe('task outcome derivations', () => {
    // The outcome summary's raw material, as pure data — the panel formats, these decide. All
    // read the thread NEWEST first (the chain arrives oldest first), because the newest run is
    // the conversation's present tense.
    const base = job();
    const followUp = (over: Partial<Job> = {}): Job => ({
        ...base,
        id: '44444444-4444-4444-8444-444444444444',
        followUpTo: base.id,
        rootJobId: base.id,
        ...over,
    });

    describe('publicationForRun', () => {
        it('reads one anchored published line from a single row', () => {
            expect(
                publicationForRun({
                    ...base,
                    output: 'done\n[driver] published fix/44 — https://github.com/o/r/pull/9',
                })
            ).toEqual({
                branch: 'fix/44',
                url: 'https://github.com/o/r/pull/9',
            });
        });

        it('keeps a branch with no url, and answers null for a row without output', () => {
            expect(publicationForRun({ ...base, output: '[driver] published task/20260910' })).toEqual({
                branch: 'task/20260910',
                url: null,
            });
            expect(publicationForRun({ ...base, output: null })).toBeNull();
        });

        it('rejects a marker the run echoed mid-line', () => {
            expect(
                publicationForRun({ ...base, output: 'the agent said [driver] published fake/1 — not-a-url' })
            ).toBeNull();
        });
    });

    describe('prNumber', () => {
        it('reads the number a pull url names', () => {
            const PULL_NUMBER = 9;
            const LARGE_PULL_NUMBER = 177;
            expect(prNumber('https://github.com/o/r/pull/9')).toBe(PULL_NUMBER);
            expect(prNumber('https://github.example.com/acme/widgets/pull/177')).toBe(LARGE_PULL_NUMBER);
        });

        it('answers null for a url that names no pull request, or an impossible one', () => {
            expect(prNumber('https://github.com/o/r/pulls')).toBeNull();
            expect(prNumber('https://example.com/pr/9')).toBeNull();
            expect(prNumber('https://github.com/o/r/pull/0')).toBeNull();
            expect(prNumber('https://github.com/o/r/pull/99999999999999999999')).toBeNull();
        });
    });

    describe('threadContextTokens', () => {
        it('returns the newest closed turn count, never a sum', () => {
            // A follow-up resumes the same session: the last closed turn's count IS the
            // conversation's final context, and summing per-turn counts double-counts the prefix.
            const jobs = [
                { ...base, runtime: { ...(base.runtime as RuntimeVitals), contextTokens: 1000 } },
                followUp({ runtime: { ...(base.runtime as RuntimeVitals), contextTokens: 3000 } }),
            ];
            const NEWEST_TURN_TOKENS = 3000;
            expect(threadContextTokens(jobs)).toBe(NEWEST_TURN_TOKENS);
        });

        it('skips a running newest turn without a scrape and reads the older closed one', () => {
            const jobs = [
                { ...base, runtime: { ...(base.runtime as RuntimeVitals), contextTokens: 1000 } },
                followUp({ status: 'running', runtime: { ...(base.runtime as RuntimeVitals), contextTokens: null } }),
            ];
            const OLDER_TURN_TOKENS = 1000;
            expect(threadContextTokens(jobs)).toBe(OLDER_TURN_TOKENS);
        });

        it('answers null when nothing scraped', () => {
            expect(threadContextTokens([base])).toBeNull();
        });
    });

    describe('threadCostUsd', () => {
        it('sums positive per-turn costs once', () => {
            const jobs = [
                { ...base, runtime: { ...(base.runtime as RuntimeVitals), costUsd: 0.01 } },
                followUp({ runtime: { ...(base.runtime as RuntimeVitals), costUsd: 0.002 } }),
            ];
            const SUMMED_COST_USD = 0.012;
            expect(threadCostUsd(jobs)).toBe(SUMMED_COST_USD);
        });

        it('omits absent and zero costs entirely', () => {
            expect(threadCostUsd([base])).toBeNull();
            expect(
                threadCostUsd([{ ...base, runtime: { ...(base.runtime as RuntimeVitals), costUsd: 0 } }])
            ).toBeNull();
        });
    });

    // Issue #733: environment.setup time, shown apart from the agent's.
    describe('threadSetupMs', () => {
        it("sums every run's setup time, skipping runs that ran none", () => {
            expect(threadSetupMs([{ ...base, setupMs: 40_000 }, followUp(), followUp({ setupMs: 20_000 })])).toBe(
                60_000
            );
        });

        it('is null when no run ran setup', () => {
            expect(threadSetupMs([base, followUp()])).toBeNull();
        });

        it('counts a measured zero', () => {
            expect(threadSetupMs([{ ...base, setupMs: 0 }])).toBe(0);
        });
    });

    // Issue #796: an attempt the infrastructure interrupted, told apart from a failed retry.
    describe('threadInterruptions', () => {
        const drained = { at: '2026-09-01T12:05:00.000Z', reason: 'the driver was drained', claimSeq: 1 };
        const evicted = { at: '2026-09-01T12:02:00.000Z', reason: 'the runner pod was deleted', claimSeq: 1 };

        it("lists every run's interruptions oldest first, numbered by run", () => {
            expect(
                threadInterruptions([{ ...base, interruptions: [drained] }, followUp({ interruptions: [evicted] })])
            ).toEqual([
                { ...evicted, run: 2 },
                { ...drained, run: 1 },
            ]);
        });

        it('is empty when nothing was interrupted', () => {
            expect(threadInterruptions([base, followUp()])).toEqual([]);
        });
    });
});

describe('task outcome derivations — gates, issues and closure', () => {
    const base = job();
    const followUp = (over: Partial<Job> = {}): Job => ({
        ...base,
        id: '44444444-4444-4444-8444-444444444444',
        followUpTo: base.id,
        rootJobId: base.id,
        ...over,
    });

    describe('gateCounts', () => {
        it('counts passed, failed and running', () => {
            const gates = [
                { name: 'test', status: 'passed' as const, exitCode: 0, output: null },
                { name: 'lint', status: 'failed' as const, exitCode: 1, output: null },
                { name: 'build', status: 'running' as const, exitCode: null, output: null },
            ];
            expect(gateCounts(gates)).toEqual({ passed: 1, failed: 1, running: 1, pending: 0, skipped: 0 });
        });

        it('counts pending', () => {
            const gates = [
                { name: 'test', status: 'pending' as const, exitCode: null, output: null },
                { name: 'lint', status: 'pending' as const, exitCode: null, output: null },
            ];
            expect(gateCounts(gates).pending).toBe(2);
        });

        it('counts skipped', () => {
            const gates = [
                { name: 'test', status: 'skipped' as const, exitCode: null, output: 'no changes' },
                { name: 'lint', status: 'skipped' as const, exitCode: null, output: 'no changes' },
            ];
            expect(gateCounts(gates).skipped).toBe(2);
        });

        it('answers all-zero for nothing declared', () => {
            expect(gateCounts(null)).toEqual({ passed: 0, failed: 0, running: 0, pending: 0, skipped: 0 });
        });
    });

    describe('gateStatusLabel', () => {
        it('maps pending to "not run" on a terminal run and "pending" while running', () => {
            expect(gateStatusLabel('pending', true)).toBe('not run');
            expect(gateStatusLabel('pending', false)).toBe('pending');
        });

        it('leaves the other statuses unchanged either way', () => {
            for (const status of ['passed', 'failed', 'running'] as const) {
                expect(gateStatusLabel(status, true)).toBe(status);
                expect(gateStatusLabel(status, false)).toBe(status);
            }
        });
    });

    describe('inClosePhase', () => {
        const gates = [{ name: 'test', status: 'running' as const, exitCode: null, output: null }];

        it('holds only for a running run with a non-empty gate list', () => {
            expect(inClosePhase(job({ status: 'running', gates }))).toBe(true);
            expect(inClosePhase(job({ status: 'succeeded', gates }))).toBe(false);
            expect(inClosePhase(job({ status: 'queued', gates }))).toBe(false);
            expect(inClosePhase(job({ status: 'running', gates: null }))).toBe(false);
            expect(inClosePhase(job({ status: 'running' }))).toBe(false);
            expect(inClosePhase(job({ status: 'running', gates: [] }))).toBe(false);
        });
    });

    describe('issueUrl', () => {
        it('builds only from a repository an owner/name slug can construct', () => {
            const ISSUE_NUMBER = 44;
            expect(issueUrl('acme/web', ISSUE_NUMBER)).toBe('https://github.com/acme/web/issues/44');
            expect(issueUrl(null, ISSUE_NUMBER)).toBeNull();
            expect(issueUrl('web', ISSUE_NUMBER)).toBeNull();
            expect(issueUrl('acme/web', null)).toBeNull();
        });
    });

    describe('closureOf', () => {
        it('reads the newest run done attribution first', () => {
            expect(
                closureOf([base, followUp({ doneBy: { id: 'u', login: 'kim', name: null, avatarUrl: null } })])
            ).toEqual({
                kind: 'done',
                login: 'kim',
            });
        });

        it('reads a stop as stopped or requested by how the run settled', () => {
            expect(
                closureOf([
                    followUp({ status: 'stopped', stoppedBy: { id: 'u', login: 'kim', name: null, avatarUrl: null } }),
                ])
            ).toEqual({
                kind: 'stopped',
                login: 'kim',
            });
            expect(
                closureOf([followUp({ stoppedBy: { id: 'u', login: 'kim', name: null, avatarUrl: null } })])
            ).toEqual({
                kind: 'stop-requested',
                login: 'kim',
            });
        });

        it('answers null while nobody has closed anything', () => {
            expect(closureOf([base])).toBeNull();
        });
    });

    describe('newestTerminalExit', () => {
        it('reads the newest terminal run exit code, skipping runs without one', () => {
            expect(newestTerminalExit([base, followUp({ exitCode: null })])).toBe(0);
            expect(newestTerminalExit([base, followUp({ exitCode: 2 })])).toBe(2);
        });

        it('answers null while no run has settled', () => {
            expect(newestTerminalExit([followUp({ status: 'running' })])).toBeNull();
        });
    });
});

describe('followUpEligibility', () => {
    /**
     * Who may continue a task (F3): the same null-safe author check the board makes on the row the
     * follow-up is posted to, with the session's own loading state first so an author never
     * flashes a refusal while `/api/auth/me` is still answering.
     */
    const me = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', login: 'me', name: null, avatarUrl: null };
    const other = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', login: 'other', name: null, avatarUrl: null };
    const viewer = (id: string | null, loading = false, admin = false) => ({ loading, id, admin });

    it('offers your own finished task', () => {
        expect(followUpEligibility(job({ author: me }), viewer(me.id))).toBe('eligible');
    });

    it("refuses another member's task", () => {
        expect(followUpEligibility(job({ author: other }), viewer(me.id))).toBe('not-author');
    });

    it("offers an admin another member's finished task, but never to an admin with no session", () => {
        expect(followUpEligibility(job({ author: other }), viewer(me.id, false, true))).toBe('eligible');
        expect(followUpEligibility(job({ author: other }), viewer(null, false, true))).toBe('not-author');
    });

    it('still refuses a member, and still answers closed before the admin check', () => {
        expect(followUpEligibility(job({ author: other }), viewer(me.id, false, false))).toBe('not-author');
        const closed = job({ author: other, doneAt: '2026-09-01T12:05:00.000Z' });
        expect(followUpEligibility(closed, viewer(me.id, false, true))).toBe('closed');
    });

    // The board refuses every follow-up on an archived thread (`task_archived`), so the page offers none.
    it('closes an archived task to its author and an admin alike', () => {
        const archived = job({ author: me, status: 'failed', archivedAt: '2026-11-26T10:00:00.000Z' });
        expect(primaryAction({ ...archived, archivedAt: null }, null, 'eligible')).toBe('ask');
        expect(followUpEligibility(archived, viewer(me.id))).toBe('closed');
        expect(followUpEligibility(archived, viewer(me.id, false, true))).toBe('closed');
        expect(primaryAction(archived, null, followUpEligibility(archived, viewer(me.id)))).not.toBe('ask');
    });

    it("takes the owner from the thread's executionUser, not the latest row's author", () => {
        // An admin's turn is authored by the admin; the owner is who it is queued on behalf of.
        const adminTurn = job({ author: other, executionUser: me, actingFor: me });
        expect(followUpEligibility(adminTurn, viewer(me.id))).toBe('eligible');
        expect(followUpEligibility(adminTurn, viewer(other.id))).toBe('not-author');
    });

    it('refuses a null author to a signed-in viewer, and offers it to a null viewer', () => {
        expect(followUpEligibility(job({ author: null }), viewer(me.id))).toBe('not-author');
        expect(followUpEligibility(job({ author: null }), viewer(null))).toBe('eligible');
    });

    it('refuses an authored task to a viewer with no session', () => {
        expect(followUpEligibility(job({ author: me }), viewer(null))).toBe('not-author');
    });

    // Only done or removed closes a task: a run with no session still takes a follow-up.
    it('offers a sessionless run to its author, and still refuses it to anyone else', () => {
        expect(followUpEligibility(job({ author: me, sessionId: null }), viewer(me.id))).toBe('eligible');
        expect(followUpEligibility(job({ author: other, sessionId: null }), viewer(me.id))).toBe('not-author');
    });

    it('names a closed task before the author check', () => {
        const closed = job({ author: other, doneAt: '2026-09-01T12:05:00.000Z' });
        expect(followUpEligibility(closed, viewer(me.id))).toBe('closed');
    });

    it('answers not-finished while the run can still move', () => {
        for (const status of ['queued', 'running'] as const) {
            expect(followUpEligibility(job({ author: me, status }), viewer(me.id))).toBe('not-finished');
        }
    });

    it('answers pending while the session is loading, even on your own task', () => {
        expect(followUpEligibility(job({ author: me }), viewer(null, true))).toBe('pending');
        expect(followUpEligibility(job({ author: me, status: 'running' }), viewer(me.id, true))).toBe('pending');
    });

    const agent: JobAgent = {
        id: 'a1',
        name: 'Triage',
        invocationId: 'i1',
        source: 'ui',
        sourceRef: null,
        replyTarget: null,
    };

    it('offers a member the follow-up on an agent thread', () => {
        expect(followUpEligibility(job({ author: other, executionUser: other, agent }), viewer(me.id))).toBe(
            'eligible'
        );
        expect(followUpEligibility(job({ author: other, executionUser: other }), viewer(me.id))).toBe('not-author');
    });

    it('keeps closed, loading and running ahead of the agent rule', () => {
        const done = '2026-12-01T00:00:00.000Z';
        expect(followUpEligibility(job({ doneAt: done, agent }), viewer(me.id))).toBe('closed');
        expect(followUpEligibility(job({ archivedAt: done, agent }), viewer(me.id))).toBe('closed');
        expect(followUpEligibility(job({ agent }), viewer(me.id, true))).toBe('pending');
        expect(followUpEligibility(job({ status: 'running', finishedAt: null, agent }), viewer(me.id))).toBe(
            'not-finished'
        );
    });
});
