import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { pathOf, writeSessionJsonl } from './fixtures/scripts-support.js';

const SESSION_ID = '33333333-3333-4333-8333-333333333333';

/** Registers the per-test transcript directory and the readout-running helper. Must be called
 * from inside a `describe` — `beforeEach` binds to whichever suite is current. */
function claudeTurnsFixture(): {
    dir: () => string;
    run: (transcriptDir: string, startedAt?: string) => { answer: Record<string, unknown> };
} {
    let dir: string;
    beforeEach(() => {
        dir = realpathSync(mkdtempSync(join(tmpdir(), 'factory-cturns-')));
    });
    const run = (transcriptDir: string, startedAt?: string): { answer: Record<string, unknown> } => {
        const stdout = execFileSync('node', [pathOf('claude-turns.cjs')], {
            env: {
                ...process.env,
                CLAUDE_TRANSCRIPT_DIR: transcriptDir,
                CLAUDE_SESSION_ID: SESSION_ID,
                ...(startedAt !== undefined ? { RUN_STARTED_AT: startedAt } : {}),
            },
            encoding: 'utf8',
        });
        return { answer: JSON.parse(stdout.trim().split('\n').filter(Boolean).pop()!) };
    };
    return { dir: () => dir, run };
}

/**
 * The close-time claude-code turn count, against a real transcript file — the artifact both
 * runners hand to a throwaway container. The parse is the part worth executing: the transcript
 * is JSONL where an assistant response is a `type: "assistant"` entry, the file is found by
 * GLOBBING the CLI munged project directory (a `projects` segment, then the session id file),
 * and a missing or unreadable transcript answers null — unmeasured, never zero.
 *
 * Split into two describe blocks for the line-count cap: the turn-counting rules here, the
 * summary and error-path rules below, sharing their fixture via `claudeTurnsFixture`.
 */
describe('the claude-code turn count', () => {
    const fx = claudeTurnsFixture();

    it('counts the assistant entries of the run session transcript alone', () => {
        // The CLI munges the working directory into the projects/ segment; the script must
        // find the file by glob, not by reconstructing the munging.
        writeSessionJsonl(fx.dir(), SESSION_ID, [
            JSON.stringify({ type: 'user', message: 'fix it' }),
            JSON.stringify({ type: 'assistant', message: { role: 'assistant' } }),
            JSON.stringify({ type: 'assistant', message: { role: 'assistant' } }),
            JSON.stringify({ type: 'system' }),
            '',
        ]);

        const { answer } = fx.run(fx.dir());
        expect(answer.turns).toBe(2);
    });

    it('never counts a subagent conversation', () => {
        // Older layouts ride sidechain entries in the same file; newer ones give the subagent
        // its own session id and file — excluded by the id match alone. Both are pinned.
        const project = writeSessionJsonl(fx.dir(), SESSION_ID, [
            JSON.stringify({ type: 'assistant' }),
            JSON.stringify({ type: 'assistant', isSidechain: true }),
            JSON.stringify({ type: 'assistant', isSidechain: true }),
        ]);
        // A DIFFERENT session in the same project: a subagent conversation under the newer
        // layout. Its file is never read — the run's session id is the scope.
        writeFileSync(
            join(project, '44444444-4444-4444-8444-444444444444.jsonl'),
            `${JSON.stringify({ type: 'assistant' })}\n`
        );

        const { answer } = fx.run(fx.dir());
        expect(answer.turns).toBe(1);
    });

    it('counts only the entries this run wrote, when the driver passes the run start', () => {
        // Same delta rule as the opencode readout: a follow-up resumes this transcript, and
        // the whole file would book the earlier runs' turns again. Entries without a
        // timestamp cannot be placed in either side and are skipped.
        writeSessionJsonl(fx.dir(), SESSION_ID, [
            JSON.stringify({ type: 'assistant', timestamp: '2026-08-20T05:00:00Z' }),
            JSON.stringify({ type: 'assistant', timestamp: '2026-08-20T07:00:00Z' }),
            JSON.stringify({ type: 'assistant', timestamp: '2026-08-20T08:00:00Z' }),
            JSON.stringify({ type: 'assistant' }),
        ]);

        const TURNS_AFTER_BOUND = 2;
        const TURNS_UNBOUNDED = 4;
        const { answer } = fx.run(fx.dir(), '2026-08-20T06:00:00Z');
        expect(answer.turns).toBe(TURNS_AFTER_BOUND);
        // Without the bound the whole transcript counts, as before.
        expect(fx.run(fx.dir()).answer.turns).toBe(TURNS_UNBOUNDED);
    });
});

