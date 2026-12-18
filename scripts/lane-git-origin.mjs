#!/usr/bin/env node
// @ts-check
// The lanes' smoke origin: bare repositories over git smart-HTTP (`git http-backend`) plus the stand-in for
// GitHub's installation-token mint, so the gateway's git route runs end to end with no GitHub App.
//   node scripts/lane-git-origin.mjs --root <dir> --port <n> [--log <file>]
// Every request is appended to the log as `<METHOD> <path> minted|open`; `minted` when the HTTP Basic password
// is a token this process minted. It accepts every caller: the lanes' own fixtures push without a credential.
import { spawn, execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve, sep } from 'node:path';

const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const root = resolve(arg('--root') ?? '/origins');
const port = Number(arg('--port') ?? 8080);
const logFile = arg('--log') ?? join(root, '.lane-origin.log');
const CGI_TIMEOUT_MS = 120000;
const HOUR_MS = 3600000;
const backend = join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git-http-backend');
/** @type {Set<string>} */
const minted = new Set();
/** @type {Set<import('node:child_process').ChildProcess>} */
const children = new Set();
let mintCount = 0;

/** @param {import('node:http').IncomingMessage} req */
const body = (req) =>
    new Promise((resolveBody, reject) => {
        /** @type {Buffer[]} */
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => resolveBody(Buffer.concat(chunks)));
        req.on('error', reject);
        req.on('aborted', () => reject(new Error('aborted')));
    });

/** @param {string | undefined} header */
const passwordOf = (header) => {
    const [scheme, value] = (header ?? '').split(' ');
    if (scheme?.toLowerCase() !== 'basic' || !value) return '';
    const text = Buffer.from(value, 'base64').toString('utf8');
    return text.slice(text.indexOf(':') + 1);
};

/** @param {string} line */
const record = (line) => appendFileSync(logFile, `${line}\n`);

/** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://origin');
    const method = req.method ?? 'GET';
    const mint = /^\/app\/installations\/[0-9]+\/access_tokens$/.exec(url.pathname);
    if (method === 'POST' && mint) {
        const asked = JSON.parse((await body(req)).toString('utf8') || '{}');
        const token = `ghs_lane_${(mintCount += 1)}_${Math.random().toString(36).slice(2)}`;
        minted.add(token);
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(
            JSON.stringify({
                token,
                expires_at: new Date(Date.now() + HOUR_MS).toISOString(),
                permissions: asked.permissions ?? {},
                repositories: (asked.repositories ?? []).map((name) => ({ name })),
            })
        );
        return;
    }
    let path;
    try {
        path = decodeURIComponent(url.pathname);
    } catch {
        path = '';
    }
    const repo = /^\/([^/]+\/[^/]+\.git)(\/.*)?$/.exec(path);
    if (!repo || !resolve(root, repo[1]).startsWith(root + sep) || path.includes('..')) {
        res.writeHead(404).end('not found');
        return;
    }
    const payload = await body(req);
    record(`${method} ${path} ${minted.has(passwordOf(req.headers.authorization)) ? 'minted' : 'open'}`);
    await new Promise((settle) => {
        const child = spawn(backend, [], {
            env: {
                PATH: process.env.PATH ?? '',
                HOME: process.env.HOME ?? '/tmp',
                GIT_PROJECT_ROOT: root,
                GIT_HTTP_EXPORT_ALL: '1',
                REMOTE_USER: 'lane',
                REQUEST_METHOD: method,
                PATH_INFO: path,
                QUERY_STRING: url.search.slice(1),
                CONTENT_TYPE: req.headers['content-type'] ?? '',
                CONTENT_LENGTH: String(payload.length),
                ...(req.headers['content-encoding'] ? { HTTP_CONTENT_ENCODING: String(req.headers['content-encoding']) } : {}),
            },
        });
        children.add(child);
        /** @type {Buffer[]} */
        const out = [];
        const timer = setTimeout(() => child.kill('SIGKILL'), CGI_TIMEOUT_MS);
        let done = false;
        const finish = (/** @type {number} */ status, /** @type {Buffer | null} */ reply) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            children.delete(child);
            if (reply === null) res.writeHead(status).end('origin error');
            else {
                const split = reply.indexOf('\r\n\r\n');
                const head = reply.subarray(0, split).toString('utf8').split('\r\n');
                const headers = {};
                let code = 200;
                for (const line of head) {
                    const colon = line.indexOf(':');
                    const key = line.slice(0, colon).toLowerCase();
                    const value = line.slice(colon + 1).trim();
                    if (key === 'status') code = Number.parseInt(value, 10);
                    else headers[key] = value;
                }
                res.writeHead(code, headers).end(reply.subarray(split + 4));
            }
            settle(undefined);
        };
        child.stdout.on('data', (chunk) => out.push(chunk));
        child.stdin.on('error', () => {});
        child.stdin.end(payload);
        child.on('error', () => finish(502, null));
        child.on('close', (code, signal) => finish(signal ? 504 : 502, code === 0 ? Buffer.concat(out) : null));
        req.on('close', () => !done && child.kill('SIGKILL'));
    });
}

const server = createServer((req, res) => {
    handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
    });
});
const stop = () => {
    for (const child of children) child.kill('SIGKILL');
    server.close(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
server.listen(port, '0.0.0.0', () => {
    const address = server.address();
    console.log(`lane-git-origin: listening on ${typeof address === 'object' && address ? address.port : port}`);
});
