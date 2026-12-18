import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { TOOL_UID } from '../src/claim.js';
import { REPO_ROOT as ROOT } from './fixtures/repo-files.js';

/**
 * The agent's tool shell, shipped in both executor images: the broker that starts each
 * command as the tool uid and the client the CLI runs as its shell. Driven over a real socket in a
 * scratch directory, as this test's own uid — the uid switch itself is the images' to prove
 * (docker/*-executor/test.sh) — with the spawn options the broker passes pinned on the side.
 */
const BROKER = join(ROOT, 'docker/executor-common/factory-tool.cjs');
const WRAPPER = join(ROOT, 'docker/executor-common/tool-bash.sh');
/** Far past every pipe and socket buffer between the command and the reader. */
const BIG_OUTPUT = 32 * 1024 * 1024;
/** The client's streams' high-water mark, and what one nobody reads may hold: one read's frames. */
const CLIENT_STREAM_MARK = 1024;
const STALLED_STREAM_BOUND = 64 * 1024;
/** The broker's DRAIN_GRACE_MS, and past it. */
const PAST_DRAIN_GRACE_MS = 1000;

interface Status {
    code: number | null;
    signal: string | null;
}
interface BrokerDeps {
    fs: unknown;
    spawn: typeof spawn;
    /** The broker's own short scripts as the tool uid (the shared TMPDIR), apart from the commands it starts. */
    helper: typeof spawn;
    socket: string;
    mailbox: string;
    sharedTmp: string;
    identity: { uid: number; gid: number } | null;
    /** A reviewer's broker: its tools see no attempt lease either. */
    reviewer?: boolean;
}
const broker = createRequire(import.meta.url)(BROKER) as {
    serve: (deps: BrokerDeps) => Promise<Server>;
    toolEnv: (env: Record<string, string>, sharedTmp?: string, mode?: { reviewer?: boolean }) => Record<string, string>;
    TOOL: { uid: number; gid: number };
    TOOL_HOME: string;
    SHARED_TMP: string;
    TOOL_COMPILE_CACHE: string;
    RUNNER_INTERNAL: string[];
    REFUSED_EXIT: number;
    run: (
        argv: string[],
        deps: {
            socket: string;
            cwd: string;
            env: Record<string, string>;
            stdin: unknown;
            stdout: unknown;
            stderr: unknown;
        }
    ) => Promise<Status>;
    sweep: (deps: { socket: string; deadlineMs: number }) => Promise<number>;
    SWEEP_CLIENT_DEADLINE_MS: number;
    frame: (type: string, payload?: string | Buffer) => Buffer;
    frames: (onFrame: (type: string, payload: Buffer) => void) => (chunk: Buffer) => boolean;
};

const servers: Server[] = [];
const dirs: string[] = [];
const children: ChildProcess[] = [];
const closed: Promise<void>[] = [];
// A child is gone once `close` fires: its pipes are shut, so nothing of it still writes under a dir
// this file removes. Killing is only the request; a spawn that failed never closes.
const track = (child: ChildProcess): ChildProcess => {
    closed.push(
        new Promise((resolve) => {
            child.once('close', () => resolve());
            child.once('error', () => resolve());
        })
    );
    return child;
};
afterEach(async () => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
    for (const server of servers.splice(0)) server.close();
    await Promise.all(closed.splice(0));
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const scratch = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'tool-broker-'));
    dirs.push(dir);
    return dir;
};

/** The broker's SWEEP_TIMEOUT_MS: the budget the shipped code hands every one of its short scripts. */
const SWEEP_TIMEOUT_MS = 5000;

/**
 * The broker's helper with the deadline under the test's control. The shipped code hands spawn a
 * `timeout`; spawn would arm a real timer for it, and a loaded host can spend 5 s on a shell script's
 * few spawns. Here that timer is replaced by `expire()`, which does what the timer does (SIGTERM) when
 * the test says so, and `timeouts` records the budget each script was given.
 */
function controlledHelper(shim?: string) {
    const timeouts: (number | undefined)[] = [];
    const scripts: { child: ChildProcess; expire: () => void }[] = [];
    const waiting: (() => void)[] = [];
    const helper = ((file: string, args: string[], opts: { env?: Record<string, string>; timeout?: number }) => {
        const { timeout, ...rest } = opts;
        timeouts.push(timeout);
        const env = shim ? { ...opts.env, PATH: `${shim}:${opts.env?.PATH ?? ''}` } : opts.env;
        const child = track(spawn(file, args, { ...rest, env }));
        scripts.push({ child, expire: () => child.kill('SIGTERM') });
        for (const wake of waiting.splice(0)) wake();
        return child;
    }) as unknown as typeof spawn;
    /** Resolves with the `n`th script (from 0) once the broker has started it. */
    const script = async (n: number) => {
        while (scripts.length <= n) await new Promise<void>((resolve) => waiting.push(resolve));
        return scripts[n]!;
    };
    return { helper, timeouts, scripts, script };
}

