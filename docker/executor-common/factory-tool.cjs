#!/usr/bin/env node
'use strict';
/*
 * The agent's tool shell. The CLI runs as uid 1000 and every command it runs — through
 * its shell — runs as uid 1001 in group 1000, so a tool's `kill -KILL -1`, `kill 0` or a stray parent
 * pid reaches only the tool uid's own processes, never the CLI or its helpers.
 *
 *   node factory-tool.cjs serve        the broker: root with CAP_SETUID and CAP_SETGID and nothing
 *                                      else, started by factory-launch before it drops to the CLI uid
 *   node factory-tool.cjs serve --reviewer
 *                                      a reviewer's broker: its tools see no attempt lease either
 *   node factory-tool.cjs run ARGS...  the client: the CLI's shell (`tool-bash.sh`), standing in
 *                                      for `bash ARGS...`
 *   node factory-tool.cjs sweep        kills every process of the tool uid, and exits once that ended
 *                                      (review-loop.sh, after each review)
 *
 * The client sends its argv, working directory and environment over the broker's socket, which only
 * the CLI uid can reach (group factory-agent); the broker starts `/bin/bash ARGS...` as the tool uid
 * in a process group of its own and streams its output and exit status back. A signal the client
 * receives is forwarded to that group, and a client that goes away before its command ended takes
 * the group with it. The broker holds its two capabilities for the run and no credential: it starts
 * under an empty environment, and a tool's environment never carries the run-control token.
 *
 * The two uids share files through the group, and the broker keeps three places that sharing works:
 * the tool's TMPDIR, a directory it makes for both uids, whose contents it
 * opens to the group when each command ends — a 0600 `mktemp` file or a 0700 `mktemp -d` the CLI's
 * Read and Glob would be refused; the tool's own compile cache, because code the tool can write is
 * code the CLI must never load; and nothing of the CLI's: its config dir, credentials and mailboxes
 * stay closed.
 *
 * One file, built into both executor images (driver/test/tool-broker.test.ts).
 */
const fs = require('node:fs');
const net = require('node:net');
const { spawn } = require('node:child_process');

const SOCKET = '/run/factory-tool/broker.sock';
/** Reachable by the CLI uid alone: the directory is root:factory-agent 2750 in the image. */
const SOCKET_MODE = 0o660;
/** `factory-tool` in both images; TOOL_UID of driver/src/claim.ts. */
const TOOL = { uid: 1001, gid: 1000 };
const TOOL_SHELL = '/bin/bash';
const TOOL_HOME = '/home/factory-tool';
/** The tool's TMPDIR: made for both uids by the broker (tool-owned, group node, setgid), and swept to group access after every command. */
const SHARED_TMP = '/tmp/factory-tmp';
const SHARED_TMP_MODE = '2770';
/** The tool's node compile cache. The CLI's is the image's /tmp/node-compile-cache, which the tool uid cannot write. */
const TOOL_COMPILE_CACHE = `${TOOL_HOME}/.cache/node-compile-cache`;
/** A sweep that outlasts this is cut off: the next command's sweep finishes it. */
const SWEEP_TIMEOUT_MS = 5000;
/** The sweep client's absolute bound, connect and answer together: past it the client gives up with 1. */
const SWEEP_CLIENT_DEADLINE_MS = 10_000;
/** Run as the tool uid: every process that uid has left, `setsid` ones included. */
const SWEEP_TOOL = 'kill -KILL -1 2>/dev/null; exit 0';
/** The kubernetes `out` mailbox is a root-owned 0777 emptyDir; sticky, a tool cannot rename the agent's own. */
const AGENT_OUT_MAILBOX = '/factory/out';
const STICKY_SHARED_MODE = 0o1777;
/** Never passed to a tool: the CLI's own shell override, and the run-control token (control-proxy.cjs). */
const WITHHELD = ['CLAUDE_CODE_SHELL'];
/**
 * Runner-internal names no tool-side helper reads (docs/env.md has the audit). A tool keeps the ones its
 * helpers read — RUNNER_JOB_ID and RUNNER_LEASE_TOKEN (attempt-pair.cjs), FACTORY_STATS_URL (the board calls),
 * FACTORY_CONTROL_SOCKET (factory-ctl) — and the tunables a skill script reads (FACTORY_HEAVY_*). A repo's own
 * script must not meet a runner setting under a name it may read for something else.
 */
