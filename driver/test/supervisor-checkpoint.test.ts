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
 * The supervisor's finalize stage takes the attempt's checkpoint after the driver has
 * ordered the end — so after the publish — and before the report is final: it runs the checkpoint
 * script, uploads a header line then the script's parts as binary chunks through the driver's
 * control endpoint, and closes the stream with a manifest. The script is a fake here; its own
 * behaviour is `scripts-checkpoint.test.ts`.
 */
process.env.SUPERVISOR_NO_MAIN = '1';
const supervisor = createRequire(import.meta.url)('../src/scripts/supervisor.cjs') as {
    supervise: (env: Record<string, string>, log: (line: string) => void) => Promise<number>;
};

const TOKEN = 'tok-supervisor-secret';

interface Call {
    kind: 'chunk' | 'manifest';
    path: string;
    offset?: number;
    bytes?: Buffer;
    manifest?: Record<string, unknown>;
    at: number;
}

interface Driver {
    url: string;
    calls: Call[];
    reports: number;
    /** How the n-th checkpoint request (from 1) is answered. */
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
            if (request.method === 'PUT' && url.startsWith('/checkpoint/')) {
                const raw = await bodyOf(request);
                const path = url.split('?')[0]!;
                const call: Call = /^\/checkpoint\/(result-bundle\/)?chunk/.test(url)
                    ? {
                          kind: 'chunk',
                          path,
                          offset: Number(new URL(url, 'http://x').searchParams.get('offset')),
                          bytes: raw,
                          at: Date.now(),
                      }
                    : {
                          kind: 'manifest',
                          path,
                          manifest: JSON.parse(raw.toString()) as Record<string, unknown>,
                          at: Date.now(),
                      };
                driver.calls.push(call);
                const answer = driver.answer(driver.calls.length, call);
                return send(answer.status, answer.body ?? {});
            }
            return send(404, {});
        })();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    driver.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return driver;
}

/** A checkpoint script that writes `parts` into OUT_DIR and answers `verdict` (or raw stdout). */
function fakeScript(parts: Record<string, string>, verdict: string, before = ''): string {
    return `
        const fs = require('node:fs'); const path = require('node:path');
        fs.mkdirSync(process.env.OUT_DIR, { recursive: true });
        // Beside OUT_DIR, which the stage removes: the test reads it after the stage has finished.
        const seenAt = path.join(path.dirname(process.env.OUT_DIR), 'seen-env.json');
        fs.writeFileSync(seenAt + '.part', JSON.stringify(process.env));
        fs.renameSync(seenAt + '.part', seenAt);
        const parts = ${JSON.stringify(parts)};
        for (const [name, text] of Object.entries(parts)) fs.writeFileSync(path.join(process.env.OUT_DIR, name), text);
        const dir = process.env.OUT_DIR;
        ${before}
        const verdict = ${verdict};
        process.stdout.write(JSON.stringify(verdict) + '\\n');
    `;
}

/** Verdict source writing the header file in the script's directory (`dir`); the verdict carries its path, not the header. */
const headerAt = (header: object): string =>
    `(fs.writeFileSync(dir + '/header.json', JSON.stringify(${JSON.stringify(header)})), dir + '/header.json')`;

/** The verdict source for a script that made `names` in its directory (`dir`), complete. */
const completeVerdict = (names: string[]): string =>
    `({ ok: true, state: 'complete', cause: null, headerFile: ${headerAt({ version: 1, tip: 'a' })},
        parts: ${JSON.stringify(names)}.map((n) => ({ path: dir + '/' + n, bytes: require('node:fs').statSync(dir + '/' + n).size })) })`;

/**
 * One script for both runs the supervisor makes of it: the checkpoint (keeps its tip: `resultPending`) and, with
 * RESULT_ONLY, the result bundle, which first runs `before` (a hang or a failure) and answers `result`.
 */
