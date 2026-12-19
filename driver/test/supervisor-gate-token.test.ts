import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { gateGithubScript, gateShellScript } from '../src/container-scripts.js';
import { GATE_FILES, MAILBOX_FILES, MAILBOXES } from '../src/supervisor-contract.js';
import { withoutGateEnv } from './fixtures/gate-env.js';
import { liveSupervisors, stopSupervisors, superviseTracked } from './fixtures/supervisor-tracker.js';

/*
 * The whole path of a gate's GitHub token ask: the real supervisor.cjs in-process, a fake
 * driver that mints a token per `POST /gate-token`, and the gate container's loop PLAYED in JS (the
 * real one ends every process of its user): it puts the real helper first on the PATH (`FACTORY_GATE_BIN`) and runs
 * each request under the real gate shell. A fake `gh` records the `GH_TOKEN` it was handed.
 */
process.env.SUPERVISOR_NO_MAIN = '1';
const supervisor = createRequire(import.meta.url)('../src/scripts/supervisor.cjs') as {
    supervise(env: Record<string, string>, log: (line: string) => void): Promise<number>;
};

const HANG_GUARD_MS = 25_000;
const CONTROL_TOKEN = 'control-secret';
const WORKTREE = '/workspaces/org/44444444-4444-4444-8444-444444444444/.worktrees/55555555-5555-4555-8555-555555555555';

interface StepAnswer {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    tokenAskUnanswered?: true;
}

const servers: Server[] = [];
const dirs: string[] = [];
const timers: NodeJS.Timeout[] = [];
// A gate child is gone once `close` fires: its pipes are shut, so nothing of it writes under a dir this
// file removes. Killing is only the request; the teardown awaits the close before any dir goes.
const closes: Promise<void>[] = [];
const gates: ChildProcess[] = [];
let tearingDown = false;
afterEach(async () => {
    tearingDown = true;
    try {
        await teardown();
    } finally {
        tearingDown = false;
    }
});
async function teardown() {
    for (const timer of timers.splice(0)) clearInterval(timer);
    await stopSupervisors();
    for (const gate of gates.splice(0)) {
        try {
            if (gate.pid !== undefined) process.kill(-gate.pid, 'SIGKILL');
        } catch {
            // already gone with its group
        }
    }
    await Promise.all(closes.splice(0));
    for (const server of servers.splice(0)) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
afterAll(() => expect(liveSupervisors()).toBe(0));

/*
 * The helper and the image's `gh` are written and executed once per file, not per case: the first exec of a
 * freshly written script is the slow step under load (seconds, against 13 ms for the second), and every case
 * paid it before its gate could ask. Each case still has its own record file, handed over as GH_RECORD.
 */
let shared = { root: '', bin: '', fakeReal: '' };
const PAIR_TOKEN = `gwt_${'E'.repeat(43)}`;
const PAIR_URL = 'http://gateway.test:8081';
beforeAll(() => {
    const root = mkdtempSync(join(tmpdir(), 'gate-token-stubs-'));
    shared = { root, bin: join(root, 'bin'), fakeReal: join(root, 'real-bin') };
    mkdirSync(shared.bin);
    mkdirSync(shared.fakeReal);
    // The supervisor's own relay, a stub that records where it ran from and the pair it was handed.
    writeFileSync(
        join(root, 'gh-relay.cjs'),
        "#!/usr/bin/env node\nrequire('node:fs').appendFileSync(process.env.GH_RECORD, [process.argv[1], process.env.FACTORY_GH_GATEWAY_URL, process.env.FACTORY_GH_GATEWAY_TOKEN].join(' ') + '\\n');\nconsole.log('gh-sees=' + process.env.FACTORY_GH_GATEWAY_TOKEN);\nconsole.log('client=' + require('node:fs').existsSync(require('node:path').join(__dirname, 'gateway-client.cjs')));\nconsole.log('git=' + require('node:fs').existsSync(require('node:path').join(__dirname, 'gh-git.sh')));\n"
    );
    writeFileSync(join(root, 'gateway-client.cjs'), "'use strict';\n");
    writeFileSync(join(root, 'gh-git.sh'), '#!/bin/sh\n');
    // The image's own `gh`: records the token it was handed, and prints it so a leak would show in the output.
    writeFileSync(
        join(shared.fakeReal, 'gh'),
        `#!/bin/sh\nprintf '%s\\n' "$GH_TOKEN" >> "$GH_RECORD"\nprintf 'gh-sees=%s\\n' "$GH_TOKEN"\n`
    );
    chmodSync(join(shared.fakeReal, 'gh'), 0o755);
    writeFileSync(join(shared.bin, 'gh'), gateGithubScript);
    chmodSync(join(shared.bin, 'gh'), 0o700);
    // Paid here, under the hook's own bound, instead of inside the first case.
    // Outside any gate: inherited from a gate this suite runs in, the mailbox would make the helper ask and wait.
    const warm = { env: { ...withoutGateEnv(process.env), GH_RECORD: '/dev/null' }, stdio: 'ignore' } as const;
    execFileSync(join(shared.fakeReal, 'gh'), warm);
    spawnSync(join(shared.bin, 'gh'), warm); // refuses with no mailbox: the exec is the point
});
afterAll(() => rmSync(shared.root, { recursive: true, force: true }));

const readBody = (request: IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
        let text = '';
        request.on('data', (chunk: Buffer) => (text += chunk.toString()));
        request.on('end', () => resolve(text));
    });

