#!/usr/bin/env node
'use strict';
/*
 * gh through the gateway (docs/gateway-github.md). Each gh call gets its own relay on a unix socket:
 *
 *   node gh-relay.cjs <real gh> [gh arguments...]
 *
 * gh stays on its own host, github.com, so a github.com `origin` resolves as it does anywhere; only the transport
 * moves. A fresh 0700 directory holds the socket and a gh config naming it (`http_unix_socket`), and gh runs with
 * that directory as `GH_CONFIG_DIR`, so every API call reaches the relay as plain http. The caller's own gh config
 * is not read: a runner keeps nothing in it (no hosts or aliases are provisioned). The relay forwards
 * `api.github.com`'s `/graphql` to `<gateway>/github/api/graphql` and any other path to `<gateway>/github/api/v3`,
 * where the gateway decides what the task may reach; every other host is refused. Each request carries the
 * attempt's gateway token, read again for every request (`gateway-client.cjs`). gh holds only a placeholder token,
 * which the relay drops; the gateway token is in this process's memory for the length of one request and nowhere
 * else. `FACTORY_GH_RELAY` marks gh's environment, so the gh wrapper inside it runs the real gh directly.
 *
 * The runner's git rewrites github.com to the gateway, and gh reads its remotes from `git remote -v`, so gh's `git`
 * is `gh-git.sh` (beside this file), copied to `<dir>/bin/git` first on gh's PATH with the real git named in
 * `FACTORY_GH_REAL_GIT`: gh sees the remotes as configured, and fetch and push still go through the gateway.
 *
 * One file, built into both executor images (driver/test/executor-images.test.ts).
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream');
const { currentGateway } = require('./gateway-client.cjs');

const PLACEHOLDER_TOKEN = 'gateway';
const GATEWAY_TOKEN_HEADER = 'x-factory-gateway-token';
const GH_GATEWAY_URL_ENV = 'FACTORY_GH_GATEWAY_URL';
const GH_GATEWAY_TOKEN_ENV = 'FACTORY_GH_GATEWAY_TOKEN';
const STEP_URL_SHAPE = /^https?:\/\/\S+$/;
const STEP_TOKEN_SHAPE = /^gwt_[A-Za-z0-9_-]{43}$/;
const API_HOST = 'api.github.com';
const GRAPHQL_PATH = '/graphql';
const RELAY_MARKER = 'FACTORY_GH_RELAY';
const DIR_MODE = 0o700;
const SHIM_MODE = 0o755;
const GH_GIT = path.join(__dirname, 'gh-git.sh');
const REAL_GIT_ENV = 'FACTORY_GH_REAL_GIT';
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const NOT_CAUGHT = 0;
const EXIT_USAGE = 2;
const EXIT_NOT_RUN = 1;
const EXIT_NOT_FOUND = 127;
const SIGNAL_EXIT_BASE = 128;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const NO_GATEWAY = 'gh-relay: this container has no gateway, so gh runs without a GitHub credential.';
const GATEWAY_DOWN = 'gh-relay: the gateway did not answer for this call. Run the command again shortly.';
const UNSERVED = 'gh-relay: only the GitHub API paths gh uses are served.';
const NOT_FORWARDED = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'host',
    'authorization',
    GATEWAY_TOKEN_HEADER,
]);

const forwardable = (headers) =>
    Object.fromEntries(Object.entries(headers).filter(([name]) => !NOT_FORWARDED.has(name.toLowerCase())));

function reply(res, status, message) {
    const body = JSON.stringify({ message });
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
}

/** The environment without the step's pair names: gh never sees them. */
function withoutStepPair(env) {
    const rest = { ...env };
    delete rest[GH_GATEWAY_URL_ENV];
    delete rest[GH_GATEWAY_TOKEN_ENV];
    return rest;
}

/** The pair a supervised step was handed in its environment, or null: a malformed value is no pair. */
function stepPair(env) {
    const url = env[GH_GATEWAY_URL_ENV];
    const token = env[GH_GATEWAY_TOKEN_ENV];
    const valid =
        typeof url === 'string' && typeof token === 'string' && STEP_URL_SHAPE.test(url) && STEP_TOKEN_SHAPE.test(token);
    return valid ? { url, token } : null;
}

/** The pair to forward with: the supervisor's relayed one (an agent's container), else the step's own. */
async function pairOf(env, options) {
    return (await currentGateway(env, options)) ?? stepPair(env);
}

/** The gateway path for a request gh sent to `api.github.com` over the socket, or null for any other. */
function gatewayPath(req) {
    const url = req.url ?? '';
    const host = (req.headers.host ?? '').toLowerCase();
    if (host !== API_HOST || !url.startsWith('/')) return null;
    return url.split('?')[0] === GRAPHQL_PATH ? `/api${url}` : `/api/v3${url}`;
}