function twoRunScript(result: string, before = ''): string {
    return `
        const fs = require('node:fs');
        const dir = process.env.OUT_DIR;
        fs.mkdirSync(dir, { recursive: true });
        if (process.env.RESULT_ONLY === '1') {
            ${before}
            fs.writeFileSync(dir + '/result.bundle', 'RESULT');
            process.stdout.write(JSON.stringify({ ok: true, result: ${result} }) + '\\n');
        } else {
            fs.writeFileSync(dir + '/bundle', 'BUNDLE');
            fs.writeFileSync(dir + '/header.json', JSON.stringify({ version: 1 }));
            process.stdout.write(JSON.stringify({ ok: true, state: 'complete', cause: null, headerFile: dir + '/header.json',
                parts: [{ path: dir + '/bundle', bytes: 6 }], resultPending: true }) + '\\n');
        }
    `;
}

function run(driver: Driver | null, script: string | null, env: Record<string, string> = {}, now?: () => number) {
    const root = mkdtempSync(join(tmpdir(), 'supervisor-checkpoint-'));
    dirs.push(root);
    for (const name of ['in', 'out', 'export', 'supervisor', 'gate', 'review']) mkdirSync(join(root, name));
    const outDir = join(root, 'task-checkpoint');
    const logs: string[] = [];
    const done = superviseTracked(
        supervisor,
        {
            FACTORY_CTL_ROOT: root,
            SUPERVISOR_TICK_MS: '10',
            SUPERVISOR_CONTROL_MS: '10',
            SUPERVISOR_AGENTLESS: '1',
            ...(driver ? { SUPERVISOR_CONTROL_URL: driver.url, SUPERVISOR_CONTROL_TOKEN: TOKEN } : {}),
            ...(script === null
                ? {}
                : {
                      [SUPERVISOR_ENV.checkpointScript]: script,
                      [SUPERVISOR_ENV.checkpointCheckout]: '/task/factory',
                      [SUPERVISOR_ENV.checkpointBranch]: 'factory/root',
                      [SUPERVISOR_ENV.checkpointDir]: outDir,
                      [SUPERVISOR_ENV.checkpointOpencodeDb]: '/task/.factory/opencode/root/opencode/opencode.db',
                  }),
            ...env,
        },
        (line) => logs.push(line),
        now ? { now } : {}
    );
    return { done, logs, outDir };
}

/** The environment the fake checkpoint script received, read after the stage; a missing file is a failure with the stage's log. */
function seenEnv(outDir: string, logs: string[]): Record<string, string> {
    const file = join(dirname(outDir), 'seen-env.json');
    if (!existsSync(file))
        throw new Error(`the checkpoint script left no seen-env.json; supervisor log:\n${logs.join('\n')}`);
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
}