const RUNNER_INTERNAL = [
    // The entrypoint, bridge and hooks' control channel and stop marker; the entrypoint waits on CTL_GO.
    'FACTORY_CTL_GO',
    'FACTORY_CTL_IN',
    'FACTORY_CTL_OUT',
    'FACTORY_CTL_TICK_MS',
    'FACTORY_STOP_MARKER',
    // Entrypoint-only: the transcript store, the turn-context hook, the skill view, the telemetry hook and copy.
    'FACTORY_TRANSCRIPT_DIR',
    'FACTORY_TURN_CONTEXT',
    'FACTORY_HIDDEN_SKILLS',
    'FACTORY_SKILLS_PATH',
    'FACTORY_WORKSPACE_SKILLS',
    'FACTORY_OTEL_COPY',
    'FACTORY_STATS_TOKEN',
    // The credential gateway's URL (claude-executor entrypoint): a tool has no model access, so it learns no route to one.
    'FACTORY_GATEWAY_URL',
    // The session handed to the reporter and the bridge, the finish retry window, the board relay's own pair. The gate
    // pair (BELLOWS_GATE_URL, BELLOWS_GATE_TOKEN) is NOT here: a tool reaches the gate server with it (#1018).
    'BELLOWS_SESSION_ID',
    'BELLOWS_RESUME_MAY_BE_UNWRITTEN',
    'BELLOWS_FINISH_RETRY_MS',
    'BELLOWS_CONTROL_URL',
    'BELLOWS_CONTROL_TOKEN',
    // The model relay's per-container key: with it a command could call the relay as
    // the task, and a command that prints its environment would leave it in a transcript a reviewer can read.
    'BELLOWS_RELAY_KEY',
    // The review step's own gateway pair: only the agent CLI's apiKeyHelper reads it.
    'FACTORY_REVIEW_GATEWAY_URL',
    'FACTORY_REVIEW_GATEWAY_TOKEN',
    // Every model credential, whichever executor it is for: only the agent CLI needs one, and repository code a
    // tool runs (a test, a postinstall script) must not read it. A copy of MODEL_CREDENTIAL_NAMES in
    // core/src/model-providers.ts, pinned by core/test/tool-broker-credentials.test.ts.
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'OPENROUTER_API_KEY',
    'OPENAI_API_KEY',
    'OPENAI_COMPATIBLE_API_KEY',
    // The inline executor configs: a provider's key rides in them as a literal.
    'CLAUDE_CODE_CONFIG_CONTENT',
    'OPENCODE_CONFIG_CONTENT',
    // Set by an entrypoint, the runner plan or an image ENV only to steer the agent CLI: where it keeps its config, what
    // it reads from the checkout, which skills it lists. A command a repository runs (even another `claude` or
    // `opencode`) must meet its own defaults, not the agent's. driver/test/tool-broker.test.ts sweeps both entrypoints
    // and Dockerfiles, so a new export lands here or in that test's allowed list with a reason.
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD',
    'CLAUDE_CODE_DISABLE_BUNDLED_SKILLS',
    'CLAUDE_CODE_STOP_HOOK_BLOCK_CAP',
    'BRANCH_REPORTER_PRIOR_SESSION',
    'BRANCH_REPORTER_PRIOR_UNKNOWN',
    'OPENCODE_DISABLE_PROJECT_CONFIG',
    // The opencode CLI's own configuration.
    'OPENCODE_CONFIG',
    'OPENCODE_DB',
    'OPENCODE_DISABLE_EXTERNAL_SKILLS',
    'OPENCODE_OTEL_CONFIG_PATH',
];
/** The supervisor's relay tokens and bounds: a tool talks to the board through factory-ctl, never to the supervisor. */
const SUPERVISOR_NAMES = /^SUPERVISOR_[A-Z_]+$/;
/** Never passed to a tool either: the attempt's telemetry export credential, under every OTLP header variable. */
const OTLP_HEADERS = /^OTEL_EXPORTER_OTLP_(?:[A-Z]+_)?HEADERS$/;
/**
 * Never passed to a reviewer's tool: the review's attempt lease. A task's tools keep it — their git and
 * Jira helpers present the attempt pair — but a review's tools have no helper that needs it.
 */
