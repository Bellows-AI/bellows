#!/usr/bin/env node
'use strict';
/*
 * `factory-artifact publish <file> <name> [--predecessor <version-id>]`: hands one Markdown (`.md`) or JSON (`.json`)
 * file over to the board as an immutable artifact version and prints its version id. A task that gets it by that id
 * (read_artifact, or an explicit reference on create and follow-up) reads exactly these bytes, as data.
 *
 * One `POST /artifact` to the agent's control socket (`control-proxy.cjs`), which the supervisor relays to the driver
 * and the driver to the board under the run's lease; this process never holds the lease. The request carries a `key`
 * chosen once per publish: a lost answer is asked again with the SAME key until the deadline, and the board returns the
 * version it already wrote, never a second one.
 *
 * `publishArtifact(args, { socket, deadlineMs, key })` resolves, never rejects:
 *   { kind: 'published', version }  200 with a version id
 *   { kind: 'refused', message }    400 or 422: the board refused this publish (name, size, JSON, predecessor): do not retry
 *   { kind: 'gone' }                401, 403 or 409: this attempt is no longer the board's to answer
 *   { kind: 'unsupported', message } 501: the board has no artifact route (an older board)
 *   { kind: 'absent' }              no proxy socket at all
 *   { kind: 'unusable', message }   the file or name is wrong: refused before anything is sent
 *   { kind: 'inconclusive' }        no usable answer by the deadline; the publish may or may not have happened
 *
 * One file, built into both executor images (driver/test/executor-images.test.ts).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');

/** The agent's control socket (`control-proxy.cjs`); FACTORY_CONTROL_SOCKET replaces it for tests' scratch socket. */
const SOCKET = '/run/factory-control/control.sock';
/** `MAX_ARTIFACT_BYTES` of core/src/artifact-version.ts: the board refuses a longer body. */
const MAX_BODY_BYTES = 256 * 1024;
/** `ARTIFACT_BODY_LIMIT` of driver/src/artifact-control.ts, which the proxy and the supervisor relay hold too. */
const MAX_REQUEST_BYTES = 1024 * 1024;
const MEDIA_TYPES = { '.md': 'text/markdown', '.markdown': 'text/markdown', '.json': 'application/json' };
const NAME = /^[A-Za-z0-9._-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_SOCKET = ['ENOENT', 'ENOTDIR'];
const ATTEMPT_MS = 15_000;
const RETRY_MS = 250;
const DEADLINE_MS = 60_000;
const ANSWER_LIMIT_BYTES = 64 * 1024;
const EXIT_REFUSED = 1;
const EXIT_USAGE = 2;
/** EX_TEMPFAIL: no usable answer, ask again (the same file and name publish once). */
const EXIT_RETRYABLE = 75;

const INCONCLUSIVE = { kind: 'inconclusive' };
const unusable = (message) => ({ kind: 'unusable', message });

/** One POST of `text`, settled once: { status, json } for a whole answer, { absent } or { cut } otherwise. */
function post(socketPath, text, timeoutMs) {
    return new Promise((resolve) => {
        let done = false;
        let request;
        const settle = (result) => {
            if (done) return;
            done = true;
            request?.destroy();
            resolve(result);
        };
        try {
            request = http.request({
                socketPath,
                path: '/artifact',
                method: 'POST',
                headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) },
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch {
            return resolve({ cut: true });
        }
        request.on('error', (error) => settle(NO_SOCKET.includes(error?.code) ? { absent: true } : { cut: true }));
        request.on('response', (response) => {
            const chunks = [];
            let size = 0;
            response.on('data', (chunk) => {
                size += chunk.length;
                if (size > ANSWER_LIMIT_BYTES) return settle({ cut: true });
                chunks.push(chunk);
            });
            response.on('error', () => settle({ cut: true }));
            response.on('close', () => {
                if (!response.complete) return settle({ cut: true });
                let json;
                try {
                    json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                } catch {
                    json = undefined;
                }
                settle({ status: response.statusCode, json });
            });
        });
        request.end(text);
    });
}

/** What one whole answer means; INCONCLUSIVE for anything that is no verdict of the board's. */
function verdictOf({ status, json }) {
    const message = typeof json?.error === 'string' ? json.error : `the board answered ${status}`;
    if (status === 200 && typeof json?.version?.id === 'string') return { kind: 'published', version: json.version };
    if (status === 400 || status === 422) return { kind: 'refused', message };
    if ([401, 403, 409].includes(status)) return { kind: 'gone' };
    if (status === 501) return { kind: 'unsupported', message };
    return INCONCLUSIVE;
}

/** The request for one file, or the `unusable` result that says what is wrong. Nothing leaves the machine before this passes. */
function requestOf({ file, name, predecessor }, key) {
    if (!NAME.test(name ?? '')) return unusable('a name is letters, digits, ., _ and -, up to 128');
    const extension = /\.[^./]*$/.exec(file ?? '')?.[0].toLowerCase() ?? '';
    const mediaType = MEDIA_TYPES[extension];
    if (!mediaType) return unusable('only a .md (Markdown) or .json file is published');
    if (predecessor !== undefined && !UUID.test(predecessor)) return unusable('a predecessor is a version id');
    let bytes;
    try {
        if (!fs.statSync(file).isFile()) return unusable(`${file} is not a file`);
        if (fs.statSync(file).size > MAX_BODY_BYTES) return unusable(`${file} is over ${MAX_BODY_BYTES} bytes`);
        bytes = fs.readFileSync(file);
    } catch (error) {
        return unusable(`cannot read ${file}: ${error.code ?? error.message}`);
    }
    if (bytes.length > MAX_BODY_BYTES) return unusable(`${file} is over ${MAX_BODY_BYTES} bytes`);
    let body;
    try {
        body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return unusable(`${file} is not UTF-8 text`);
    }
    const text = JSON.stringify({ key, name, mediaType, body, ...(predecessor === undefined ? {} : { predecessorId: predecessor }) });
    if (Buffer.byteLength(text) > MAX_REQUEST_BYTES) return unusable(`${file} is too large once it is escaped for transport`);
    return { text };
}

async function publishArtifact(args, options = {}) {
    const socketPath = options.socket ?? process.env.FACTORY_CONTROL_SOCKET ?? SOCKET;
    const deadline = Date.now() + Math.max(1, options.deadlineMs ?? DEADLINE_MS);
    // One key for the whole publish: every retry of a lost answer asks for the same version.
    const request = requestOf(args, options.key ?? crypto.randomBytes(16).toString('hex'));
    if (request.kind) return request;
    for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return INCONCLUSIVE;
        const answered = await post(socketPath, request.text, Math.min(remaining, ATTEMPT_MS));
        if (answered.absent) return { kind: 'absent' };
        const verdict = answered.cut ? INCONCLUSIVE : verdictOf(answered);
        if (verdict.kind !== 'inconclusive') return verdict;
        await new Promise((resolve) => setTimeout(resolve, Math.min(RETRY_MS, Math.max(1, deadline - Date.now()))));
    }
}

const USAGE = 'usage: factory-artifact publish <file.md|file.json> <name> [--predecessor <version-id>]';

/** `publish <file> <name> [--predecessor <id>]` as { file, name, predecessor? }, or null for any other shape. */
function parseArgs(argv) {
    const [verb, file, name, ...rest] = argv;
    if (verb !== 'publish' || !file || !name) return null;
    if (rest.length === 0) return { file, name };
    return rest.length === 2 && rest[0] === '--predecessor' ? { file, name, predecessor: rest[1] } : null;
}

function exitWith(code, message) {
    process.stderr.write(`factory-artifact: ${message}\n`);
    process.exit(code);
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!args) return exitWith(EXIT_USAGE, USAGE);
    const result = await publishArtifact(args);
    switch (result.kind) {
        case 'published':
            process.stderr.write(`factory-artifact: published ${args.name} v${result.version.version}\n`);
            return process.stdout.write(`${result.version.id}\n`);
        case 'unusable':
            return exitWith(EXIT_USAGE, result.message);
        case 'refused':
            return exitWith(EXIT_REFUSED, `the board refused it: ${result.message}`);
        case 'unsupported':
            return exitWith(EXIT_REFUSED, `${result.message}; nothing was published`);
        case 'gone':
            return exitWith(EXIT_REFUSED, 'this attempt is no longer the board\'s to answer; nothing was published');
        case 'absent':
            return exitWith(EXIT_REFUSED, 'this environment has no run control; nothing was published');
        default:
            return exitWith(EXIT_RETRYABLE, 'no answer from the board; it may or may not have been published');
    }
}

if (require.main === module) {
    main().catch((error) => exitWith(EXIT_RETRYABLE, error.message));
}

module.exports = { publishArtifact, SOCKET };