/** One gateway pair read, one forwarded call. */
async function forward(req, res, env, options) {
    const served = gatewayPath(req);
    if (served === null) {
        req.resume();
        return reply(res, HTTP_NOT_FOUND, UNSERVED);
    }
    const pair = await pairOf(env, options);
    if (pair === null) {
        req.resume();
        return reply(res, HTTP_UNAVAILABLE, GATEWAY_DOWN);
    }
    const target = new URL(`${pair.url.replace(/\/+$/, '')}/github${served}`);
    const client = target.protocol === 'https:' ? https : http;
    const upstream = client.request(
        target,
        { method: req.method, headers: { ...forwardable(req.headers), [GATEWAY_TOKEN_HEADER]: pair.token } },
        (back) => {
            res.writeHead(back.statusCode ?? HTTP_BAD_GATEWAY, forwardable(back.headers));
            pipeline(back, res, () => {});
        }
    );
    upstream.on('error', () => {
        if (res.headersSent) res.destroy();
        else reply(res, HTTP_BAD_GATEWAY, GATEWAY_DOWN);
    });
    res.on('close', () => upstream.destroy());
    pipeline(req, upstream, () => {});
}

/** The request handler: a throw inside a forwarded call is a 502, never an unhandled rejection. */
const serve = (env, options) => (req, res) => {
    forward(req, res, env, options).catch(() => {
        if (res.headersSent) res.destroy();
        else reply(res, HTTP_BAD_GATEWAY, GATEWAY_DOWN);
    });
};

/** The first executable `git` on `searchPath` outside `skip`, or null when there is none. */
function gitOnPath(searchPath, skip) {
    for (const entry of searchPath.split(path.delimiter)) {
        if (entry === '' || path.resolve(entry) === skip) continue;
        const file = path.join(entry, 'git');
        try {
            fs.accessSync(file, fs.constants.X_OK);
            if (fs.statSync(file).isFile()) return path.resolve(file);
        } catch {
            // not here: the next entry
        }
    }
    return null;
}

/** Runs gh with the terminal and forwards a signal to it; resolves with its exit status. */
function run(realGh, args, env) {
    return new Promise((resolve) => {
        const child = spawn(realGh, args, { env, stdio: 'inherit' });
        const forwards = SIGNALS.map((signal) => [signal, () => child.kill(signal)]);
        for (const [signal, forward] of forwards) process.on(signal, forward);
        const done = (code) => {
            for (const [signal, forward] of forwards) process.off(signal, forward);
            resolve(code);
        };
        child.on('error', (error) => {
            process.stderr.write(`gh-relay: cannot run ${realGh} (${error.code ?? error.message}).\n`);
            done(EXIT_NOT_FOUND);
        });
        child.on('close', (code, signal) => done(code ?? SIGNAL_EXIT_BASE + (os.constants.signals[signal] ?? NOT_CAUGHT)));
    });
}

async function main(argv, env = process.env, options = {}) {
    const [realGh, ...ghArgs] = argv;
    if (!realGh) {
        process.stderr.write('usage: gh-relay.cjs <real gh> [gh arguments...]\n');
        return EXIT_USAGE;
    }
    if ((await pairOf(env, options)) === null) {
        process.stderr.write(`${NO_GATEWAY}\n`);
        return run(realGh, ghArgs, withoutStepPair(env));
    }
    let dir = null;
    let server = null;
    try {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-relay-'));
        fs.chmodSync(dir, DIR_MODE);
        const socket = path.join(dir, 'gh.sock');
        fs.writeFileSync(path.join(dir, 'config.yml'), `http_unix_socket: ${socket}\n`);
        server = http.createServer(serve(env, options));
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(socket, resolve);
        });
        const bin = path.join(dir, 'bin');
        fs.mkdirSync(bin);
        fs.copyFileSync(GH_GIT, path.join(bin, 'git'));
        fs.chmodSync(path.join(bin, 'git'), SHIM_MODE);
        const realGit = gitOnPath(env.PATH ?? '', bin);
        const childEnv = {
            ...withoutStepPair(env),
            PATH: [bin, env.PATH].filter(Boolean).join(path.delimiter),
            GH_CONFIG_DIR: dir,
            GH_TOKEN: PLACEHOLDER_TOKEN,
            [RELAY_MARKER]: '1',
            GH_NO_UPDATE_NOTIFIER: '1',
        };
        for (const name of ['GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GITHUB_TOKEN', 'SSL_CERT_FILE', REAL_GIT_ENV]) {
            delete childEnv[name];
        }
        if (realGit !== null) childEnv[REAL_GIT_ENV] = realGit;
        return await run(realGh, ghArgs, childEnv);
    } catch (error) {
        process.stderr.write(`gh-relay: the relay failed to start (${error.code ?? error.message}); gh was not run.\n`);
        return EXIT_NOT_RUN;
    } finally {
        server?.closeAllConnections();
        server?.close();
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).then(
        (code) => {
            process.exitCode = code;
        },
        () => {
            process.stderr.write('gh-relay: failed unexpectedly; gh was not run.\n');
            process.exitCode = EXIT_NOT_RUN;
        }
    );
}

module.exports = { main };