const REVIEWER_WITHHELD = ['RUNNER_LEASE_TOKEN'];
const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT', 'SIGKILL'];
/** `sh`'s "cannot execute": the command never started, and nothing ran as the CLI uid instead. */
const REFUSED_EXIT = 126;
/** How long an exited command's output may still drain, from processes it left holding its pipes. */
const DRAIN_GRACE_MS = 500;
/** A frame's type byte and 4-byte big-endian length; no frame of this protocol is near the cap. */
const HEADER_BYTES = 5;
const FRAME_LIMIT = 64 * 1024 * 1024;
const FRAME = {
    request: 'q',
    stdin: 'i',
    stdinEnd: 'e',
    signal: 's',
    stdout: 'o',
    stderr: 'r',
    exit: 'x',
    sweep: 'k',
};

function frame(type, payload = '') {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const head = Buffer.alloc(HEADER_BYTES);
    head.write(type, 0, 'latin1');
    head.writeUInt32BE(body.length, 1);
    return Buffer.concat([head, body]);
}

/** A stream parser: calls `onFrame(type, payload)` per whole frame; false on a malformed stream. */
function frames(onFrame) {
    let pending = Buffer.alloc(0);
    return (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= HEADER_BYTES) {
            const length = pending.readUInt32BE(1);
            if (length > FRAME_LIMIT) return false;
            if (pending.length < HEADER_BYTES + length) break;
            onFrame(String.fromCharCode(pending[0]), pending.subarray(HEADER_BYTES, HEADER_BYTES + length));
            pending = pending.subarray(HEADER_BYTES + length);
        }
        return true;
    };
}

const isStrings = (list) => Array.isArray(list) && list.every((item) => typeof item === 'string');

/** The request a client sent, or null: argv and env strings only, a working directory. */
function parseRequest(payload) {
    let request;
    try {
        request = JSON.parse(payload.toString('utf8'));
    } catch {
        return null;
    }
    if (!isStrings(request?.argv) || typeof request.cwd !== 'string') return null;
    const env = request.env;
    if (!env || typeof env !== 'object' || !Object.values(env).every((value) => typeof value === 'string')) return null;
    return request;
}

/**
 * The tool's environment: the CLI's, its own HOME, shell and compile cache, a TMPDIR both uids share
 * unless the run named its own, and nothing withheld — the CLI's shell override, its telemetry
 * credential, the runner-internal names (RUNNER_INTERNAL), and for a reviewer's tool the attempt lease as well.
 */
function toolEnv(env, sharedTmp = SHARED_TMP, { reviewer = false } = {}) {
    const out = { ...env, HOME: TOOL_HOME, SHELL: TOOL_SHELL, NODE_COMPILE_CACHE: TOOL_COMPILE_CACHE };
    // A null shared TMPDIR is one the broker could not make: the tool keeps the TMPDIR it had.
    if (sharedTmp && (!env.TMPDIR || env.TMPDIR === '/tmp')) out.TMPDIR = sharedTmp;
    for (const name of [...WITHHELD, ...RUNNER_INTERNAL]) delete out[name];
    for (const name of Object.keys(out)) if (OTLP_HEADERS.test(name) || SUPERVISOR_NAMES.test(name)) delete out[name];
    if (reviewer) for (const name of REVIEWER_WITHHELD) delete out[name];
    return out;
}

/** Runs a short sh script as the tool uid, through `deps.helper` (spawn); resolves with its exit code when it ends, however it ends. */
function asTool(deps, script, args, timeout) {
    return new Promise((resolve) => {
        try {
            const child = deps.helper('/bin/sh', ['-c', script, 'factory-tool', ...args], {
                ...(deps.identity ?? {}),
                cwd: '/',
                env: { PATH: '/usr/bin:/bin' },
                stdio: 'ignore',
                timeout,
            });
            child.on('error', () => resolve(1));
            child.on('close', (code) => resolve(code ?? 1));
        } catch {
            resolve(1);
        }
    });
}

/** The shared TMPDIR exists, tool-owned and open to the group: the CLI enters it, the tool fills it. Exits 0 only when the tool can write it. */
const MAKE_SHARED_TMP = '[ -d "$1" ] || mkdir -p -m "$2" -- "$1" 2>/dev/null; chmod "$2" -- "$1" 2>/dev/null; [ -d "$1" ] && [ -w "$1" ]';