/** The driver's run-control endpoint. */
async function startDriver() {
    const waiting = new Map<string, { promise: Promise<StepAnswer>; resolve: (answer: StepAnswer) => void }>();
    /** The answer of a step as an event: resolved by the POST /step/<id> handler, whenever it comes. */
    const waiter = (id: string) => {
        let entry = waiting.get(id);
        if (!entry) {
            let resolve!: (answer: StepAnswer) => void;
            const promise = new Promise<StepAnswer>((done) => (resolve = done));
            entry = { promise, resolve };
            waiting.set(id, entry);
        }
        return entry;
    };
    const driver = {
        url: '',
        queue: [] as unknown[],
        waiter,
        answerBodies: [] as string[],
        timeline: [] as string[],
    };
    const mark = (event: string) => driver.timeline.push(`${Math.round(performance.now())}ms ${event}`);
    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
        void (async () => {
            const send = (status: number, body: unknown) => {
                response.writeHead(status, { 'content-type': 'application/json' });
                response.end(JSON.stringify(body));
            };
            const url = request.url ?? '';
            if (request.method === 'GET' && url === '/control') return send(200, { stop: false, kill: false });
            if (request.method === 'GET' && url.startsWith('/step?')) {
                const next = driver.queue.shift();
                if (next) {
                    mark('GET /step hands the step out');
                    return send(200, { step: next });
                }
                await new Promise((resolve) => setTimeout(resolve, 20));
                return send(200, {});
            }
            if (request.method === 'POST' && url.startsWith('/step/')) {
                const body = await readBody(request);
                mark('POST /step answered');
                driver.answerBodies.push(body);
                const id = decodeURIComponent(url.slice('/step/'.length));
                const answer = JSON.parse(body) as StepAnswer;
                waiter(id).resolve(answer);
                return send(200, { ok: true });
            }
            if (request.method === 'POST' && url === '/report') {
                await readBody(request);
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

/** A gate wired as the kubernetes sidecar and the docker container wire it, and a supervisor serving it. */
function startGate(driver: Awaited<ReturnType<typeof startDriver>>, env: Record<string, string> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'gate-token-'));
    dirs.push(root);
    const box = Object.fromEntries(
        Object.entries(MAILBOXES).map(([name, mailbox]) => [name, join(root, mailbox.path.split('/').pop()!)])
    ) as Record<keyof typeof MAILBOXES, string>;
    for (const path of Object.values(box)) mkdirSync(path, { recursive: true });
    const gate = box.gate;
    const { bin, fakeReal } = shared;
    const record = join(root, 'gh-record');
    for (const sub of [GATE_FILES.requests, GATE_FILES.running, GATE_FILES.done])
        mkdirSync(join(gate, sub), { recursive: true });

    const serve = (id: string) => {
        const running = join(gate, GATE_FILES.running, id);
        driver.timeline.push(`${Math.round(performance.now())}ms gate loop serve() starts`);
        const file = (name: string) => readFileSync(join(running, name), 'utf8');
        const requestEnv = Object.fromEntries(
            file(GATE_FILES.env)
                .split('\n')
                .filter(Boolean)
                .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
        );
        rmSync(join(running, GATE_FILES.env));
        const child = spawn('sh', ['-c', gateShellScript, 'gate', file(GATE_FILES.command)], {
            cwd: root,
            detached: true,
            env: {
                PATH: `${bin}:${fakeReal}:${process.env.PATH}`,
                HOME: root,
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_TERMINAL_PROMPT: '0',
                GH_RECORD: record,
                FACTORY_GATE_ASK_SECONDS: '2',
                ...requestEnv,
                FACTORY_GATE_RUN: running,
                FACTORY_GATE_BIN: bin,
                ...env,
            },
        });
        let output = '';
        child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
        child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
        gates.push(child);
        closes.push(new Promise<void>((resolve) => child.once('close', () => resolve())));
        child.on('close', (code) => {
            driver.timeline.push(`${Math.round(performance.now())}ms gate child closed (${code})`);
            // A teardown kills the child and removes the dirs after this: there is nobody left to answer.
            if (tearingDown) return;
            writeFileSync(join(running, GATE_FILES.output), output);
            writeFileSync(join(running, 'exit.tmp'), `${code ?? 137}\n`);
            renameSync(join(running, 'exit.tmp'), join(running, GATE_FILES.exit));
            renameSync(running, join(gate, GATE_FILES.done, id));
        });
    };
    const seen = new Set<string>();
    timers.push(
        setInterval(() => {
            writeFileSync(join(gate, GATE_FILES.alive), '');
            for (const kind of ['asks', 'answers']) {
                for (const running of readdirSync(join(gate, GATE_FILES.running))) {
                    let names: string[] = [];
                    try {
                        names = readdirSync(join(gate, GATE_FILES.running, running, kind)).filter(
                            (n) => !n.startsWith('.')
                        );
                    } catch {
                        // the request moved to done under the read
                    }
                    for (const n of names) {
                        const key = `${kind}/${n}`;
                        if (!seen.has(key)) {
                            seen.add(key);
                            driver.timeline.push(`${Math.round(performance.now())}ms ${kind} file ${n} appears`);
                        }
                    }
                }
            }
            for (const id of readdirSync(join(gate, GATE_FILES.requests))) {
                renameSync(join(gate, GATE_FILES.requests, id), join(gate, GATE_FILES.running, id));
                serve(id);
            }
        }, 10)
    );
    const logs: string[] = [];
    const done = superviseTracked(
        supervisor,
        {
            FACTORY_CTL_ROOT: root,
            SUPERVISOR_TICK_MS: '10',
            SUPERVISOR_CONTROL_MS: '10',
            SUPERVISOR_AGENTLESS: '1',
            SUPERVISOR_GATE: '1',
            SUPERVISOR_CONTROL_URL: driver.url,
            SUPERVISOR_CONTROL_TOKEN: CONTROL_TOKEN,
            SUPERVISOR_GH_RELAY_FILE: join(shared.root, 'gh-relay.cjs'),
            SUPERVISOR_GATEWAY_CLIENT_FILE: join(shared.root, 'gateway-client.cjs'),
            SUPERVISOR_GH_GIT_FILE: join(shared.root, 'gh-git.sh'),
            SUPERVISOR_GATEWAY_TOKEN: PAIR_TOKEN,
            SUPERVISOR_GATEWAY_URL: PAIR_URL,
            ...env,
        },
        (line) => logs.push(line),
        {}
    );
    const order = (id: string, command: string) =>
        driver.queue.push({
            id,
            invocation: 'i-1',
            kind: 'gate',
            argv: [command],
            cwd: WORKTREE,
            env: {},
            timeoutMs: 20_000,
        });
    // The answer is the POST /step/<id> event. The guard only turns a hang into a failure that carries the
    // timeline: it sits under vitest's own bound and no case reaches it unless something is stuck.
    const answerOf = (id: string): Promise<StepAnswer> =>
        new Promise((resolve, reject) => {
            const guard = setTimeout(
                () => reject(new Error(`no answer for ${id}: ${logs.join(' | ')}\n${driver.timeline.join('\n')}`)),
                HANG_GUARD_MS
            );
            void driver.waiter(id).promise.then((answer) => {
                clearTimeout(guard);
                resolve(answer);
            });
        });
    const recorded = () => (existsSync(record) ? readFileSync(record, 'utf8').split('\n').filter(Boolean) : []);
    const ledger = () => {
        const dir = join(box.supervisor, MAILBOX_FILES.steps);
        return readdirSync(dir)
            .map((name) => readFileSync(join(dir, name), 'utf8'))
            .join('\n');
    };
    /** The request's `answers` directory moves to `done` with it: make it writable again so the temp dir can go. */
    const restoreAnswers = (id: string) => {
        for (const sub of [GATE_FILES.running, GATE_FILES.done]) {
            try {
                chmodSync(join(gate, sub, id, 'answers'), 0o755);
            } catch {
                // not there (any more)
            }
        }
    };
    return { order, answerOf, recorded, ledger, done, logs, restoreAnswers };
}

describe('a gate asks for the gateway pair through its mailbox', () => {
    it('answers a gate ask with the gateway pair and stages the relay beside the mailbox', async () => {
        const driver = await startDriver();
        const gate = startGate(driver);
        gate.order('gate-1', 'gh; exit 0');
        const answer = await gate.answerOf('gate-1');
        const lines = gate.recorded();
        expect(lines, 'gateway').toHaveLength(1);
        const [path, url, token] = lines[0]!.split(' ');
        expect(path).toMatch(/\/running\/gate-1\/gh-relay\.cjs$/);
        expect(url).toBe(PAIR_URL);
        expect(token).toBe(PAIR_TOKEN);
        expect(answer.stdout).toContain('client=true');
        expect(answer.stdout).toContain('git=true');
    });

    it('redacts the gateway token it handed out from the gate output and the ledger', async () => {
        const driver = await startDriver();
        const gate = startGate(driver);
        gate.order('gate-1', 'gh; gh');
        const answer = await gate.answerOf('gate-1');
        expect(answer.stdout, 'gateway').toContain('gh-sees=[redacted]');
        expect(driver.answerBodies.join('')).not.toContain(PAIR_TOKEN);
        expect(gate.ledger()).not.toContain(PAIR_TOKEN);
    });

    it.skipIf(process.getuid?.() === 0)('gives the run no verdict when an answer cannot be written', async () => {
        const driver = await startDriver();
        const gate = startGate(driver);
        gate.order('gate-1', 'chmod 555 "$FACTORY_GATE_RUN/answers"; gh; exit 0');
        try {
            const answer = await gate.answerOf('gate-1');
            expect(gate.logs.join('\n')).toContain('ask not answered: EACCES');
            expect(answer.exitCode).toBeNull();
            expect(answer.tokenAskUnanswered).toBe(true);
            expect(gate.recorded()).toEqual([]);
        } finally {
            gate.restoreAnswers('gate-1');
        }
    });
});

describe('a step and a gate reach git through the gateway', () => {
    const GATEWAY_TOKEN = `gwt_${'D'.repeat(43)}`;
    const BASIC = Buffer.from(`x-access-token:${GATEWAY_TOKEN}`).toString('base64');
    const GATEWAY_ENV = { SUPERVISOR_GATEWAY_URL: 'http://gateway.test:8081', SUPERVISOR_GATEWAY_TOKEN: GATEWAY_TOKEN };
    const INSTEAD_OF = 'url.http://gateway.test:8081/git/github.com/.insteadof';
    const OWN_PAIR = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'the step' };

    /** A stand-in listening on a free port: records every request and answers with `answer`. */
    async function standIn(answer: (request: IncomingMessage, response: ServerResponse) => void) {
        const seen: { url: string; authorization: string | undefined }[] = [];
        const server = createServer((request, response) => {
            seen.push({ url: request.url ?? '', authorization: request.headers.authorization });
            answer(request, response);
        });
        servers.push(server);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        return { seen, port: (server.address() as AddressInfo).port };
    }
    const gatewayStandIn = () =>
        standIn((request, response) => {
            if (request.headers.authorization === undefined) {
                response.writeHead(401, { 'www-authenticate': 'Basic realm="gw"' });
                response.end();
                return;
            }
            response.writeHead(404);
            response.end();
        });

    it('gives a step the gateway git settings after its own config pairs', async () => {
        const driver = await startDriver();
        const gate = startGate(driver, GATEWAY_ENV);
        driver.queue.push({
            id: 'step-1',
            invocation: 'i-1',
            kind: 'publish',
            argv: ['sh', '-c', `git config --get user.name; git config --get ${INSTEAD_OF}; echo "$GIT_CONFIG_COUNT"`],
            cwd: tmpdir(),
            env: OWN_PAIR,
            timeoutMs: 20_000,
        });
        const answer = await gate.answerOf('step-1');
        expect(answer.stdout.split('\n')).toEqual(['the step', 'https://github.com/', '3', '']);
    });

    it('redacts the gateway token and its Basic form from a non-lane step result and its ledger', async () => {
        const driver = await startDriver();
        const gate = startGate(driver, GATEWAY_ENV);
        driver.queue.push({
            id: 'step-1',
            invocation: 'i-1',
            kind: 'publish',
            argv: ['sh', '-c', `printf '%s\\n' "$GIT_CONFIG_VALUE_1"; echo "token=${GATEWAY_TOKEN}"`],
            cwd: tmpdir(),
            env: {},
            timeoutMs: 20_000,
        });
        const answer = await gate.answerOf('step-1');
        expect(answer.stdout).toContain('Authorization: Basic [redacted]');
        expect(answer.stdout).toContain('token=[redacted]');
        expect(answer.stdout).not.toContain(GATEWAY_TOKEN);
        expect(answer.stdout).not.toContain(BASIC);
        expect(gate.ledger()).not.toContain(BASIC);
        expect(gate.ledger()).not.toContain(GATEWAY_TOKEN);
    });

    it('adds no gateway settings without a pair or to a tokenless exec', async () => {
        const driver = await startDriver();
        const bare = startGate(driver, { SUPERVISOR_GATEWAY_TOKEN: '', SUPERVISOR_GATEWAY_URL: '' });
        driver.queue.push({
            id: 'step-1',
            invocation: 'i-1',
            kind: 'publish',
            argv: ['sh', '-c', 'echo "$GIT_CONFIG_COUNT"'],
            cwd: tmpdir(),
            env: {},
            timeoutMs: 20_000,
        });
        expect((await bare.answerOf('step-1')).stdout).toBe('\n');
        const other = await startDriver();
        const paired = startGate(other, GATEWAY_ENV);
        other.queue.push({
            id: 'exec-1',
            invocation: 'i-1',
            kind: 'gate',
            argv: ['printf "%s\\n" "$GIT_CONFIG_COUNT"'],
            cwd: WORKTREE,
            env: {},
            timeoutMs: 20_000,
            tokenless: true,
        });
        expect((await paired.answerOf('exec-1')).stdout).toBe('\n');
    });

    it('sends a gate git through the gateway with the gateway token and asks the board for nothing', async () => {
        const gateway = await gatewayStandIn();
        const driver = await startDriver();
        const gate = startGate(driver, {
            SUPERVISOR_GATEWAY_URL: `http://127.0.0.1:${gateway.port}`,
            SUPERVISOR_GATEWAY_TOKEN: GATEWAY_TOKEN,
        });
        gate.order('gate-1', 'git ls-remote https://github.com/octo/repo.git; exit 0');
        await gate.answerOf('gate-1');
        expect(gateway.seen).toContainEqual({
            url: '/git/github.com/octo/repo.git/info/refs?service=git-upload-pack',
            authorization: `Basic ${BASIC}`,
        });
    });

    it('redacts the gateway token and its Basic form from a gate result', async () => {
        const gateway = await gatewayStandIn();
        const driver = await startDriver();
        const gate = startGate(driver, {
            SUPERVISOR_GATEWAY_URL: `http://127.0.0.1:${gateway.port}`,
            SUPERVISOR_GATEWAY_TOKEN: GATEWAY_TOKEN,
        });
        gate.order('gate-1', `printf '%s\\n' "$GIT_CONFIG_VALUE_1"; exit 0`);
        const answer = await gate.answerOf('gate-1');
        expect(answer.stdout).toContain('Authorization: Basic [redacted]');
        expect(answer.stdout).not.toContain(GATEWAY_TOKEN);
        expect(answer.stdout).not.toContain(BASIC);
        expect(gate.ledger()).not.toContain(BASIC);
    });

    it('sends the gateway token to the gateway only, never to another host, and asks the board for nothing', async () => {
        const gateway = await gatewayStandIn();
        const other = await standIn((_request, response) => {
            response.writeHead(404);
            response.end();
        });
        const driver = await startDriver();
        const gate = startGate(driver, {
            SUPERVISOR_GATEWAY_URL: `http://127.0.0.1:${gateway.port}`,
            SUPERVISOR_GATEWAY_TOKEN: GATEWAY_TOKEN,
        });
        gate.order(
            'gate-1',
            `git ls-remote https://github.com/octo/repo.git; git ls-remote http://127.0.0.1:${other.port}/octo/repo.git; exit 0`
        );
        await gate.answerOf('gate-1');
        const asked = gateway.seen.filter(
            (r) => r.url === '/git/github.com/octo/repo.git/info/refs?service=git-upload-pack'
        );
        expect(asked, 'gateway request').toHaveLength(1);
        expect(asked[0]?.authorization).toBe(`Basic ${BASIC}`);
        expect(other.seen.length).toBeGreaterThanOrEqual(1);
        expect(other.seen.filter((r) => r.authorization !== undefined)).toEqual([]);
    });

    it('gives a gate the gateway git settings after the request’s own config pairs', async () => {
        const driver = await startDriver();
        const gate = startGate(driver, GATEWAY_ENV);
        driver.queue.push({
            id: 'gate-2',
            invocation: 'i-1',
            kind: 'gate',
            argv: [`git config --get user.name; git config --get ${INSTEAD_OF}; echo "$GIT_CONFIG_COUNT"`],
            cwd: WORKTREE,
            env: { ...OWN_PAIR, GIT_CONFIG_VALUE_0: 'the gate' },
            timeoutMs: 20_000,
        });
        const answer = await gate.answerOf('gate-2');
        expect(answer.stdout.split('\n')).toEqual(['the gate', 'https://github.com/', '3', '']);
    });
});

describe('a github step gets the gateway pair for gh', () => {
    const GATEWAY_TOKEN = `gwt_${'D'.repeat(43)}`;
    const GATEWAY_ENV = {
        SUPERVISOR_GATEWAY_URL: 'http://gateway.test:8081/',
        SUPERVISOR_GATEWAY_TOKEN: GATEWAY_TOKEN,
    };
    const PRINT_PAIR = `printf '%s|%s\\n' "\${FACTORY_GH_GATEWAY_URL:-}" "\${FACTORY_GH_GATEWAY_TOKEN:-}"`;

    it('gives a github step the gateway pair for gh', async () => {
        const driver = await startDriver();
        const gate = startGate(driver, GATEWAY_ENV);
        const command = `printf '%s\\n' "$FACTORY_GH_GATEWAY_URL"; if [ "$FACTORY_GH_GATEWAY_TOKEN" = "${GATEWAY_TOKEN}" ]; then echo same; else echo different; fi`;
        driver.queue.push({
            id: 'step-1',
            invocation: 'i-1',
            kind: 'publish',
            argv: ['sh', '-c', command],
            cwd: tmpdir(),
            env: { FACTORY_GH_GATEWAY_TOKEN: 'member' },
            timeoutMs: 20_000,
            github: true,
        });
        const lines = (await gate.answerOf('step-1')).stdout.split('\n').filter(Boolean);
        expect(lines, 'FACTORY_GH_GATEWAY_URL').toEqual(['http://gateway.test:8081', 'same']);
    });

    it('gives no gh pair to a plain step, a tokenless step or a supervisor with none', async () => {
        const paired = await startDriver();
        const gate = startGate(paired, GATEWAY_ENV);
        paired.queue.push({
            id: 'plain',
            invocation: 'i-1',
            kind: 'publish',
            argv: ['sh', '-c', PRINT_PAIR],
            cwd: tmpdir(),
            env: {},
            timeoutMs: 20_000,
        });
        expect((await gate.answerOf('plain')).stdout).toBe('|\n');
        paired.queue.push({
            id: 'tokenless',
            invocation: 'i-1',
            kind: 'gate',
            argv: [PRINT_PAIR],
            cwd: WORKTREE,
            env: {},
            timeoutMs: 20_000,
            tokenless: true,
            github: true,
        });
        expect((await gate.answerOf('tokenless')).stdout).toBe('|\n');
        const bareDriver = await startDriver();
        const bare = startGate(bareDriver, { SUPERVISOR_GATEWAY_TOKEN: '', SUPERVISOR_GATEWAY_URL: '' });
        bareDriver.queue.push({
            id: 'bare',
            invocation: 'i-1',
            kind: 'publish',
            argv: ['sh', '-c', PRINT_PAIR],
            cwd: tmpdir(),
            env: {},
            timeoutMs: 20_000,
            github: true,
        });
        expect((await bare.answerOf('bare')).stdout).toBe('|\n');
    });
});