describe('the claude-code turn count: summary and error paths', () => {
    const fx = claudeTurnsFixture();

    it('lifts the run summary: the last assistant entry carrying text blocks', () => {
        // The transcript's content is a string or a block array; text blocks join and
        // collapse. A trailing tool-only entry does not erase the last words before it.
        writeSessionJsonl(fx.dir(), SESSION_ID, [
            JSON.stringify({
                type: 'assistant',
                message: { content: [{ type: 'text', text: 'first\nattempt' }] },
            }),
            JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } }),
            JSON.stringify({
                type: 'assistant',
                message: {
                    content: [
                        { type: 'text', text: '  all  green.' },
                        { type: 'text', text: 'pushed.' },
                    ],
                },
            }),
        ]);

        const { answer } = fx.run(fx.dir());
        expect(answer.summary).toBe('all green. pushed.');
    });

    // The blocked marker counts only as the final message's last line — read before the collapse.
    it.each([
        [
            'the last line is the marker',
            'acli answered 401.\nFACTORY_BLOCKED: acli is not authenticated\n',
            'acli is not authenticated',
        ],
        ['the marker is only mentioned', 'Added FACTORY_BLOCKED: handling and verified all tests pass.', null],
        ['the marker line is not the last', 'FACTORY_BLOCKED: early worry\nresolved it, all green.', null],
    ])('lifts the blocked marker only when %s', (_label, text, blocked) => {
        writeSessionJsonl(fx.dir(), SESSION_ID, [
            JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }),
        ]);

        expect(fx.run(fx.dir()).answer.blocked).toBe(blocked);
    });

    it('cuts a long summary after a whole word, trailing punctuation stripped, and keeps the whole message', () => {
        const text = `${'word '.repeat(100)}end`;
        writeSessionJsonl(fx.dir(), SESSION_ID, [
            JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }),
        ]);
        const { answer } = fx.run(fx.dir());
        expect(answer.summary).toBe(`${'word '.repeat(78)}word…`);
        expect(answer.finalMessage).toBe(text);
    });

    it('gives the whole final message, line breaks kept, unless the one-line summary says all of it', () => {
        const said = (text: string) => {
            writeSessionJsonl(fx.dir(), SESSION_ID, [
                JSON.stringify({ type: 'assistant', message: { content: text } }),
            ]);
            return fx.run(fx.dir()).answer;
        };
        const long = `Findings\n\n- ${'a'.repeat(500)}\n- the last one`;
        expect(said(long)).toMatchObject({ finalMessage: long });
        const summary = said(long).summary as string;
        expect(summary).toMatch(/…$/);
        expect([...summary].length).toBeLessThanOrEqual(400);
        expect(said('short answer')).toMatchObject({ summary: 'short answer', finalMessage: null });
        expect(said('First paragraph.\n\nSecond  line.')).toMatchObject({
            summary: 'First paragraph. Second line.',
            finalMessage: 'First paragraph.\n\nSecond  line.',
        });
        const cut = said('b'.repeat(9000)).finalMessage as string;
        expect(cut).toHaveLength(8000);
        expect(cut).toMatch(/b\n\[cut: the message is longer\]$/);
        // A cut inside a surrogate pair would leave text that no jsonb column takes.
        for (const text of [`a${'😀'.repeat(9000)}`, '😀'.repeat(9000)]) {
            const { summary, finalMessage } = said(text);
            expect(Buffer.from(`${summary}${finalMessage}`).toString()).toBe(`${summary}${finalMessage}`);
            expect(finalMessage).toMatch(/😀\n\[cut/);
        }
    });

    it('joins the entries of one message: Claude writes each content block as an entry of its own', () => {
        const entry = (id: string, text: string) =>
            JSON.stringify({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } });
        const findings = `Findings: ${'a'.repeat(500)}`;
        writeSessionJsonl(fx.dir(), SESSION_ID, [
            entry('msg_1', 'looking'),
            entry('msg_2', findings),
            JSON.stringify({
                type: 'assistant',
                message: { id: 'msg_2', content: [{ type: 'tool_use', name: 'Bash' }] },
            }),
            entry('msg_2', 'Done.'),
        ]);
        const { answer } = fx.run(fx.dir());
        expect(answer.finalMessage).toBe(`${findings}\nDone.`);
        expect(answer.summary).toBe('Findings…');
    });

    it('answers a null summary when no assistant entry carries text', () => {
        writeSessionJsonl(fx.dir(), SESSION_ID, [
            JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } }),
        ]);

        const { answer } = fx.run(fx.dir());
        expect(answer.turns).toBe(1);
        expect(answer.summary).toBeNull();
    });

    it('answers null when the transcript is missing — the container died first, the run never spoke', () => {
        mkdirSync(join(fx.dir(), 'projects', '-workspaces-org-member-.worktrees-mine'), { recursive: true });
        const { answer } = fx.run(fx.dir());
        expect(answer.turns).toBeNull();
        expect(String(answer.error)).toContain('no transcript');
    });

    it('answers null when the session id is not a session id', () => {
        const stdout = execFileSync('node', [pathOf('claude-turns.cjs')], {
            env: { ...process.env, CLAUDE_TRANSCRIPT_DIR: fx.dir(), CLAUDE_SESSION_ID: '../../../etc/passwd' },
            encoding: 'utf8',
        });
        expect(JSON.parse(stdout.trim()).turns).toBeNull();
    });
});