/**
 * Opens what the tool left in the shared TMPDIR to the group. The tool's own files only — find's -user
 * — and no symlink followed: a 0600 file becomes 0660, a 0700 directory 0770, nothing is widened to
 * anyone outside node's group, and nothing outside this directory is touched.
 */
const SWEEP_SHARED_TMP =
    '[ -d "$1" ] || { mkdir -p -m "$3" -- "$1" && chmod -- "$3" "$1"; }; ' +
    'find "$1" -xdev -user "$2" -gid "$4" \\( -type d ! -perm -070 -o -type f ! -perm -060 \\) -exec chmod g+rwX {} + 2>/dev/null; exit 0';

/**
 * Signals the tool's process group. Root without CAP_KILL cannot signal another uid, so the signal is
 * sent by a `kill` of the tool uid's own.
 */
function signalGroup(deps, pid, signal) {
    if (!SIGNALS.includes(signal)) return;
    try {
        const argv = ['-c', 'kill -s "$1" -- "-$2" 2>/dev/null', 'kill', signal.slice(3), `${pid}`];
        deps.spawn('/bin/sh', argv, { ...(deps.identity ?? {}), stdio: 'ignore' }).on('error', () => undefined);
    } catch {
        // Nothing to signal with: the command's group outlives this one request, never the broker.
    }
}

/**
 * The tool shell's first step: enter the client's working directory, then exec the command's own
 * shell. spawn's own chdir runs before its uid switch, as the broker — root without DAC_OVERRIDE —
 * whom a directory the CLI and the tool share (0770) shuts out; the tool uid enters it as itself.
 */
const ENTER_CWD = `cd -P -- "$1" 2>/dev/null || { printf 'factory-tool: the tool uid cannot enter %s; the command did not run.\\n' "$1" >&2; exit ${REFUSED_EXIT}; }; shift; exec "$0" "$@"`;

