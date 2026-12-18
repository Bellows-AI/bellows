import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { SUPERVISOR_ENV, SUPERVISOR_EXIT } from '../src/supervisor-contract.js';
import { liveSupervisors, stopSupervisors, superviseTracked } from './fixtures/supervisor-tracker.js';

/**
 * The supervisor's finalize stage takes a replay run's diff after the checkpoint: it runs the replay-diff script
 * as a `tokenless` step, uploads the file it wrote as chunks on `/checkpoint/replay-diff/*` through the driver's
 * control endpoint and closes the stream with a manifest. The script is a fake here; its own behaviour is
 * `scripts-replay-diff.test.ts`.
 */
process.env.SUPERVISOR_NO_MAIN = '1';
const supervisor = createRequire(import.meta.url)('../src/scripts/supervisor.cjs') as {
    supervise: (env: Record<string, string>, log: (line: string) => void) => Promise<number>;
};

const TOKEN = 'tok-supervisor-secret';

interface Call {
    kind: 'chunk' | 'manifest';
    offset?: number;
    bytes?: Buffer;
    manifest?: Record<string, unknown>;
}

interface Driver {
    url: string;
    calls: Call[];
    reports: number;
    /** How the n-th replay-diff request (from 1) is answered. */
    answer: (n: number, call: Call) => { status: number; body?: unknown };
}

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
    for (const server of servers.splice(0)) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
afterEach(stopSupervisors);
afterEach(() => vi.restoreAllMocks());
afterEach(() => vi.unstubAllEnvs());
afterAll(() => expect(liveSupervisors()).toBe(0));

const bodyOf = (request: IncomingMessage): Promise<Buffer> =>
    new Promise((resolve) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => resolve(Buffer.concat(chunks)));
    });

/** A driver that releases nothing and orders `finish` once the supervisor has reported. */
async function startDriver(): Promise<Driver> {
    let finishOrdered = false;
    const driver: Driver = {
        url: '',
        calls: [],
        reports: 0,
        answer: () => ({ status: 200, body: { result: 'stored' } }),
    };
    const server = createServer((request, response) => {
        void (async () => {
            const send = (status: number, body: unknown) => {
                response.writeHead(status, { 'content-type': 'application/json' });
                response.end(JSON.stringify(body));
            };
            if (request.headers.authorization !== `Bearer ${TOKEN}`) return send(401, {});
            const url = request.url ?? '';
            if (request.method === 'GET' && url === '/control') return send(200, { stop: false, kill: false });
            if (request.method === 'GET' && url.startsWith('/step?')) {
                if (driver.reports > 0 && !finishOrdered) {
                    finishOrdered = true;
                    return send(200, {
                        step: { id: 'finish', invocation: 'i-1', kind: 'finish', argv: [], env: {}, timeoutMs: 1000 },
                    });
                }
                await new Promise((resolve) => setTimeout(resolve, 10));
                return send(200, {});
            }
            if (request.method === 'POST' && url === '/report') {
                await bodyOf(request);
                driver.reports += 1;
                return send(200, {});
            }
            if (request.method === 'PUT' && url.startsWith('/checkpoint/replay-diff/')) {
                const raw = await bodyOf(request);
                const call: Call = url.includes('/chunk')
                    ? {
                          kind: 'chunk',
                          offset: Number(new URL(url, 'http://x').searchParams.get('offset')),
                          bytes: raw,
                      }
                    : { kind: 'manifest', manifest: JSON.parse(raw.toString()) as Record<string, unknown> };
                driver.calls.push(call);
                const answer = driver.answer(driver.calls.length, call);
                return send(answer.status, answer.body ?? {});
            }
            if (request.method === 'PUT' && url.startsWith('/checkpoint/')) {
                await bodyOf(request);
                return send(200, {});
            }
            return send(404, {});
        })();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    driver.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return driver;
}

function fakeScript(text: string, verdict: { state: string; cause: string | null }): string {
    return `
        const fs = require('node:fs'); const path = require('node:path');
        fs.mkdirSync(process.env.OUT_DIR, { recursive: true });
        const seenAt = path.join(path.dirname(process.env.OUT_DIR), 'seen-env.json');
        fs.writeFileSync(seenAt, JSON.stringify(process.env));
        const file = process.env.OUT_DIR + '/replay-diff.txt';
        fs.writeFileSync(file, ${JSON.stringify(text)});
        process.stdout.write(JSON.stringify({ ok: true, state: ${JSON.stringify(verdict.state)}, cause: ${JSON.stringify(verdict.cause)}, file }) + '\\n');
    `;
}

function run(driver: Driver, script: string | null, env: Record<string, string> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'supervisor-replay-diff-'));
    dirs.push(root);
    for (const name of ['in', 'out', 'export', 'supervisor', 'gate', 'review']) mkdirSync(join(root, name));
    const outDir = join(root, 'task-replay-diff');
    const logs: string[] = [];
    const done = superviseTracked(
        supervisor,
        {
            FACTORY_CTL_ROOT: root,
            SUPERVISOR_TICK_MS: '10',
            SUPERVISOR_CONTROL_MS: '10',
            SUPERVISOR_AGENTLESS: '1',
            SUPERVISOR_CONTROL_URL: driver.url,
            SUPERVISOR_CONTROL_TOKEN: TOKEN,
            ...(script === null
                ? {}
                : {
                      [SUPERVISOR_ENV.replayDiffScript]: script,
                      [SUPERVISOR_ENV.replayDiffCheckout]: '/task/factory',
                      [SUPERVISOR_ENV.replayDiffStart]: 'a'.repeat(40),
                      [SUPERVISOR_ENV.replayDiffDir]: outDir,
                      [SUPERVISOR_ENV.replayDiffMs]: '30000',
                  }),
            ...env,
        },
        (line) => logs.push(line)
    );
    return { done, logs, outDir };
}

