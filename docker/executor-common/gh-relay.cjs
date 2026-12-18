#!/usr/bin/env node
'use strict';
/*
 * gh through the gateway (docs/connections.md). gh speaks https to any host other than github.com, and the
 * gateway listens on plain http, so each gh call gets its own loopback relay:
 *
 *   node gh-relay.cjs <real gh> [gh arguments...]
 *
 * It makes a one-day certificate for 127.0.0.1, listens on a free loopback port, runs the real gh against it as
 * an enterprise host, and forwards each REST or GraphQL request to `<gateway>/github` with the attempt's gateway
 * token, read again for every request (`gateway-client.cjs`). gh holds only a placeholder token, which the relay
 * drops; the gateway token is in this process's memory for the length of one request and nowhere else.
 *
 * One file, built into both executor images (driver/test/executor-images.test.ts).
 */
const { execFile, execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream');
const { currentGateway } = require('./gateway-client.cjs');

const LOOPBACK = '127.0.0.1';
const PLACEHOLDER_TOKEN = 'gateway';
const GATEWAY_TOKEN_HEADER = 'x-factory-gateway-token';
const GH_GATEWAY_URL_ENV = 'FACTORY_GH_GATEWAY_URL';
const GH_GATEWAY_TOKEN_ENV = 'FACTORY_GH_GATEWAY_TOKEN';
const STEP_URL_SHAPE = /^https?:\/\/\S+$/;
const STEP_TOKEN_SHAPE = /^gwt_[A-Za-z0-9_-]{43}$/;
const REST_PREFIX = '/api/v3/';
const GRAPHQL_PATH = '/api/graphql';
const OPENSSL_TIMEOUT_MS = 10_000;
const GIT_TIMEOUT_MS = 2000;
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
const ORIGIN =
    /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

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

/** One gateway pair read, one forwarded call. */
async function forward(req, res, env, options) {
    const requested = (req.url ?? '').split('?')[0];
    if (!requested.startsWith(REST_PREFIX) && requested !== GRAPHQL_PATH) {
        req.resume();
        return reply(res, HTTP_NOT_FOUND, UNSERVED);
    }
    const pair = await pairOf(env, options);
    if (pair === null) {
        req.resume();
        return reply(res, HTTP_UNAVAILABLE, GATEWAY_DOWN);
    }
    const target = new URL(`${pair.url.replace(/\/+$/, '')}/github${req.url}`);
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

/** `owner/name` of a github.com `origin` in the working directory, or null: a failed or empty read means none. */
function originRepo() {
    return new Promise((resolve) => {
        execFile('git', ['config', '--get', 'remote.origin.url'], { timeout: GIT_TIMEOUT_MS }, (error, stdout) => {
            const match = error ? null : ORIGIN.exec(String(stdout).trim());
            resolve(match ? `${match[1]}/${match[2]}` : null);
        });
    });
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
        const keyFile = path.join(dir, 'key.pem');
        const certFile = path.join(dir, 'cert.pem');
        execFileSync(
            'openssl',
            [
                'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
                '-subj', '/CN=gh-relay', '-addext', `subjectAltName=IP:${LOOPBACK}`, '-keyout', keyFile, '-out', certFile,
            ],
            { stdio: 'ignore', timeout: OPENSSL_TIMEOUT_MS }
        );
        server = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, serve(env, options));
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, LOOPBACK, resolve);
        });
        const host = `${LOOPBACK}:${server.address().port}`;
        const repo = env.GH_REPO ? null : await originRepo();
        const childEnv = {
            ...withoutStepPair(env),
            GH_HOST: host,
            GH_ENTERPRISE_TOKEN: PLACEHOLDER_TOKEN,
            SSL_CERT_FILE: certFile,
            GH_NO_UPDATE_NOTIFIER: '1',
        };
        delete childEnv.GH_TOKEN;
        delete childEnv.GITHUB_TOKEN;
        if (repo) childEnv.GH_REPO = `${host}/${repo}`;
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
