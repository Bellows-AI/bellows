import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT as ROOT } from './fixtures/repo-files.js';

/**
 * The runtime connection ask a helper makes, shipped in both executor images: one POST of the
 * provider to the agent's control socket, answered `bound`, `unavailable` or `waiting`. Anything else —
 * a hang-up, a 5xx, a body that is not an answer — is inconclusive and never reads as a verdict. Driven
 * against a real unix socket.
 */
const MODULE = join(ROOT, 'docker/executor-common/connection-ask.cjs');
type Asked =
    | { kind: 'answer'; answer: 'bound' | 'unavailable' | 'waiting' }
    | { kind: 'absent' | 'refused' | 'inconclusive' };
const connection = createRequire(import.meta.url)(MODULE) as {
    askConnection: (
        provider: string,
        options: { socket: string; deadlineMs: number; target?: string }
    ) => Promise<Asked>;
};

const servers: Server[] = [];
const sockets: Socket[] = [];
const dirs: string[] = [];
afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const server of servers.splice(0)) server.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function relay(
    answer: (request: IncomingMessage, response: ServerResponse, body: string) => void
): Promise<{ socket: string; seen: { line: string; body: string }[] }> {
    const dir = mkdtempSync(join(tmpdir(), 'connection-ask-'));
    dirs.push(dir);
    const socket = join(dir, 'control.sock');
    const seen: { line: string; body: string }[] = [];
    const server = createServer((request, response) => {
        let body = '';
        request.on('data', (chunk: Buffer) => {
            body += chunk.toString();
        });
        request.on('end', () => {
            seen.push({ line: `${request.method} ${request.url}`, body });
            answer(request, response, body);
        });
    });
    server.on('connection', (each) => sockets.push(each));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    return { socket, seen };
}

const json = (status: number, body: string) => (_request: IncomingMessage, response: ServerResponse) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(body);
};

describe('the connection ask', () => {
    it.each(['bound', 'unavailable', 'waiting'] as const)(
        'posts the provider and reads the %s answer',
        async (answer) => {
            const { socket, seen } = await relay(json(200, JSON.stringify({ answer })));
            expect(await connection.askConnection('jira', { socket, deadlineMs: 2000 })).toEqual({
                kind: 'answer',
                answer,
            });
            expect(seen).toEqual([{ line: 'POST /connection', body: JSON.stringify({ provider: 'jira' }) }]);
        }
    );

    it('posts what the helper needs beside the provider', async () => {
        const { socket, seen } = await relay(json(200, JSON.stringify({ answer: 'waiting' })));
        await connection.askConnection('jira', { socket, deadlineMs: 2000, target: 'b.example.net' });
        expect(seen).toEqual([
            { line: 'POST /connection', body: JSON.stringify({ provider: 'jira', target: 'b.example.net' }) },
        ]);
    });

    it.each([
        ['a 401', json(401, '{}')],
        ['a 403', json(403, '{}')],
        ['a 409 (the attempt is gone)', json(409, '{}')],
    ])('reads %s as a refusal of the attempt', async (_name, answer) => {
        const { socket } = await relay(answer);
        expect(await connection.askConnection('jira', { socket, deadlineMs: 2000 })).toEqual({ kind: 'refused' });
    });

    it.each([
        ['a 500', json(500, '{"answer":"unavailable"}')],
        ['a 502', json(502, '{}')],
        ['a 400', json(400, '{}')],
        ['a body that is not JSON', json(200, 'not json')],
        ['a body with no answer', json(200, '{}')],
        ['an answer outside the three', json(200, '{"answer":"missing"}')],
        ['an answer that is not a string', json(200, '{"answer":true}')],
        ['an empty body', json(200, '')],
    ])('reads %s as inconclusive, never as a verdict', async (_name, answer) => {
        const { socket } = await relay(answer);
        expect(await connection.askConnection('jira', { socket, deadlineMs: 2000 })).toEqual({ kind: 'inconclusive' });
    });

    it('reads a connection that closes before the body ends as inconclusive', async () => {
        const { socket } = await relay((_request, response) => {
            response.writeHead(200, { 'content-type': 'application/json', 'content-length': '40' });
            response.write('{"answer":');
            setTimeout(() => response.destroy(), 20);
        });
        expect(await connection.askConnection('jira', { socket, deadlineMs: 2000 })).toEqual({ kind: 'inconclusive' });
    });

    it('reads a hang-up with no answer as inconclusive', async () => {
        const { socket } = await relay((request) => request.socket.destroy());
        expect(await connection.askConnection('jira', { socket, deadlineMs: 2000 })).toEqual({ kind: 'inconclusive' });
    });

    it('is inconclusive, not a verdict, when the relay never answers within the deadline', async () => {
        const { socket } = await relay(() => undefined);
        const started = Date.now();
        expect(await connection.askConnection('jira', { socket, deadlineMs: 150 })).toEqual({ kind: 'inconclusive' });
        expect(Date.now() - started).toBeLessThan(1500);
    });

    it('is absent where there is no proxy socket at all', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'connection-ask-'));
        dirs.push(dir);
        expect(await connection.askConnection('jira', { socket: join(dir, 'none.sock'), deadlineMs: 500 })).toEqual({
            kind: 'absent',
        });
        expect(
            await connection.askConnection('jira', { socket: join(dir, 'a', 'none.sock'), deadlineMs: 500 })
        ).toEqual({
            kind: 'absent',
        });
    });
});