/** One client connection: one command, from its request to its exit status. */
function serveConnection(deps, conn) {
    let child = null;
    let ended = false;
    const send = (type, payload) => {
        if (!conn.destroyed) conn.write(frame(type, payload));
    };
    const finish = (status) => {
        if (ended) return;
        ended = true;
        const done = () => {
            if (!conn.destroyed) conn.end(frame(FRAME.exit, JSON.stringify(status)));
        };
        // A command that ran has its private files opened before its exit status is reported, so the
        // CLI's next tool call finds them readable.
        if (child?.pid) {
            asTool(deps, SWEEP_SHARED_TMP, [deps.sharedTmp, `${(deps.identity ?? { uid: process.getuid() }).uid}`, SHARED_TMP_MODE, `${(deps.identity ?? { gid: process.getgid() }).gid}`], SWEEP_TIMEOUT_MS).then(done);
        } else {
            done();
        }
    };
    const refuse = (reason) => {
        send(FRAME.stderr, `factory-tool: ${reason}; the command did not run.\n`);
        finish({ code: REFUSED_EXIT, signal: null });
    };
    const start = (payload) => {
        const request = parseRequest(payload);
        if (!request) return refuse('a malformed request');
        try {
            child = deps.spawn(TOOL_SHELL, ['-c', ENTER_CWD, TOOL_SHELL, request.cwd, ...request.argv], {
                cwd: '/',
                env: toolEnv(request.env, deps.sharedTmpReady ? deps.sharedTmp : null, { reviewer: deps.reviewer === true }),
                ...(deps.identity ?? {}),
                detached: true,
                stdio: ['pipe', 'pipe', 'pipe'],
            });
        } catch (error) {
            // A refused uid switch throws here rather than emitting: one command fails, never the broker.
            return refuse(`the tool shell could not start (${error.code ?? error.message})`);
        }
        child.on('error', (error) => refuse(`the tool shell could not start (${error.code ?? error.message})`));
        child.stdin.on('error', () => undefined);
        const open = new Set(['stdout', 'stderr']);
        let exit = null;
        const settle = () => {
            if (exit && open.size === 0) finish(exit);
        };
        // Backpressure: output a slow client has not taken waits in the command's own pipes, so a
        // command can block on its writes but never grow this process. Paused again on every full
        // write: Node resumes a child's pipes as it exits, and a background writer outlives it.
        let held = false;
        const hold = () => {
            child.stdout.pause();
            child.stderr.pause();
            if (held) return;
            held = true;
            conn.once('drain', () => {
                held = false;
                child.stdout.resume();
                child.stderr.resume();
            });
        };
        for (const [name, type] of [
            ['stdout', FRAME.stdout],
            ['stderr', FRAME.stderr],
        ]) {
            child[name].on('data', (chunk) => {
                if (!conn.destroyed && !ended && !conn.write(frame(type, chunk))) hold();
            });
            child[name].on('close', () => {
                open.delete(name);
                settle();
            });
        }
        // The grace is for a background child still holding the pipes, never for output held back.
        const expire = () => {
            if (held) conn.once('drain', () => setTimeout(expire, DRAIN_GRACE_MS).unref());
            else finish(exit);
        };
        child.on('exit', (code, signal) => {
            exit = { code, signal };
            settle();
            setTimeout(expire, DRAIN_GRACE_MS).unref();
        });
    };
    // A sweep runs no command: the tool uid kills its own, bounded like every script of the broker's.
    const sweep = () => {
        ended = true;
        asTool(deps, SWEEP_TOOL, [], SWEEP_TIMEOUT_MS).then((code) => {
            if (!conn.destroyed) conn.end(frame(FRAME.exit, JSON.stringify({ code, signal: null })));
        });
    };
    const parse = frames((type, payload) => {
        if (type === FRAME.request && !child && !ended) start(payload);
        else if (type === FRAME.sweep && !child && !ended) sweep();
        else if (type === FRAME.stdin && child) child.stdin.write(payload);
        else if (type === FRAME.stdinEnd && child) child.stdin.end();
        else if (type === FRAME.signal && child?.pid) signalGroup(deps, child.pid, payload.toString());
    });
    conn.on('data', (chunk) => {
        if (!parse(chunk)) conn.destroy();
    });
    conn.on('error', () => undefined);
    // A client gone before its command ended — killed by a timeout, say — takes the command with it,
    // and nobody reads what is left: the pipes close with the client, held or not.
    conn.on('close', () => {
        if (child?.pid && !ended) signalGroup(deps, child.pid, 'SIGKILL');
        for (const stream of [child?.stdin, child?.stdout, child?.stderr]) stream?.destroy();
    });
}

/** Makes a root-owned shared `out` mailbox sticky; a mailbox the image made the agent's is left alone. */
function protectMailbox(deps) {
    let stat;
    try {
        stat = deps.fs.statSync(deps.mailbox);
    } catch {
        return;
    }
    if (stat.uid === 0 && (stat.mode & STICKY_SHARED_MODE) !== STICKY_SHARED_MODE) {
        deps.fs.chmodSync(deps.mailbox, STICKY_SHARED_MODE);
    }
}

/** The broker. Resolves once listening; a failure throws, and factory-launch never starts the CLI. */
async function serve(deps) {
    protectMailbox(deps);
    deps.sharedTmpReady = (await asTool(deps, MAKE_SHARED_TMP, [deps.sharedTmp, SHARED_TMP_MODE], SWEEP_TIMEOUT_MS)) === 0;
    deps.fs.rmSync(deps.socket, { force: true });
    const server = net.createServer((conn) => serveConnection(deps, conn));
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(deps.socket, () => {
            deps.fs.chmodSync(deps.socket, SOCKET_MODE);
            resolve(server);
        });
    });
}