/** The provider's auth refusal (docs/jobs.md): only an explicit 401/403 or invalid-key error that ends the run counts. */
describe('the claude-code close-time provider auth refusal', () => {
    const fx = claudeTurnsFixture();
    const error = (text: string, extra: Record<string, unknown> = {}) =>
        JSON.stringify({
            type: 'assistant',
            isApiErrorMessage: true,
            message: { role: 'assistant', content: [{ type: 'text', text }] },
            ...extra,
        });
    const refusalOf = (...lines: string[]) => {
        writeSessionJsonl(fx.dir(), SESSION_ID, lines);
        return fx.run(fx.dir()).answer.providerAuthRefusal;
    };

    it('reads a final 401 authentication_error as the refusal, with the provider message', () => {
        expect(
            refusalOf(
                error(
                    'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'
                )
            )
        ).toEqual({ status: 401, message: 'invalid x-api-key' });
    });

    it('reads a LiteLLM authentication error without a status as a 401 refusal', () => {
        expect(refusalOf(error('Authentication Error, Key is blocked.'))).toEqual({
            status: 401,
            message: 'Authentication Error, Key is blocked.',
        });
    });

    it('is none for a 403 that says the model is not available for the key', () => {
        expect(
            refusalOf(
                error(
                    'API Error: 403 {"type":"error","error":{"type":"permission_error","message":"The requested model is not available for this API key"}}'
                )
            )
        ).toBeNull();
    });

    it('reads a 403 and the CLI invalid-key error as refusals', () => {
        expect(refusalOf(error('API Error: 403 forbidden for this key'))).toMatchObject({ status: 403 });
        expect(
            refusalOf(error('Invalid API key · Fix external API key', { error: 'authentication_failed' }))
        ).toMatchObject({
            status: 401,
        });
    });

    it('is none for a 5xx, an overload, a timeout or an unparseable error', () => {
        expect(refusalOf(error('API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}'))).toBeNull();
        expect(refusalOf(error('API Error: 500 internal'))).toBeNull();
        expect(refusalOf(error('Request timed out'))).toBeNull();
        expect(refusalOf(error('something went wrong'))).toBeNull();
    });

    it('is none when the run went on after the refusal, or when the entry is not an API error', () => {
        const refused = error('API Error: 401 {"error":{"message":"invalid x-api-key"}}');
        const spoke = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'done' } });
        expect(refusalOf(refused, spoke)).toBeNull();
        expect(
            refusalOf(JSON.stringify({ type: 'assistant', message: { content: 'API Error: 401 in the agent text' } }))
        ).toBeNull();
    });
});

const OPUS = 'claude-opus-test';
const HAIKU = 'claude-haiku-test';
const START = '2026-01-01T00:00:00.000Z';
const AFTER = '2026-01-01T00:05:00.000Z';
const BEFORE = '2025-12-31T23:00:00.000Z';