/**
 * The artifact helper, `factory-artifact publish <file> <name>`: one POST of the file to the same control socket, a key
 * chosen once so a lost answer is asked again for the same version. Driven against a real unix socket.
 */
const ARTIFACT_MODULE = join(ROOT, 'docker/executor-common/artifact-publish.cjs');
type Published = { kind: string; version?: { id: string; version: number }; message?: string };
const artifact = createRequire(import.meta.url)(ARTIFACT_MODULE) as {
    publishArtifact: (
        args: { file: string; name: string; predecessor?: string; newVersion?: boolean },
        options: { socket: string; deadlineMs: number; key?: string }
    ) => Promise<Published>;
    submitResult: (
        args: { file: string; schema?: string },
        options: { socket: string; deadlineMs: number }
    ) => Promise<Published>;
};
const VERSION = { id: '22222222-2222-4222-8222-222222222222', name: 'plan', version: 1 };

function fileOf(name: string, content: string | Buffer): string {
    const dir = mkdtempSync(join(tmpdir(), 'artifact-file-'));
    dirs.push(dir);
    const file = join(dir, name);
    writeFileSync(file, content);
    return file;
}

describe('the artifact helper', () => {
    it('publishes a file and prints its version id', async () => {
        const { socket, seen } = await relay(json(200, JSON.stringify({ version: VERSION })));
        const file = fileOf('plan.md', '# plan ☃');
        const result = await artifact.publishArtifact(
            { file, name: 'plan', predecessor: '11111111-1111-4111-8111-111111111111' },
            { socket, deadlineMs: 2000, key: 'k1' }
        );
        expect(result).toEqual({ kind: 'published', version: VERSION });
        expect(seen).toHaveLength(1);
        expect(seen[0]!.line).toBe('POST /artifact');
        expect(JSON.parse(seen[0]!.body)).toEqual({
            key: 'k1',
            name: 'plan',
            mediaType: 'text/markdown',
            body: '# plan ☃',
            predecessorId: '11111111-1111-4111-8111-111111111111',
        });
        // The command itself, asynchronously: this process serves the socket it dials.
        const { stdout } = await promisify(execFile)(process.execPath, [ARTIFACT_MODULE, 'publish', file, 'plan'], {
            env: { ...process.env, FACTORY_CONTROL_SOCKET: socket },
        });
        expect(stdout).toBe(`${VERSION.id}\n`);
    });

    it('sends a .json file as application/json', async () => {
        const { socket, seen } = await relay(json(200, JSON.stringify({ version: VERSION })));
        await artifact.publishArtifact({ file: fileOf('r.json', '{"a":1}'), name: 'r' }, { socket, deadlineMs: 2000 });
        expect(JSON.parse(seen[0]!.body)).toMatchObject({ mediaType: 'application/json', body: '{"a":1}' });
    });

    it('a lost answer is retried with the same key until one comes', async () => {
        let calls = 0;
        const { socket, seen } = await relay((request, response) => {
            calls += 1;
            if (calls < 3) return request.socket.destroy();
            json(200, JSON.stringify({ version: VERSION }))(request, response);
        });
        const result = await artifact.publishArtifact(
            { file: fileOf('plan.md', 'x'), name: 'plan' },
            { socket, deadlineMs: 5000 }
        );
        expect(result).toEqual({ kind: 'published', version: VERSION });
        const keys = seen.map((s) => (JSON.parse(s.body) as { key: string }).key);
        expect(keys).toHaveLength(3);
        expect(new Set(keys).size).toBe(1);
    });

    it('is inconclusive, never a verdict, when no answer comes by the deadline', async () => {
        const { socket } = await relay(json(502, '{}'));
        expect(
            await artifact.publishArtifact({ file: fileOf('plan.md', 'x'), name: 'plan' }, { socket, deadlineMs: 600 })
        ).toEqual({ kind: 'inconclusive' });
    });

    it('an oversized file is refused before it is sent', async () => {
        const { socket, seen } = await relay(json(200, JSON.stringify({ version: VERSION })));
        const big = fileOf('plan.md', Buffer.alloc(256 * 1024 + 1, 0x61));
        const result = await artifact.publishArtifact({ file: big, name: 'plan' }, { socket, deadlineMs: 1000 });
        expect(result).toMatchObject({ kind: 'unusable', message: expect.stringContaining('over') });
        expect(seen).toEqual([]);
    });

    it.each([
        ['a name with a slash', 'plan.md', 'a/b', 'x'],
        ['an extension that is neither Markdown nor JSON', 'plan.txt', 'plan', 'x'],
    ])('refuses %s before it is sent', async (_why, file, name, content) => {
        const { socket, seen } = await relay(json(200, JSON.stringify({ version: VERSION })));
        const result = await artifact.publishArtifact(
            { file: fileOf(file, content), name },
            { socket, deadlineMs: 500 }
        );
        expect(result.kind).toBe('unusable');
        expect(seen).toEqual([]);
    });

    it('refuses a file that is not UTF-8 text before it is sent', async () => {
        const { socket, seen } = await relay(json(200, '{}'));
        const result = await artifact.publishArtifact(
            { file: fileOf('plan.md', Buffer.from([0xff, 0xfe, 0x00])), name: 'plan' },
            { socket, deadlineMs: 500 }
        );
        expect(result.kind).toBe('unusable');
        expect(seen).toEqual([]);
    });

    it('an older board’s refusal is read as a clear refusal and is not retried', async () => {
        const { socket, seen } = await relay(
            json(501, JSON.stringify({ error: 'this board does not take artifacts from a run' }))
        );
        const result = await artifact.publishArtifact(
            { file: fileOf('plan.md', 'x'), name: 'plan' },
            { socket, deadlineMs: 2000 }
        );
        expect(result).toEqual({ kind: 'unsupported', message: 'this board does not take artifacts from a run' });
        expect(seen).toHaveLength(1);
    });

    it.each([
        [400, 'refused'],
        [422, 'refused'],
        [409, 'gone'],
        [403, 'gone'],
    ])('reads a %s as %s and does not retry it', async (status, kind) => {
        const { socket, seen } = await relay(json(status, JSON.stringify({ error: 'no' })));
        const result = await artifact.publishArtifact(
            { file: fileOf('plan.md', 'x'), name: 'plan' },
            { socket, deadlineMs: 2000 }
        );
        expect(result.kind).toBe(kind);
        expect(seen).toHaveLength(1);
    });

    it('asks for the same version when the command is run again: the key comes from the content', async () => {
        const { socket, seen } = await relay(json(502, '{}'));
        const file = fileOf('plan.md', '# plan');
        const run = (over: object = {}) =>
            artifact.publishArtifact({ file, name: 'plan', ...over }, { socket, deadlineMs: 300 });
        // Every answer lost, the helper ends; the command is run again in a new process.
        expect(await run()).toEqual({ kind: 'inconclusive' });
        expect(await run()).toEqual({ kind: 'inconclusive' });
        const keys = seen.map((s) => (JSON.parse(s.body) as { key: string }).key);
        expect(new Set(keys).size).toBe(1);
        expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
        // Other bytes, another name or another predecessor: another version.
        const other = [
            await run({ name: 'plan2' }),
            await run({ predecessor: '11111111-1111-4111-8111-111111111111' }),
            await artifact.publishArtifact(
                { file: fileOf('plan.md', '# plan 2'), name: 'plan' },
                { socket, deadlineMs: 300 }
            ),
            await artifact.publishArtifact(
                { file: fileOf('plan.json', '"# plan"'), name: 'plan' },
                { socket, deadlineMs: 300 }
            ),
        ];
        expect(other).toHaveLength(4);
        const all = seen.map((s) => (JSON.parse(s.body) as { key: string }).key);
        expect(new Set(all).size).toBe(5);
    });

    it('--new-version publishes the same content again as a version of its own', async () => {
        const { socket, seen } = await relay(json(200, JSON.stringify({ version: VERSION })));
        const file = fileOf('plan.md', '# plan');
        await artifact.publishArtifact({ file, name: 'plan' }, { socket, deadlineMs: 1000 });
        await artifact.publishArtifact({ file, name: 'plan', newVersion: true }, { socket, deadlineMs: 1000 });
        const keys = seen.map((s) => (JSON.parse(s.body) as { key: string }).key);
        expect(keys).toHaveLength(2);
        expect(keys[1]).not.toBe(keys[0]);
        expect(keys[1]).toMatch(/^[0-9a-f]{64}$/);
    });

    it('publishes the file’s bytes exactly, a leading byte-order mark included', async () => {
        const { socket, seen } = await relay(json(200, JSON.stringify({ version: VERSION })));
        const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# plan')]);
        await artifact.publishArtifact({ file: fileOf('plan.md', bytes), name: 'plan' }, { socket, deadlineMs: 1000 });
        const { body } = JSON.parse(seen[0]!.body) as { body: string };
        expect(Buffer.from(body, 'utf8').equals(bytes)).toBe(true);
    });

    it.each([
        [413, 'refused'],
        [423, 'stopping'],
    ])('reads a %i as %s and does not retry it', async (status, kind) => {
        const { socket, seen } = await relay(json(status, JSON.stringify({ error: 'no' })));
        const result = await artifact.publishArtifact(
            { file: fileOf('plan.md', 'x'), name: 'plan' },
            { socket, deadlineMs: 2000 }
        );
        expect(result.kind).toBe(kind);
        expect(seen).toHaveLength(1);
    });

    it('is absent where there is no proxy socket at all', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'artifact-none-'));
        dirs.push(dir);
        expect(
            await artifact.publishArtifact(
                { file: fileOf('plan.md', 'x'), name: 'plan' },
                { socket: join(dir, 'none.sock'), deadlineMs: 500 }
            )
        ).toEqual({ kind: 'absent' });
    });
});