/** The environment the fake script received, read after the stage; a missing file is a failure with the stage's log. */
function seenEnv(outDir: string, logs: string[]): Record<string, string> {
    const file = join(dirname(outDir), 'seen-env.json');
    if (!existsSync(file)) throw new Error(`the script left no seen-env.json; supervisor log:\n${logs.join('\n')}`);
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
}

const TEXT = '# replay-diff v1 start=aaaa files=1 patch=included\n a.txt | 1 +\n\ndiff --git a/a.txt b/a.txt\n';

describe('the supervisor’s finalize stage: the replay diff', () => {
    it('uploads the diff file in order on the replay-diff routes and closes the stream complete', async () => {
        const driver = await startDriver();

        const supervised = run(driver, fakeScript(TEXT, { state: 'complete', cause: null }));

        expect(await supervised.done).toBe(SUPERVISOR_EXIT.finalized);
        const chunks = driver.calls.filter((c) => c.kind === 'chunk');
        expect(Buffer.concat(chunks.map((c) => c.bytes!)).toString()).toBe(TEXT);
        let at = 0;
        for (const chunk of chunks) {
            expect(chunk.offset).toBe(at);
            at += chunk.bytes!.length;
        }
        const last = driver.calls.at(-1)!;
        expect(last.kind).toBe('manifest');
        expect(last.manifest).toMatchObject({ state: 'complete', terminalCause: null });
        expect(driver.reports).toBe(1);
        expect(existsSync(supervised.outDir)).toBe(false);
    });

    it('closes the stream truncated with the script cause above the cap', async () => {
        const driver = await startDriver();

        const supervised = run(driver, fakeScript(TEXT, { state: 'truncated', cause: 'replay_diff_cap' }));

        expect(await supervised.done).toBe(SUPERVISOR_EXIT.finalized);
        expect(driver.calls.at(-1)!.manifest).toMatchObject({ state: 'truncated', terminalCause: 'replay_diff_cap' });
    });

    it('records the board refusal and an upload failure without failing the attempt', async () => {
        const refused = await startDriver();
        refused.answer = (_n, call) =>
            call.kind === 'chunk'
                ? { status: 413, body: { cause: 'stream_cap' } }
                : { status: 200, body: { result: 'stored' } };
        const first = run(refused, fakeScript(TEXT, { state: 'complete', cause: null }));

        expect(await first.done).toBe(SUPERVISOR_EXIT.finalized);
        expect(refused.calls.at(-1)!.manifest).toMatchObject({ state: 'truncated', terminalCause: 'stream_cap' });

        const failing = await startDriver();
        failing.answer = (_n, call) =>
            call.kind === 'chunk' ? { status: 400 } : { status: 200, body: { result: 'stored' } };
        const second = run(failing, fakeScript(TEXT, { state: 'complete', cause: null }));

        expect(await second.done).toBe(SUPERVISOR_EXIT.finalized);
        expect(failing.calls.at(-1)!.manifest).toMatchObject({ state: 'partial', terminalCause: 'upload_failed' });
    });

    it('uploads nothing where the script failed or none is configured', async () => {
        const driver = await startDriver();
        const failed = run(
            driver,
            `process.stdout.write(JSON.stringify({ ok: false, reason: 'the start revision is not in the tree' }) + '\\n');`
        );

        expect(await failed.done).toBe(SUPERVISOR_EXIT.finalized);
        expect(driver.calls).toEqual([]);
        expect(failed.logs.some((l) => l.includes('replay-diff: not taken: the start revision is not in the tree'))).toBe(
            true
        );

        const quiet = await startDriver();
        const none = run(quiet, null);

        expect(await none.done).toBe(SUPERVISOR_EXIT.finalized);
        expect(quiet.calls).toEqual([]);
    });

    it('spawns the diff script without the gateway credential', async () => {
        // The image the suite runs in may carry git settings of its own, which every step inherits: clear them so the
        // assertion sees only what the supervisor adds.
        for (const name of Object.keys(process.env).filter((key) => key.startsWith('GIT_CONFIG_'))) {
            vi.stubEnv(name, undefined);
        }
        const driver = await startDriver();

        const supervised = run(driver, fakeScript(TEXT, { state: 'complete', cause: null }), {
            SUPERVISOR_GATEWAY_URL: 'http://gateway.test:8081',
            SUPERVISOR_GATEWAY_TOKEN: 'gwt_replaydiff_secret',
        });

        expect(await supervised.done).toBe(SUPERVISOR_EXIT.finalized);
        const seen = seenEnv(supervised.outDir, supervised.logs);
        expect(seen).not.toHaveProperty('GIT_CONFIG_COUNT');
        expect(JSON.stringify(seen)).not.toContain('gwt_replaydiff_secret');
    });
});