/** The client: the command's output on this process's streams, its exit status as this one's. */
function run(argv, deps) {
    return new Promise((resolve) => {
        let status = null;
        let connected = false;
        const conn = net.connect(deps.socket);
        const forward = (signal) => () => {
            if (!conn.destroyed) conn.write(frame(FRAME.signal, signal));
        };
        const handlers = SIGNALS.filter((signal) => signal !== 'SIGKILL').map((signal) => [signal, forward(signal)]);
        // Backpressure: a reader that stopped reading stops this one reading the broker, which holds
        // the command in turn, until every stream it filled has drained.
        const full = new Set();
        const write = (stream, payload) => {
            if (stream.write(payload) || full.has(stream)) return;
            full.add(stream);
            conn.pause();
            stream.once('drain', () => {
                full.delete(stream);
                if (full.size === 0) conn.resume();
            });
        };
        const parse = frames((type, payload) => {
            if (type === FRAME.stdout) write(deps.stdout, payload);
            else if (type === FRAME.stderr) write(deps.stderr, payload);
            else if (type === FRAME.exit) status = JSON.parse(payload.toString('utf8'));
        });
        conn.on('connect', () => {
            connected = true;
            for (const [signal, handler] of handlers) process.on(signal, handler);
            conn.write(frame(FRAME.request, JSON.stringify({ argv, cwd: deps.cwd, env: deps.env })));
            deps.stdin.on('data', (chunk) => conn.write(frame(FRAME.stdin, chunk)));
            deps.stdin.on('end', () => conn.write(frame(FRAME.stdinEnd)));
            deps.stdin.on('error', () => conn.write(frame(FRAME.stdinEnd)));
        });
        conn.on('data', (chunk) => {
            if (!parse(chunk)) conn.destroy();
        });
        conn.on('error', (error) => {
            if (!connected) {
                deps.stderr.write(
                    `factory-tool: the tool broker is unreachable (${error.code ?? error.message}); the command did not run.\n`
                );
            }
        });
        conn.on('close', () => {
            for (const [signal, handler] of handlers) process.off(signal, handler);
            deps.stdin.destroy();
            if (connected && !status) {
                deps.stderr.write('factory-tool: the tool broker went away before the command ended.\n');
            }
            resolve(status ?? { code: REFUSED_EXIT, signal: null });
        });
    });
}

/**
 * The sweep client: asks the broker to kill every process of the tool uid. Resolves with the sweep's
 * exit code, or 1 — on an error, a close without an answer, or the deadline, which covers connect and
 * answer together.
 */
function sweep(deps) {
    return new Promise((resolve) => {
        let status = null;
        const conn = net.connect(deps.socket);
        const deadline = setTimeout(() => conn.destroy(), deps.deadlineMs);
        const parse = frames((type, payload) => {
            if (type === FRAME.exit) status = JSON.parse(payload.toString('utf8'));
        });
        conn.on('connect', () => conn.write(frame(FRAME.sweep)));
        conn.on('data', (chunk) => {
            if (!parse(chunk)) conn.destroy();
        });
        conn.on('error', () => undefined);
        conn.on('close', () => {
            clearTimeout(deadline);
            resolve(status?.code ?? 1);
        });
    });
}

/** Ends this process as the command ended: its exit code, or the signal that ended it re-raised. */
function exitAs(status) {
    const done = () => {
        if (status.signal) process.kill(process.pid, status.signal);
        else process.exit(status.code ?? REFUSED_EXIT);
    };
    process.stdout.write('', () => process.stderr.write('', done));
}

if (require.main === module) {
    const [mode, ...argv] = process.argv.slice(2);
    if (mode === 'serve') {
        const reviewer = argv[0] === '--reviewer';
        serve({ fs, spawn, helper: spawn, socket: SOCKET, mailbox: AGENT_OUT_MAILBOX, sharedTmp: SHARED_TMP, identity: TOOL, reviewer }).catch((error) => {
            process.stderr.write(`factory-tool: the broker could not start: ${error.message}\n`);
            process.exit(1);
        });
    } else if (mode === 'run') {
        run(argv, {
            socket: SOCKET,
            cwd: process.cwd(),
            env: process.env,
            stdin: process.stdin,
            stdout: process.stdout,
            stderr: process.stderr,
        }).then(exitAs);
    } else if (mode === 'sweep') {
        sweep({ socket: SOCKET, deadlineMs: SWEEP_CLIENT_DEADLINE_MS }).then((code) => process.exit(code));
    } else {
        process.stderr.write('usage: factory-tool.cjs serve [--reviewer] | run ARGS... | sweep\n');
        process.exit(2);
    }
}

module.exports = {
    serve,
    run,
    sweep,
    toolEnv,
    frame,
    frames,
    SOCKET,
    TOOL,
    TOOL_HOME,
    SHARED_TMP,
    TOOL_COMPILE_CACHE,
    WITHHELD,
    RUNNER_INTERNAL,
    REFUSED_EXIT,
    SWEEP_CLIENT_DEADLINE_MS,
};