/** One transcript entry shaped as the CLI writes it: one entry per content block, each repeating the message usage. */
const entry = (id: string, model: string, usage: object, extra: { at?: string; isSidechain?: boolean } = {}) =>
    JSON.stringify({
        type: 'assistant',
        timestamp: extra.at ?? AFTER,
        message: { id, model, role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage },
        ...(extra.isSidechain ? { isSidechain: true } : {}),
    });

describe('the claude close-time model usage read', () => {
    let dir: string;
    beforeEach(() => {
        dir = realpathSync(mkdtempSync(join(tmpdir(), 'factory-cusage-')));
    });
    const run = (): Record<string, any> =>
        JSON.parse(
            execFileSync('node', [pathOf('claude-turns.cjs')], {
                env: {
                    ...process.env,
                    CLAUDE_TRANSCRIPT_DIR: dir,
                    CLAUDE_SESSION_ID: SESSION_ID,
                    RUN_STARTED_AT: START,
                },
                encoding: 'utf8',
            })
                .trim()
                .split('\n')
                .pop()!
        );
    const ledger = (...rows: object[]) =>
        writeFileSync(join(dir, 'factory-usage.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);

    it('sums tokens per model, each message once, inside the run window, and costs from the ledger', () => {
        writeSessionJsonl(dir, SESSION_ID, [
            entry('m1', OPUS, {
                input_tokens: 10,
                output_tokens: 20,
                cache_read_input_tokens: 100,
                cache_creation_input_tokens: 40,
            }),
            // The same message again (a second content block): counted once.
            entry('m1', OPUS, {
                input_tokens: 10,
                output_tokens: 20,
                cache_read_input_tokens: 100,
                cache_creation_input_tokens: 40,
            }),
            entry('m2', OPUS, {
                input_tokens: 10,
                output_tokens: 30,
                cache_read_input_tokens: 300,
                cache_creation_input_tokens: 110,
            }),
            // A subagent's message costs the run too; an earlier run's message and an API error are not this run's.
            entry(
                'm3',
                HAIKU,
                { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 50 },
                { isSidechain: true }
            ),
            entry('old', OPUS, { input_tokens: 999, output_tokens: 999 }, { at: BEFORE }),
            entry('err', '<synthetic>', { input_tokens: 0, output_tokens: 0 }),
        ]);
        ledger({ at: AFTER, process: 'p1', models: { [OPUS]: 0.7, [HAIKU]: 0.05 } });

        const answer = run();
        expect(answer.usage).toEqual([
            { model: HAIKU, input: 10, output: 20, cacheRead: 100, cacheCreation: 50, costUsd: 0.05 },
            { model: OPUS, input: 20, output: 50, cacheRead: 400, cacheCreation: 150, costUsd: 0.7 },
        ]);
    });

    it('takes a process’s latest cumulative cost, sums processes, and ignores the ledger before the run', () => {
        writeSessionJsonl(dir, SESSION_ID, [entry('m1', OPUS, { input_tokens: 1, output_tokens: 1 })]);
        ledger(
            { at: BEFORE, process: 'p0', models: { [OPUS]: 5 } },
            { at: AFTER, process: 'p1', models: { [OPUS]: 0.1 } },
            { at: AFTER, process: 'p1', models: { [OPUS]: 0.3 } },
            { at: AFTER, process: 'p2', models: { [OPUS]: 0.2 } }
        );
        expect(run().usage).toEqual([
            { model: OPUS, input: 1, output: 1, cacheRead: 0, cacheCreation: 0, costUsd: 0.5 },
        ]);
    });

    it('leaves the cost null when no ledger exists, and reports a run with no usage as an empty list', () => {
        writeSessionJsonl(dir, SESSION_ID, [entry('m1', OPUS, { input_tokens: 4, output_tokens: 5 })]);
        expect(run().usage).toEqual([
            { model: OPUS, input: 4, output: 5, cacheRead: 0, cacheCreation: 0, costUsd: null },
        ]);

        writeSessionJsonl(dir, SESSION_ID, [
            JSON.stringify({ type: 'assistant', timestamp: AFTER, message: { role: 'assistant' } }),
        ]);
        expect(run().usage).toEqual([]);
    });

    it('answers a null usage when the transcript is missing', () => {
        expect(run().usage).toBeNull();
    });

    it('counts the subagents’ own session files of the run, inside the window, and no other session’s', () => {
        const project = writeSessionJsonl(dir, SESSION_ID, [entry('m1', OPUS, { input_tokens: 1, output_tokens: 2 })]);
        const subagents = join(project, SESSION_ID, 'subagents');
        mkdirSync(subagents, { recursive: true });
        const sub = (id: string, usage: object, extra: { at?: string } = {}) =>
            entry(id, HAIKU, usage, { ...extra, isSidechain: true });
        writeFileSync(
            join(subagents, 'agent-a1.jsonl'),
            [
                sub('s1', { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5 }),
                sub('s1', { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5 }),
                sub('old', { input_tokens: 999, output_tokens: 999 }, { at: BEFORE }),
            ].join('\n')
        );
        // Another session's subagents are not this run's.
        const other = join(project, '44444444-4444-4444-8444-444444444444', 'subagents');
        mkdirSync(other, { recursive: true });
        writeFileSync(join(other, 'agent-b1.jsonl'), sub('x1', { input_tokens: 777, output_tokens: 777 }));

        expect(run().usage).toEqual([
            { model: HAIKU, input: 10, output: 20, cacheRead: 5, cacheCreation: 0, costUsd: null },
            { model: OPUS, input: 1, output: 2, cacheRead: 0, cacheCreation: 0, costUsd: null },
        ]);
    });
});

/**
 * An interrupted run: its first runner is lost after a `result`, a second adopts the session and finishes. The
 * window the driver passes is the RUN's first start, so both attempts count; a follow-up on the same session is its
 * own run with its own start, so it counts none of the run before it.
 */
describe('the claude close-time usage across a run’s attempts and its follow-ups', () => {
    let dir: string;
    beforeEach(() => {
        dir = realpathSync(mkdtempSync(join(tmpdir(), 'factory-cattempts-')));
    });
    const T = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`;
    const read = (startedAt: string): Record<string, any> =>
        JSON.parse(
            execFileSync('node', [pathOf('claude-turns.cjs')], {
                env: {
                    ...process.env,
                    CLAUDE_TRANSCRIPT_DIR: dir,
                    CLAUDE_SESSION_ID: SESSION_ID,
                    RUN_STARTED_AT: startedAt,
                },
                encoding: 'utf8',
            })
                .trim()
                .split('\n')
                .pop()!
        );

    it('sums both attempts of one run, and gives a follow-up only its own usage', () => {
        writeSessionJsonl(dir, SESSION_ID, [
            // Run 1, attempt 1 (runner lost after its result), then attempt 2 (adopted, finished).
            entry('a1', OPUS, { input_tokens: 10, output_tokens: 20 }, { at: T(1) }),
            entry('a2', OPUS, { input_tokens: 1, output_tokens: 2 }, { at: T(12) }),
            // Run 2, a follow-up on the same session.
            entry('f1', OPUS, { input_tokens: 100, output_tokens: 200 }, { at: T(31) }),
        ]);
        const ledger = (...rows: object[]) =>
            writeFileSync(join(dir, 'factory-usage.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
        ledger(
            { at: T(5), process: 'attempt-1', models: { [OPUS]: 0.4 } },
            { at: T(15), process: 'attempt-2', models: { [OPUS]: 0.1 } },
            { at: T(35), process: 'follow-up', models: { [OPUS]: 0.9 } }
        );

        // Run 1's window opens at its first claim (minute 0), not at the adopting runner's start (minute 10).
        expect(read(T(0)).usage).toEqual([
            { model: OPUS, input: 111, output: 222, cacheRead: 0, cacheCreation: 0, costUsd: 1.4 },
        ]);
        // The adopting runner's own start, the old window, is what lost the first attempt.
        expect(read(T(10)).usage[0]).toMatchObject({ input: 101, costUsd: 1 });
        // The follow-up's window opens at its own first claim.
        expect(read(T(30)).usage).toEqual([
            { model: OPUS, input: 100, output: 200, cacheRead: 0, cacheCreation: 0, costUsd: 0.9 },
        ]);
    });
});