describe('the supervisor’s finalize stage: the checkpoint', () => {
    it('uploads the header line then each part, in order, as binary chunks, and closes the stream complete', async () => {
        const driver = await startDriver();
        const script = fakeScript(
            { bundle: 'BUNDLE-BYTES', 'opencode.db': 'SQLITE' },
            completeVerdict(['bundle', 'opencode.db'])
        );

        const supervised = run(driver, script);

        expect(await supervised.done).toBe(SUPERVISOR_EXIT.finalized);
        const chunks = driver.calls.filter((c) => c.kind === 'chunk');
        const stream = Buffer.concat(chunks.map((c) => c.bytes!));
        const [header, ...rest] = stream.toString().split('\n');
        expect(JSON.parse(header!)).toMatchObject({ version: 1 });
        expect(rest.join('\n')).toBe('BUNDLE-BYTESSQLITE');
        // Each chunk sits at the offset the bytes before it add up to: a retry of one is the same bytes.
        let at = 0;
        for (const chunk of chunks) {
            expect(chunk.offset).toBe(at);
            at += chunk.bytes!.length;
        }
        const manifest = driver.calls.at(-1)!;
        expect(manifest.kind).toBe('manifest');
        expect(manifest.manifest).toMatchObject({ state: 'complete', terminalCause: null });
        expect(manifest.manifest).toEqual(
            expect.objectContaining({ startedAt: expect.any(String), finishedAt: expect.any(String) })
        );
        // The report was delivered before, the volume is left clean after.
        expect(driver.reports).toBe(1);
        expect(existsSync(supervised.outDir)).toBe(false);
    });

    it('the result bundle follows the checkpoint on its own stream', async () => {
        const driver = await startDriver();

        const supervised = run(
            driver,
            twoRunScript("{ state: 'complete', cause: null, path: dir + '/result.bundle', bytes: 6 }")
        );
        await supervised.done;

        const paths = driver.calls.map((c) => c.path);
        expect(paths.indexOf('/checkpoint/manifest')).toBeLessThan(paths.indexOf('/checkpoint/result-bundle/chunk'));
        expect(paths.at(-1)).toBe('/checkpoint/result-bundle/manifest');
        const chunks = driver.calls.filter((c) => c.path === '/checkpoint/result-bundle/chunk');
        expect(Buffer.concat(chunks.map((c) => c.bytes!)).toString()).toBe('RESULT');
        expect(driver.calls.at(-1)!.manifest).toMatchObject({ state: 'complete', terminalCause: null });
        expect(driver.calls.find((c) => c.path === '/checkpoint/manifest')!.manifest).toMatchObject({
            state: 'complete',
        });
        expect(existsSync(supervised.outDir)).toBe(false);
    });

    it('a truncated result bundle closes with its cause and no bytes', async () => {
        const driver = await startDriver();

        await run(driver, twoRunScript("{ state: 'truncated', cause: 'result_bundle_cap', path: null, bytes: 0 }"))
            .done;

        expect(driver.calls.some((c) => c.path === '/checkpoint/result-bundle/chunk')).toBe(false);
        expect(driver.calls.at(-1)).toMatchObject({
            path: '/checkpoint/result-bundle/manifest',
            manifest: { state: 'truncated', terminalCause: 'result_bundle_cap' },
        });
    });

    it('a result bundle step that hangs past its own bound leaves the checkpoint complete and records the timeout', async () => {
        const driver = await startDriver();
        const hang = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);';

        const supervised = run(driver, twoRunScript('null', hang), { [SUPERVISOR_ENV.resultBundleMs]: '400' });

        expect(await supervised.done).toBe(SUPERVISOR_EXIT.finalized);
        expect(driver.calls.find((c) => c.path === '/checkpoint/manifest')!.manifest).toMatchObject({
            state: 'complete',
            terminalCause: null,
        });
        expect(driver.calls.some((c) => c.path === '/checkpoint/result-bundle/chunk')).toBe(false);
        expect(driver.calls.at(-1)).toMatchObject({
            path: '/checkpoint/result-bundle/manifest',
            manifest: { state: 'truncated', terminalCause: 'result_bundle_timeout' },
        });
        expect(driver.reports).toBe(1);
    });

    it('a result bundle step that fails records its cause and never touches the checkpoint', async () => {
        const driver = await startDriver();

        await run(
            driver,
            twoRunScript('null', 'process.stdout.write(\'{"ok":false,"reason":"x"}\\n\'); process.exit(0);')
        ).done;

        expect(driver.calls.find((c) => c.path === '/checkpoint/manifest')!.manifest).toMatchObject({
            state: 'complete',
        });
        expect(driver.calls.at(-1)).toMatchObject({
            path: '/checkpoint/result-bundle/manifest',
            manifest: { state: 'truncated', terminalCause: 'result_bundle_failed' },
        });
    });

    it('cuts a part into bounded chunks', async () => {
        const driver = await startDriver();
        // Made by the script: a megabyte-sized part cannot ride an environment variable.
        const script = fakeScript(
            {},
            completeVerdict(['bundle']),
            "require('node:fs').writeFileSync(dir + '/bundle', 'x'.repeat(2500000));"
        );

        await run(driver, script).done;

        const chunks = driver.calls.filter((c) => c.kind === 'chunk');
        expect(chunks.length).toBeGreaterThanOrEqual(3);
        for (const chunk of chunks) expect(chunk.bytes!.length).toBeLessThanOrEqual(1_048_576);
        expect(Buffer.concat(chunks.map((c) => c.bytes!)).length).toBeGreaterThan(2_500_000);
    });

    it('uploads no bytes of a truncated checkpoint: the header alone, the stream closed truncated', async () => {
        const driver = await startDriver();
        const script = fakeScript(
            {},
            "({ ok: true, state: 'truncated', cause: 'checkpoint_cap', headerFile: " +
                headerAt({ version: 1, truncated: true }) +
                ', parts: [] })'
        );

        await run(driver, script).done;

        const chunks = driver.calls.filter((c) => c.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        expect(JSON.parse(chunks[0]!.bytes!.toString())).toEqual({ version: 1, truncated: true });
        expect(driver.calls.at(-1)!.manifest).toMatchObject({ state: 'truncated', terminalCause: 'checkpoint_cap' });
    });

    it('hands the script its tree, branch, directory and database, and none of the supervisor’s credentials', async () => {
        const driver = await startDriver();
        const script = fakeScript({ bundle: 'b' }, completeVerdict(['bundle']));
        const supervised = run(driver, script);
        const dir = supervised.outDir;
        await supervised.done;
        const seen = seenEnv(supervised.outDir, supervised.logs);

        expect(seen).toMatchObject({
            CHECKOUT: '/task/factory',
            BRANCH: 'factory/root',
            OUT_DIR: dir,
            OPENCODE_DB: '/task/.factory/opencode/root/opencode/opencode.db',
        });
        expect(Object.keys(seen).filter((name) => name.startsWith('SUPERVISOR_'))).toEqual([]);
    });

    it('keeps the script’s seen environment beside the checkpoint directory after the stage removes it', async () => {
        const driver = await startDriver();
        const supervised = run(driver, fakeScript({ bundle: 'b' }, completeVerdict(['bundle'])));
        await supervised.done;
        expect(existsSync(supervised.outDir)).toBe(false);
        expect(existsSync(join(dirname(supervised.outDir), 'seen-env.json'))).toBe(true);
    });

    it('checkpoints a treeless OpenCode run: the script gets the database and no CHECKOUT, and the stream closes complete', async () => {
        const driver = await startDriver();
        const script = fakeScript({ 'opencode.db': 'SQLITE' }, completeVerdict(['opencode.db']));
        const supervised = run(driver, script, {
            [SUPERVISOR_ENV.checkpointCheckout]: '',
            [SUPERVISOR_ENV.checkpointBranch]: '',
        });
        await supervised.done;
        const seen = seenEnv(supervised.outDir, supervised.logs);

        expect(seen).toMatchObject({ OPENCODE_DB: '/task/.factory/opencode/root/opencode/opencode.db' });
        expect(seen).not.toHaveProperty('CHECKOUT');
        expect(seen).not.toHaveProperty('BRANCH');
        const stream = Buffer.concat(driver.calls.filter((c) => c.kind === 'chunk').map((c) => c.bytes!));
        expect(stream.toString().endsWith('\nSQLITE')).toBe(true);
        expect(driver.calls.at(-1)!.manifest).toMatchObject({ state: 'complete' });
    });

    it('retries a chunk the board could not take until it is stored', async () => {
        const driver = await startDriver();
        driver.answer = (n) =>
            n <= 2 ? { status: 502, body: { error: 'board down' } } : { status: 200, body: { result: 'stored' } };

        await run(driver, fakeScript({ bundle: 'b' }, completeVerdict(['bundle']))).done;

        const chunks = driver.calls.filter((c) => c.kind === 'chunk');
        expect(chunks.slice(0, 3).map((c) => c.offset)).toEqual([0, 0, 0]);
        expect(driver.calls.at(-1)!.manifest).toMatchObject({ state: 'complete' });
    });

    it('stops at the board’s refusal and closes the stream truncated with the board’s cause', async () => {
        const driver = await startDriver();
        driver.answer = (_n, call) =>
            call.kind === 'chunk'
                ? { status: 413, body: { cause: 'stream_cap' } }
                : { status: 200, body: { result: 'stored' } };

        await run(driver, fakeScript({ bundle: 'b' }, completeVerdict(['bundle']))).done;

        expect(driver.calls.filter((c) => c.kind === 'chunk')).toHaveLength(1);
        expect(driver.calls.at(-1)!.manifest).toMatchObject({ state: 'truncated', terminalCause: 'stream_cap' });
    });

    it('gives up at an absolute wall-clock deadline when the driver keeps failing, and still finalizes', async () => {
        const driver = await startDriver();
        // Long enough that the checkpoint script's own step timeout (the same value) never fires under host load:
        // only the controlled signal below ends the upload.
        const deadlineMs = 60_000;
        // The deadline is a real timer (`AbortSignal.timeout`) plus the injected clock: both are held
        // open until the driver has refused two calls, then expire together — never by host load.
        const deadline = new AbortController();
        let expired = false;
        const realTimeout = AbortSignal.timeout.bind(AbortSignal);
        vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
            ms === deadlineMs ? deadline.signal : realTimeout(ms)
        );
        driver.answer = (n) => {
            if (n >= 2) {
                expired = true;
                deadline.abort();
            }
            return { status: 502, body: { error: 'board down' } };
        };
        const startedAt = Date.now();

        const supervised = run(
            driver,
            fakeScript({ bundle: 'b' }, completeVerdict(['bundle'])),
            { [SUPERVISOR_ENV.checkpointMs]: String(deadlineMs) },
            () => (expired ? startedAt + 10 * deadlineMs : startedAt)
        );

        expect(await supervised.done).toBe(SUPERVISOR_EXIT.finalized);
        // Event-based: the deadline fired only after the driver refused twice, and finalize followed.
        const log = supervised.logs.join('\n');
        expect(expired, log).toBe(true);
        expect(driver.calls.length, log).toBeGreaterThanOrEqual(2);
        expect(driver.calls.every((c) => c.kind === 'chunk' || c.kind === 'manifest')).toBe(true);
        expect(existsSync(supervised.outDir)).toBe(false);
    });

    it('a stop during the checkpoint script kills its child, so the supervisor settles promptly', async () => {
        const driver = await startDriver();
        const sleeping = `fs.writeFileSync(dir + '/sleeping', '1'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);`;
        const supervised = run(driver, fakeScript({ bundle: 'b' }, completeVerdict(['bundle']), sleeping), {
            [SUPERVISOR_ENV.checkpointMs]: '120000',
        });
        for (let i = 0; i < 600 && !existsSync(join(supervised.outDir, 'sleeping')); i++) {
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(existsSync(join(supervised.outDir, 'sleeping'))).toBe(true);

        // Rejects if the supervisor has not settled within the tracker's bound of the stop.
        await stopSupervisors();
        await supervised.done;
        expect(supervised.logs.some((line) => line.includes('checkpoint: not taken'))).toBe(true);
    });

    it('uploads nothing where the script failed or found no tree, and nothing where none is configured', async () => {
        for (const script of [
            fakeScript({}, "({ ok: false, reason: 'git add failed' })"),
            fakeScript({}, "({ ok: true, state: 'none' })"),
            null,
        ]) {
            const driver = await startDriver();
            const supervised = run(driver, script);
            expect(await supervised.done).toBe(SUPERVISOR_EXIT.finalized);
            expect(driver.calls).toEqual([]);
        }
    });
});