/** A broker on a scratch socket; `spawned` collects what it asked spawn for. */
async function startBroker(options: Partial<BrokerDeps> = {}) {
    const dir = scratch();
    const spawned: { file: string; args: string[]; options: Record<string, unknown> }[] = [];
    const recording = ((file: string, args: string[], opts: Record<string, unknown>) => {
        spawned.push({ file, args, options: opts });
        return spawn(file, args, opts);
    }) as unknown as typeof spawn;
    const socket = join(dir, 'broker.sock');
    const server = await broker.serve({
        fs,
        spawn: recording,
        helper: controlledHelper().helper,
        socket,
        mailbox: join(dir, 'out'),
        sharedTmp: join(dir, 'factory-tmp'),
        identity: null,
        ...options,
    });
    servers.push(server);
    return { socket, spawned, dir, sharedTmp: options.sharedTmp ?? join(dir, 'factory-tmp') };
}

/** The real client, as a process of its own, against `socket`. */
function client(socket: string, argv: string[], cwd = process.cwd(), env: Record<string, string> = {}): ChildProcess {
    const script = `require(${JSON.stringify(BROKER)}).run(${JSON.stringify(argv)}, {
        socket: ${JSON.stringify(socket)}, cwd: ${JSON.stringify(cwd)}, env: (({ TMPDIR, ...rest }) => rest)(process.env),
        stdin: process.stdin, stdout: process.stdout, stderr: process.stderr,
    }).then((status) => {
        process.stdout.write('', () => status.signal ? process.kill(process.pid, status.signal) : process.exit(status.code));
    })`;
    const child = spawn(process.execPath, ['-e', script], {
        env: { ...process.env, ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(child);
    return track(child);
}

function settled(child: ChildProcess): Promise<{ stdout: Buffer; stderr: string; status: Status }> {
    const out: Buffer[] = [];
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
    });
    return new Promise((resolve) =>
        child.on('close', (code, signal) => resolve({ stdout: Buffer.concat(out), stderr, status: { code, signal } }))
    );
}

// A zombie still answers `kill(pid, 0)`: where PID 1 does not reap (a container's bare `sleep`), a killed
// orphan stays one. Only a readable `Z` state counts as ended; a failed `ps` leaves the pid alive.
const alive = (pid: number): boolean => {
    try {
        process.kill(pid, 0);
    } catch {
        return false;
    }
    const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
    return !(ps.status === 0 && ps.stdout.trim().startsWith('Z'));
};

async function until(what: string, check: () => boolean, ms = 5000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!check()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

describe('the tool broker', () => {
    it('starts the command as /bin/bash with its argv, as the tool uid, in a group of its own', async () => {
        const { socket, spawned } = await startBroker({ identity: broker.TOOL });
        // The uid switch fails unprivileged: the spawn is recorded, and that one command is refused
        // while the broker serves on.
        expect((await settled(client(socket, ['-c', 'true']))).status.code).toBe(broker.REFUSED_EXIT);
        expect((await settled(client(socket, ['-c', 'true']))).status.code).toBe(broker.REFUSED_EXIT);
        // The working directory is entered as the tool uid, by the shell: spawn's own chdir runs as the
        // broker, root without DAC_OVERRIDE, which a directory node and the tool share may shut out.
        expect(spawned[0]).toMatchObject({
            file: '/bin/bash',
            args: ['-c', expect.stringContaining('cd -P -- "$1"'), '/bin/bash', process.cwd(), '-c', 'true'],
            options: { uid: TOOL_UID, gid: 1000, detached: true, cwd: '/' },
        });
        expect(broker.TOOL.uid).toBe(TOOL_UID);
    });

    it('keeps the compile cache out of every place the CLI loads from, and a TMPDIR the run named', () => {
        // The tool's cache is under the tool's own HOME: not the image's /tmp/node-compile-cache, and
        // not the shared TMPDIR, where a cache entry the tool wrote would be one the CLI could load.
        expect(broker.TOOL_COMPILE_CACHE.startsWith(`${broker.TOOL_HOME}/`)).toBe(true);
        expect(broker.TOOL_COMPILE_CACHE.startsWith(`${broker.SHARED_TMP}/`)).toBe(false);
        // A cache the run named is the CLI's choice, never one the tool writes.
        expect(broker.toolEnv({ NODE_COMPILE_CACHE: '/tmp/node-compile-cache' }).NODE_COMPILE_CACHE).toBe(
            broker.TOOL_COMPILE_CACHE
        );
        expect(broker.toolEnv({ TMPDIR: '/tmp' }).TMPDIR).toBe(broker.SHARED_TMP);
        expect(broker.toolEnv({ TMPDIR: '/scratch/run' }).TMPDIR).toBe('/scratch/run');
    });

    it('gives the tool its own HOME, shell, compile cache and TMPDIR, and never the CLI’s shell override', () => {
        const env = broker.toolEnv({
            PATH: '/usr/bin',
            HOME: '/home/node',
            SHELL: '/usr/local/libexec/factory-tool/bash',
            CLAUDE_CODE_SHELL: '/usr/local/libexec/factory-tool/bash',
            RUNNER_LEASE_TOKEN: 'lease',
        });
        expect(env).toEqual({
            PATH: '/usr/bin',
            HOME: broker.TOOL_HOME,
            SHELL: '/bin/bash',
            RUNNER_LEASE_TOKEN: 'lease',
            NODE_COMPILE_CACHE: broker.TOOL_COMPILE_CACHE,
            TMPDIR: broker.SHARED_TMP,
        });
    });

    // The CLI's OTLP exporter reads the attempt's telemetry credential from its environment; a
    // command the agent runs must never see it, under any of the OTLP spec's header variables.
    it('never passes the telemetry export credential to a tool', () => {
        const env = broker.toolEnv({
            PATH: '/usr/bin',
            OTEL_EXPORTER_OTLP_HEADERS: 'x-factory-job-id=j,x-factory-ingest-token=t',
            OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'x-factory-ingest-token=t',
            OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'x-factory-ingest-token=t',
            OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-factory-ingest-token=t',
            OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
        });
        expect(Object.keys(env).filter((name) => name.includes('HEADERS'))).toEqual([]);
        expect(JSON.stringify(env)).not.toContain('x-factory-ingest-token');
        expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('http://collector:4318');
    });

    it('withholds the attempt lease and every OTLP header from a reviewer’s tool', () => {
        const env = {
            PATH: '/usr/bin',
            RUNNER_LEASE_TOKEN: 'lease',
            OTEL_EXPORTER_OTLP_HEADERS: 'x-factory-ingest-token=t',
            OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'x-factory-ingest-token=t',
        };
        const reviewer = broker.toolEnv(env, broker.SHARED_TMP, { reviewer: true });
        expect(reviewer.RUNNER_LEASE_TOKEN).toBeUndefined();
        expect(Object.keys(reviewer).filter((name) => name.includes('HEADERS'))).toEqual([]);
        // A task's tools keep the lease: its git and Jira helpers present the attempt pair.
        expect(broker.toolEnv(env).RUNNER_LEASE_TOKEN).toBe('lease');
    });

    describe('runner-internal names', () => {
        // Spelled out, not read from the broker: the list a tool must never see, and the one it must.
        const WITHHELD_NAMES = [
            'FACTORY_CTL_GO',
            'FACTORY_CTL_IN',
            'FACTORY_CTL_OUT',
            'FACTORY_CTL_TICK_MS',
            'FACTORY_STOP_MARKER',
            'FACTORY_TRANSCRIPT_DIR',
            'FACTORY_TURN_CONTEXT',
            'FACTORY_HIDDEN_SKILLS',
            'FACTORY_SKILLS_PATH',
            'FACTORY_WORKSPACE_SKILLS',
            'FACTORY_OTEL_COPY',
            'FACTORY_STATS_TOKEN',
            'BELLOWS_SESSION_ID',
            'BELLOWS_RESUME_MAY_BE_UNWRITTEN',
            'BELLOWS_FINISH_RETRY_MS',
            'BELLOWS_CONTROL_URL',
            'BELLOWS_CONTROL_TOKEN',
            'FACTORY_REVIEW_GATEWAY_URL',
            'FACTORY_REVIEW_GATEWAY_TOKEN',
            'OPENCODE_CONFIG',
            'OPENCODE_CONFIG_CONTENT',
            'CLAUDE_CODE_CONFIG_CONTENT',
            // Every model credential: only the agent CLI needs one, repository code a tool runs must not read it.
            'ANTHROPIC_API_KEY',
            'ANTHROPIC_AUTH_TOKEN',
            'CLAUDE_CODE_OAUTH_TOKEN',
            'OPENAI_API_KEY',
            'OPENROUTER_API_KEY',
            'OPENAI_COMPATIBLE_API_KEY',
            'OPENCODE_DB',
            'OPENCODE_DISABLE_EXTERNAL_SKILLS',
            'OPENCODE_OTEL_CONFIG_PATH',
            'SUPERVISOR_CONTROL_URL',
            'SUPERVISOR_AGENT_TOKEN',
            'SUPERVISOR_EXPORT_TOKEN',
        ];
        // What a tool helper reads, and what a repo or a skill script sets or reads for itself.
        const KEPT_NAMES = [
            'RUNNER_JOB_ID',
            'FACTORY_STATS_URL',
            'FACTORY_CONTROL_SOCKET',
            'FACTORY_HEAVY_SLOTS',
            'BELLOWS_BASE_BRANCH',
            // The gate pair a tool reaches the gate server with (#1018).
            'BELLOWS_GATE_URL',
            'BELLOWS_GATE_TOKEN',
            'RUNNER_OS',
            'BASE_BRANCH_OF_MY_OWN',
        ];
        const all = (names: string[]) => Object.fromEntries(names.map((name) => [name, 'value']));

        it.each([
            ['a task’s tool', {}],
            ['a reviewer’s tool', { reviewer: true }],
        ])('%s sees none of the withheld names and every kept one', (_label, options) => {
            const env = broker.toolEnv(
                { PATH: '/usr/bin', ...all(WITHHELD_NAMES), ...all(KEPT_NAMES) },
                undefined,
                options
            );
            for (const name of WITHHELD_NAMES) expect(env[name], name).toBeUndefined();
            for (const name of KEPT_NAMES) expect(env[name], name).toBe('value');
        });

        it('a task’s tool still gets the attempt lease its git and Jira helpers present', () => {
            const env = broker.toolEnv({ PATH: '/usr/bin', ...all(WITHHELD_NAMES), RUNNER_LEASE_TOKEN: 'value' });
            expect(env.RUNNER_LEASE_TOKEN).toBe('value');
            expect(Object.keys(env).filter((name) => WITHHELD_NAMES.includes(name))).toEqual([]);
        });

        it('a tool command through the broker sees the kept names and none of the withheld', async () => {
            const { socket } = await startBroker();
            const probe = [
                '-c',
                `for v in ${[...WITHHELD_NAMES, ...KEPT_NAMES].join(' ')}; do printenv "$v" || echo unset; done`,
            ];
            const ran = await settled(client(socket, probe, process.cwd(), all([...WITHHELD_NAMES, ...KEPT_NAMES])));
            expect(ran.stdout.toString().split('\n').filter(Boolean)).toEqual([
                ...WITHHELD_NAMES.map(() => 'unset'),
                ...KEPT_NAMES.map(() => 'value'),
            ]);
        });
    });

    // Every variable an entrypoint, the runner plan or an image ENV sets to steer the agent CLI is withheld from a tool
    // command, task and reviewer alike, unless it is allowed here with the reason a tool needs it.
    // The class behind #1018: a sweep that withholds a name a tool-side helper reads breaks the helper silently. Every name
    // read by a command the agent runs (the gate, exec, control, credential and board helpers, the skill scripts) must
    // reach it; a name that one of them reads and the broker withholds fails here.
    describe('the variables a tool-side helper reads', () => {
        const TOOL_SIDE = [
            'docker/executor-common/factory-gate.cjs',
            'docker/executor-common/factory-exec.cjs',
            'docker/executor-common/factory-control.cjs',
            'docker/executor-common/control-call.cjs',
            'docker/executor-common/connection-ask.cjs',
            'docker/executor-common/attempt-pair.cjs',
            'docker/executor-common/board-call.cjs',
            'docker/executor-common/credential-broker.cjs',
            'docker/executor-common/gh-relay.cjs',
            'docker/executor-common/gh-wrapper.sh',
        ];
        const readBy = (file: string): string[] => {
            const text = readFileSync(join(ROOT, file), 'utf8');
            return [
                ...text.matchAll(/(?:process\.env|\benv)\.([A-Z][A-Z0-9_]+)/g),
                ...text.matchAll(/\$\{?([A-Z][A-Z0-9_]+)/g),
            ].map((match) => match[1] as string);
        };
        const NAMED_BY_LANES = ['BELLOWS_GATE_URL', 'BELLOWS_GATE_TOKEN'];

        it('are not withheld', () => {
            const reads = new Set([...TOOL_SIDE.flatMap(readBy), ...NAMED_BY_LANES]);
            const withheld = [...reads].filter((name) => broker.RUNNER_INTERNAL.includes(name));
            expect(withheld).toEqual([]);
        });

        it('include the gate pair the tool-seam lane pins (#1018), which the broker passes', () => {
            const env = broker.toolEnv({
                PATH: '/usr/bin',
                BELLOWS_GATE_URL: 'http://gate',
                BELLOWS_GATE_TOKEN: 'token',
            });
            expect(env.BELLOWS_GATE_URL).toBe('http://gate');
            expect(env.BELLOWS_GATE_TOKEN).toBe('token');
        });
    });

    describe('the variables that steer the agent CLI', () => {
        const ALLOWED: Record<string, string> = {
            WORKDIR: 'the documented task contract: skills and scripts name the checkout by it',
            XDG_CONFIG_HOME: 'opencode image ENV; git and gh of the tool uid read the shared config under it',
        };
        const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');
        const exportedBy = (file: string): string[] =>
            [...read(file).matchAll(/^\s*export ([A-Z][A-Z0-9_]*)(?:=|\s*$)/gm)].map((match) => match[1] as string);
        const imageEnv = (file: string): string[] =>
            [...read(file).matchAll(/^ENV ([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1] as string);
        const planEnv = [...read('driver/src/runner-plan/runner-plan.ts').matchAll(/'(CLAUDE_CODE_[A-Z_]+)'/g)].map(
            (match) => match[1] as string
        );
        const swept = [
            ...new Set([
                ...exportedBy('docker/claude-executor/entrypoint.sh'),
                ...exportedBy('docker/opencode-executor/entrypoint.sh'),
                ...imageEnv('docker/claude-executor/Dockerfile'),
                ...imageEnv('docker/opencode-executor/Dockerfile'),
                ...planEnv,
            ]),
        ];

        it('finds the variables it is meant to sweep', () => {
            expect(swept).toEqual(
                expect.arrayContaining([
                    'CLAUDE_CONFIG_DIR',
                    'OPENCODE_DISABLE_PROJECT_CONFIG',
                    'CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD',
                    'FACTORY_STOP_MARKER',
                ])
            );
        });

        it('withholds each one from a task’s tool and a reviewer’s, or allows it with a reason', () => {
            const env = Object.fromEntries(swept.map((name) => [name, 'value']));
            for (const options of [{}, { reviewer: true }]) {
                const seen = broker.toolEnv({ PATH: '/usr/bin', ...env }, undefined, options);
                const leaked = swept.filter((name) => seen[name] !== undefined);
                expect(leaked.filter((name) => ALLOWED[name] === undefined)).toEqual([]);
            }
            for (const name of Object.keys(ALLOWED)) expect(swept).toContain(name);
        });
    });

    describe('a reviewer’s broker', () => {
        const PROBE = [
            '-c',
            'for v in RUNNER_LEASE_TOKEN OTEL_EXPORTER_OTLP_HEADERS; do printenv "$v" || echo unset; done',
        ];
        const CLI_ENV = { RUNNER_LEASE_TOKEN: 'probe', OTEL_EXPORTER_OTLP_HEADERS: 'x-factory-ingest-token=probe' };

        it('a reviewer’s tool command sees no lease token and no OTLP header', async () => {
            const { socket } = await startBroker({ reviewer: true });
            const ran = await settled(client(socket, PROBE, process.cwd(), CLI_ENV));
            expect(ran.stdout.toString()).toBe('unset\nunset\n');
        });

        // Passes before the fix too: it guards the task counterpart, whose tools keep the lease.
        it('a broker not in reviewer mode still passes the lease', async () => {
            const { socket } = await startBroker();
            const ran = await settled(client(socket, PROBE, process.cwd(), CLI_ENV));
            expect(ran.stdout.toString()).toBe('probe\nunset\n');
        });
    });

    describe('the sweep', () => {
        /**
         * Never the real script: `kill -KILL -1` as this test's uid would take the runner with it.
         * Each script the broker asks for is recorded and stood in for — `true` for the startup one, a
         * `sleep` the test ends (or expires, as spawn's timer would) for the sweep.
         */
        function standInHelper() {
            const calls: { file: string; args: string[]; options: Record<string, unknown> }[] = [];
            const sweeps: ChildProcess[] = [];
            let wake: (() => void) | null = null;
            const helper = ((file: string, args: string[], options: Record<string, unknown>) => {
                calls.push({ file, args, options });
                const sweeping = args[1]?.includes('kill -KILL -1');
                const child = track(spawn(sweeping ? 'sleep' : 'true', sweeping ? ['30'] : [], { stdio: 'ignore' }));
                if (sweeping) {
                    children.push(child);
                    sweeps.push(child);
                    wake?.();
                }
                return child;
            }) as unknown as typeof spawn;
            const sweep = async () => {
                while (sweeps.length === 0) await new Promise<void>((resolve) => (wake = resolve));
                return sweeps[0]!;
            };
            return { helper, calls, sweep };
        }

        it('a sweep runs kill -1 as the tool identity and answers once it ends', async () => {
            const stand = standInHelper();
            const { socket } = await startBroker({ helper: stand.helper, identity: broker.TOOL });
            let answered = false;
            const swept = broker.sweep({ socket, deadlineMs: broker.SWEEP_CLIENT_DEADLINE_MS }).then((code) => {
                answered = true;
                return code;
            });
            const sleeper = await stand.sweep();
            expect(stand.calls.at(-1)).toMatchObject({
                file: '/bin/sh',
                args: ['-c', expect.stringMatching(/^kill -KILL -1\b/), 'factory-tool'],
                options: { uid: TOOL_UID, gid: 1000, timeout: SWEEP_TIMEOUT_MS },
            });
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(answered).toBe(false);
            sleeper.kill('SIGKILL');
            await swept;
            expect(answered).toBe(true);
        });

        it('a sweep whose script hangs is answered at the broker’s bound', async () => {
            const stand = standInHelper();
            const { socket } = await startBroker({ helper: stand.helper });
            const swept = broker.sweep({ socket, deadlineMs: broker.SWEEP_CLIENT_DEADLINE_MS });
            // What spawn's own timer does at SWEEP_TIMEOUT_MS.
            (await stand.sweep()).kill('SIGTERM');
            expect(await swept).not.toBe(0);
        });

        it('the sweep client ends at its own deadline against a broker that never answers', async () => {
            const socket = join(scratch(), 'mute.sock');
            const held: Socket[] = [];
            const server = createServer((conn) => {
                held.push(conn);
                conn.on('error', () => undefined);
            });
            await new Promise<void>((resolve) => server.listen(socket, resolve));
            servers.push(server);
            expect(broker.SWEEP_CLIENT_DEADLINE_MS).toBe(10_000);
            const started = Date.now();
            try {
                expect(await broker.sweep({ socket, deadlineMs: 200 })).toBe(1);
                expect(Date.now() - started).toBeLessThan(5000);
            } finally {
                for (const conn of held) conn.destroy();
            }
        });

        it('the sweep client exits 1 when no broker listens', async () => {
            expect(await broker.sweep({ socket: join(scratch(), 'absent.sock'), deadlineMs: 200 })).toBe(1);
        });
    });

    it('streams stdout, stderr and the exit code back byte for byte', async () => {
        const { socket } = await startBroker();
        const ran = await settled(client(socket, ['-c', 'printf "a\\000b\\n"; printf oops >&2; exit 3']));
        expect(ran.stdout).toEqual(Buffer.from('a\0b\n'));
        expect(ran.stderr).toBe('oops');
        expect(ran.status).toEqual({ code: 3, signal: null });
    });

    it('holds a command that out-writes a reader who stopped reading, and loses none of its output', async () => {
        const { socket, dir } = await startBroker();
        const written = join(dir, 'written');
        const child = client(socket, ['-c', `head -c ${BIG_OUTPUT} /dev/zero; touch '${written}'`]);
        // Nobody reads the client for a second: the command blocks on its pipe, never read into memory.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        expect(existsSync(written)).toBe(false);
        const ran = await settled(child);
        expect(ran.stdout.length).toBe(BIG_OUTPUT);
        expect(ran.status).toEqual({ code: 0, signal: null });
        expect(existsSync(written)).toBe(true);
    });

    it('keeps holding what a finished command left writing in the background', async () => {
        // Node resumes a child's pipes as it exits: the hold must outlast the shell's exit.
        let command: ChildProcess | null = null;
        const { socket } = await startBroker({
            spawn: ((file: string, args: string[], options: object) => {
                command = spawn(file, args, options);
                children.push(track(command));
                return command;
            }) as unknown as typeof spawn,
        });
        const conn = connect(socket);
        conn.on('error', () => undefined);
        conn.pause();
        const argv = ['-c', `head -c ${BIG_OUTPUT} /dev/zero & sleep 0.2`];
        conn.write(broker.frame('q', JSON.stringify({ argv, cwd: process.cwd(), env: { PATH: process.env.PATH } })));
        await until('the shell to exit', () => (command as ChildProcess | null)?.exitCode === 0);
        await new Promise((resolve) => setTimeout(resolve, PAST_DRAIN_GRACE_MS));
        // A child's pipe is a socket: what the broker has taken from it so far.
        expect(((command as unknown as ChildProcess).stdout as Socket).bytesRead).toBeLessThan(BIG_OUTPUT / 4);
        conn.destroy();
    });

    it('closes the pipes of a command whose client went away while its output was held', async () => {
        let command: ChildProcess | null = null;
        const { socket } = await startBroker({
            spawn: ((file: string, args: string[], options: object) => {
                command = spawn(file, args, options);
                children.push(track(command));
                return command;
            }) as unknown as typeof spawn,
        });
        const conn = connect(socket);
        conn.on('error', () => undefined);
        conn.pause();
        const argv = ['-c', `head -c ${BIG_OUTPUT} /dev/zero & sleep 0.2`];
        conn.write(broker.frame('q', JSON.stringify({ argv, cwd: process.cwd(), env: { PATH: process.env.PATH } })));
        await until('the shell to exit', () => (command as ChildProcess | null)?.exitCode === 0);
        conn.destroy();
        const pipes = command as unknown as ChildProcess;
        await until('the pipes to close', () => pipes.stdout!.destroyed && pipes.stderr!.destroyed);
    });

    it('sends the exit only after the output it held back, however long past the drain grace', async () => {
        // A command that exits with output still held back for a client that is not reading.
        const stdout = new PassThrough();
        const command = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout,
            stderr: new PassThrough(),
        });
        const { socket } = await startBroker({ spawn: (() => command) as unknown as typeof spawn });
        const conn = connect(socket);
        conn.pause();
        conn.write(broker.frame('q', JSON.stringify({ argv: ['-c', ':'], cwd: process.cwd(), env: {} })));
        let sent = 0;
        while (!stdout.isPaused()) {
            stdout.write(Buffer.alloc(64 * 1024));
            sent += 64 * 1024;
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        stdout.end(Buffer.alloc(64 * 1024));
        sent += 64 * 1024;
        command.stderr.end();
        command.emit('exit', 0, null);
        await new Promise((resolve) => setTimeout(resolve, PAST_DRAIN_GRACE_MS));

        let received = 0;
        let status: Status | null = null;
        const parse = broker.frames((type, payload) => {
            if (type === 'o') received += payload.length;
            if (type === 'x') status = JSON.parse(payload.toString());
        });
        conn.on('data', parse);
        await new Promise((resolve) => conn.on('end', resolve).resume());
        expect(received).toBe(sent);
        expect(status).toEqual({ code: 0, signal: null });
    });

    it('feeds the command the client’s stdin, to its end', async () => {
        const { socket } = await startBroker();
        const child = client(socket, ['-c', 'cat; echo done']);
        child.stdin?.end('piped input\n');
        const ran = await settled(child);
        expect(ran.stdout.toString()).toBe('piped input\ndone\n');
    });

    it('forwards a TERM the client gets to the command, and ends as the command did', async () => {
        const { socket } = await startBroker();
        const child = client(socket, ['-c', 'echo started; sleep 30']);
        const ran = settled(child);
        await new Promise((resolve) => child.stdout?.once('data', resolve));
        child.kill('SIGTERM');
        expect((await ran).status.signal).toBe('SIGTERM');
    });

    it('takes the command’s whole group with it when the client is killed outright', async () => {
        const { socket } = await startBroker();
        const child = client(socket, ['-c', 'sleep 30 & echo $!; wait']);
        let pid = 0;
        child.stdout?.on('data', (chunk: Buffer) => {
            pid ||= Number.parseInt(chunk.toString(), 10);
        });
        await until('the background pid', () => pid > 0);
        expect(alive(pid)).toBe(true);
        child.kill('SIGKILL');
        await until('the group to be killed', () => !alive(pid));
    });

    it('leaves what a finished command started in the background running, as a shell would', async () => {
        const { socket } = await startBroker();
        const ran = await settled(client(socket, ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!']));
        const pid = Number.parseInt(ran.stdout.toString(), 10);
        expect(ran.status).toEqual({ code: 0, signal: null });
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(alive(pid)).toBe(true);
        process.kill(pid, 'SIGKILL');
    });

    it('refuses a command whose working directory is gone, and runs nothing', async () => {
        const { socket, dir } = await startBroker();
        const ran = await settled(client(socket, ['-c', `touch ${join(dir, 'ran')}`], join(dir, 'gone')));
        expect(ran.status.code).toBe(broker.REFUSED_EXIT);
        expect(ran.stderr).toBe(
            `factory-tool: the tool uid cannot enter ${join(dir, 'gone')}; the command did not run.\n`
        );
        expect(existsSync(join(dir, 'ran'))).toBe(false);
    });

    // Issue #1016: the tool's private files are the CLI's to read. The uid switch is the images' to
    // prove (docker/tool-isolation-checks.sh, the tool-isolation lane); here one uid plays both, and
    // the modes the sweep leaves are what the group needs.
    describe('the shared TMPDIR', () => {
        const modeOf = (path: string): number => fs.statSync(path).mode & 0o7777;
        // The contract is the access bits: a directory made inside the setgid shared TMPDIR inherits
        // setgid on Linux and not on macOS, which the sweep neither sets nor promises.
        const accessOf = (path: string): number => fs.statSync(path).mode & 0o777;

        it('exists, group-shared and setgid, before the broker listens', async () => {
            const { sharedTmp } = await startBroker();
            expect(modeOf(sharedTmp)).toBe(0o2770);
        });

        it('opens a private file and a private directory the tool made to the group, before the exit status', async () => {
            const { socket, sharedTmp, dir } = await startBroker();
            const outside = join(dir, 'outside');
            const ran = await settled(
                client(socket, [
                    '-c',
                    `umask 077; f=$(mktemp "$TMPDIR/log.XXXXXX"); echo log > "$f"; d=$(mktemp -d "$TMPDIR/dir.XXXXXX"); ` +
                        `mkdir "$d/sub"; echo inner > "$d/sub/file"; echo "$f $d"; echo secret > ${outside}`,
                ])
            );
            expect(ran.status.code).toBe(0);
            const [file, directory] = ran.stdout.toString().trim().split(' ') as [string, string];
            expect(file.startsWith(`${sharedTmp}/`)).toBe(true);
            expect(modeOf(file)).toBe(0o660);
            expect(accessOf(directory)).toBe(0o770);
            expect(accessOf(join(directory, 'sub'))).toBe(0o770);
            expect(modeOf(join(directory, 'sub', 'file'))).toBe(0o660);
            // The control: the same umask outside the shared TMPDIR leaves its file private.
            expect(modeOf(outside)).toBe(0o600);
        });

        it('leaves executables executable and never follows a symlink out of the directory', async () => {
            const { socket, sharedTmp, dir } = await startBroker();
            const target = join(dir, 'target');
            fs.writeFileSync(target, 'x', { mode: 0o600 });
            const ran = await settled(
                client(socket, [
                    '-c',
                    `umask 077; printf '#!/bin/sh\\n' > "$TMPDIR/tool.sh"; chmod 700 "$TMPDIR/tool.sh"; ln -s ${target} "$TMPDIR/link"`,
                ])
            );
            expect(ran.status.code).toBe(0);
            expect(modeOf(join(sharedTmp, 'tool.sh'))).toBe(0o770);
            expect(modeOf(target)).toBe(0o600);
        });

        it('recreates the directory a command removed', async () => {
            const { socket, sharedTmp } = await startBroker();
            expect((await settled(client(socket, ['-c', 'rm -rf "$TMPDIR"']))).status.code).toBe(0);
            expect(modeOf(sharedTmp)).toBe(0o2770);
        });

        it('recreates it setgid even where `mkdir -m` drops the special bits', async () => {
            // uutils coreutils (ubuntu 26.04) creates `mkdir -m 2770` as 0770; the shim does the same.
            const shim = scratch();
            fs.writeFileSync(
                join(shim, 'mkdir'),
                '#!/bin/sh\n/bin/mkdir "$@" || exit\nfor last; do :; done\nchmod u-s,g-s,o-t "$last"\n',
                { mode: 0o755 }
            );
            const { helper } = controlledHelper(shim);
            const { socket, sharedTmp } = await startBroker({ helper });
            expect((await settled(client(socket, ['-c', 'rm -rf "$TMPDIR"']))).status.code).toBe(0);
            expect(modeOf(sharedTmp)).toBe(0o2770);
        });

        it('bounds every script the broker runs as the tool by the sweep budget', async () => {
            const controlled = controlledHelper();
            const { socket } = await startBroker({ helper: controlled.helper });
            expect((await settled(client(socket, ['-c', 'true']))).status.code).toBe(0);
            // The startup script and the command's sweep.
            expect(controlled.timeouts).toEqual([SWEEP_TIMEOUT_MS, SWEEP_TIMEOUT_MS]);
        });

        it('reports the exit when the sweep hits its deadline, and the next command’s sweep finishes the job', async () => {
            // A mkdir that hangs once armed: the sweep recreating the removed directory never finishes.
            const shim = scratch();
            const armed = join(shim, 'armed');
            fs.writeFileSync(
                join(shim, 'mkdir'),
                `#!/bin/sh\n[ -e '${armed}' ] && exec sleep 30\nexec /bin/mkdir "$@"\n`,
                { mode: 0o755 }
            );
            const controlled = controlledHelper(shim);
            const { socket, sharedTmp } = await startBroker({ helper: controlled.helper });
            fs.writeFileSync(armed, '');
            const first = settled(client(socket, ['-c', 'rm -rf "$TMPDIR"']));
            // Script 0 was the startup one; 1 is this command's sweep. The deadline is the test's to fire.
            (await controlled.script(1)).expire();
            expect((await first).status.code).toBe(0);
            expect(existsSync(sharedTmp)).toBe(false);
            fs.rmSync(armed);
            expect((await settled(client(socket, ['-c', 'true']))).status.code).toBe(0);
            expect(modeOf(sharedTmp)).toBe(0o2770);
        });

        it('leaves the tool its own TMPDIR when the shared one cannot be made', async () => {
            const blocker = join(scratch(), 'a-file');
            fs.writeFileSync(blocker, 'x');
            const { socket } = await startBroker({ sharedTmp: join(blocker, 'factory-tmp') });
            const ran = await settled(client(socket, ['-c', 'printf "[%s]" "$TMPDIR"']));
            expect(ran.stdout.toString()).toBe('[]');
        });

        it('opens nothing when the broker refuses the request outright', async () => {
            const { socket, sharedTmp } = await startBroker();
            fs.writeFileSync(join(sharedTmp, 'private'), 'x', { mode: 0o600 });
            const conn = connect(socket);
            conn.write(broker.frame('q', 'not json'));
            await new Promise((resolve) => conn.on('close', resolve).resume());
            expect(modeOf(join(sharedTmp, 'private'))).toBe(0o600);
        });
    });

    it('makes a root-owned shared `out` mailbox sticky before it listens, and leaves the agent’s own alone', async () => {
        const chmods: [string, number][] = [];
        const MAILBOX = '/factory/out';
        const seam = (uid: number) => ({
            ...fs,
            statSync: (path: string) => (path === MAILBOX ? { uid, mode: 0o40777 } : fs.statSync(path)),
            chmodSync: (path: string, mode: number) => {
                chmods.push([path, mode]);
                if (path !== MAILBOX) fs.chmodSync(path, mode);
            },
        });
        const dir = scratch();
        await startBroker({ fs: seam(0), mailbox: MAILBOX, socket: join(dir, 'a.sock') });
        expect(chmods[0]).toEqual([MAILBOX, 0o1777]);
        chmods.length = 0;
        await startBroker({ fs: seam(1000), mailbox: MAILBOX, socket: join(dir, 'b.sock') });
        expect(chmods.map(([path]) => path)).not.toContain('/factory/out');
    });
});

describe('the tool client', () => {
    it('refuses with 126 and runs nothing when the broker does not answer', async () => {
        const dir = scratch();
        const ran = await settled(client(join(dir, 'absent.sock'), ['-c', `touch ${join(dir, 'ran')}`]));
        expect(ran.status.code).toBe(broker.REFUSED_EXIT);
        expect(ran.stderr).toMatch(/the tool broker is unreachable/);
        expect(existsSync(join(dir, 'ran'))).toBe(false);
    });

    it('stops reading the broker while either of its streams is full, until both have drained', async () => {
        // A broker pacing pairs of frames that land in one read, each past its stream's high-water
        // mark: stdout first, drained a tick later, then stderr, never read until the end.
        const dir = scratch();
        const socket = join(dir, 'broker.sock');
        const pair = Buffer.concat([
            broker.frame('o', Buffer.alloc(2 * CLIENT_STREAM_MARK)),
            broker.frame('r', Buffer.alloc(2 * CLIENT_STREAM_MARK)),
        ]);
        let served: Socket | null = null;
        let pacer: NodeJS.Timeout | undefined;
        const server = createServer((conn) => {
            served = conn;
            conn.on('error', () => undefined);
            conn.once('data', () => {
                pacer = setInterval(() => conn.write(pair), 5);
            });
        });
        await new Promise<void>((resolve) => server.listen(socket, resolve));
        servers.push(server);
        let stalled: (() => void) | null = null;
        let reading = false;
        const stdout = new Writable({
            highWaterMark: CLIENT_STREAM_MARK,
            write: (_chunk, _encoding, done) => setImmediate(done),
        });
        const stderr = new Writable({
            highWaterMark: CLIENT_STREAM_MARK,
            write: (_chunk, _encoding, done) => {
                if (reading) done();
                else stalled = done;
            },
        });
        const ran = broker.run(['-c', ':'], {
            socket,
            cwd: process.cwd(),
            env: {},
            stdin: new PassThrough(),
            stdout,
            stderr,
        });

        try {
            await new Promise((resolve) => setTimeout(resolve, 1000));
            expect(stderr.writableLength).toBeLessThanOrEqual(STALLED_STREAM_BOUND);
        } finally {
            clearInterval(pacer);
            reading = true;
            (stalled as (() => void) | null)?.();
            (served as Socket | null)?.end();
            await ran;
        }
    });

    it('is plain bash where no broker was ever started — an image run by hand', () => {
        // The wrapper's socket path is the image's own, which no development host has.
        expect(existsSync('/run/factory-tool/broker.sock')).toBe(false);
        const ran = spawnSync('sh', [WRAPPER, '-c', 'echo "$0 ran"'], { encoding: 'utf8' });
        expect(ran.stdout).toBe('/bin/bash ran\n');
    });
});

describe('the tool shell files', () => {
    it.each(['factory-tool.cjs', 'tool-bash.sh', 'control-proxy.cjs', 'factory-launch.sh'])(
        '%s is one shared file, in neither image directory',
        (name) => {
            expect(readFileSync(join(ROOT, 'docker/executor-common', name), 'utf8')).toBeTruthy();
            for (const image of ['claude-executor', 'opencode-executor']) {
                expect(existsSync(join(ROOT, 'docker', image, name)), image).toBe(false);
            }
        }
    );
});