describe('the artifact helper’s second verb, `submit-result`', () => {
    const PAYLOAD = { verdict: 'changes_requested', summary: 'two files need work', artifacts: [VERSION.id] };
    const kept = json(200, JSON.stringify({ submitted: true }));

    it('posts the file’s JSON object with the schema to /result and says it was kept', async () => {
        const { socket, seen } = await relay(kept);
        const file = fileOf('result.json', JSON.stringify(PAYLOAD));
        expect(await artifact.submitResult({ file }, { socket, deadlineMs: 2000 })).toEqual({ kind: 'submitted' });
        expect(seen[0]!.line).toBe('POST /result');
        expect(JSON.parse(seen[0]!.body)).toEqual({ schema: 'result/v1', payload: PAYLOAD });
        // The command itself, asynchronously: this process serves the socket it dials.
        const { stderr } = await promisify(execFile)(
            process.execPath,
            [ARTIFACT_MODULE, 'submit-result', file, '--schema', 'result/v1'],
            {
                env: { ...process.env, FACTORY_CONTROL_SOCKET: socket },
            }
        );
        expect(stderr).toMatch(/result submitted/);
        expect(JSON.parse(seen[1]!.body)).toEqual({ schema: 'result/v1', payload: PAYLOAD });
    });

    it('a lost answer is asked again with the same text until one comes: the board keeps the last submission', async () => {
        let calls = 0;
        const { socket, seen } = await relay((request, response) => {
            calls += 1;
            if (calls < 3) return request.socket.destroy();
            kept(request, response);
        });
        const result = await artifact.submitResult(
            { file: fileOf('r.json', '{"summary":"x"}') },
            { socket, deadlineMs: 5000 }
        );
        expect(result).toEqual({ kind: 'submitted' });
        expect(new Set(seen.map((s) => s.body)).size).toBe(1);
        expect(seen).toHaveLength(3);
    });

    it.each([
        ['a file that is not JSON', 'r.json', 'not json'],
        ['JSON that is not an object', 'r.json', '[1]'],
        ['bytes that are not UTF-8', 'r.json', Buffer.from([0xff, 0xfe, 0x7b, 0x7d])],
    ])('refuses %s before it is sent', async (_why, name, content) => {
        const { socket, seen } = await relay(kept);
        const result = await artifact.submitResult({ file: fileOf(name, content) }, { socket, deadlineMs: 500 });
        expect(result.kind).toBe('unusable');
        expect(seen).toEqual([]);
    });

    it('judges the payload, not the file: a pretty-printed file over 64 KiB whose JSON fits is sent', async () => {
        const { socket, seen } = await relay(kept);
        const data = Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [`k${i}`, i]));
        const payload = { summary: 'x', data };
        const pretty = JSON.stringify(payload, null, 8);
        expect(pretty.length).toBeGreaterThan(64 * 1024);
        expect(JSON.stringify(payload).length).toBeLessThan(64 * 1024);
        expect(await artifact.submitResult({ file: fileOf('r.json', pretty) }, { socket, deadlineMs: 2000 })).toEqual({
            kind: 'submitted',
        });
        expect(JSON.parse(seen[0]!.body)).toEqual({ schema: 'result/v1', payload });
    });

    it('bounds the read of the file separately, and refuses a payload whose JSON is over 64 KiB', async () => {
        const { socket, seen } = await relay(kept);
        const huge = fileOf('r.json', ' '.repeat(2 * 1024 * 1024) + '{"summary":"x"}');
        expect(await artifact.submitResult({ file: huge }, { socket, deadlineMs: 500 })).toMatchObject({
            kind: 'unusable',
        });
        const over = fileOf('r2.json', JSON.stringify({ summary: 'x', data: { t: 'y'.repeat(64 * 1024) } }, null, 2));
        expect(await artifact.submitResult({ file: over }, { socket, deadlineMs: 500 })).toMatchObject({
            kind: 'unusable',
            message: expect.stringContaining('as JSON'),
        });
        expect(seen).toEqual([]);
    });

    it('refuses a payload over 64 KiB and a schema that is no name before it is sent', async () => {
        const { socket, seen } = await relay(kept);
        const big = fileOf('r.json', JSON.stringify({ summary: 'x'.repeat(64 * 1024) }));
        expect(await artifact.submitResult({ file: big }, { socket, deadlineMs: 500 })).toMatchObject({
            kind: 'unusable',
        });
        expect(
            await artifact.submitResult({ file: fileOf('r.json', '{}'), schema: 'a b' }, { socket, deadlineMs: 500 })
        ).toMatchObject({ kind: 'unusable' });
        expect(seen).toEqual([]);
    });

    it.each([
        [422, 'refused'],
        [423, 'stopping'],
        [409, 'gone'],
        [501, 'unsupported'],
    ])('reads a %i as %s, carrying the board’s reason, and does not retry it', async (status, kind) => {
        const { socket, seen } = await relay(json(status, JSON.stringify({ error: 'summary is text' })));
        const result = await artifact.submitResult({ file: fileOf('r.json', '{}') }, { socket, deadlineMs: 2000 });
        expect(result.kind).toBe(kind);
        if (kind === 'refused') expect(result.message).toBe('summary is text');
        expect(seen).toHaveLength(1);
    });

    it('is absent where there is no proxy socket, and inconclusive when no answer comes by the deadline', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'result-none-'));
        dirs.push(dir);
        const file = fileOf('r.json', '{}');
        expect(await artifact.submitResult({ file }, { socket: join(dir, 'none.sock'), deadlineMs: 500 })).toEqual({
            kind: 'absent',
        });
        const { socket } = await relay(json(502, '{}'));
        expect(await artifact.submitResult({ file }, { socket, deadlineMs: 600 })).toEqual({ kind: 'inconclusive' });
    });
});
