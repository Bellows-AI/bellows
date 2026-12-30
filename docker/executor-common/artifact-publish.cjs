#!/usr/bin/env node
'use strict';
/*
 * `factory-artifact publish <file> <name> [--predecessor <version-id>] [--new-version]`: hands one Markdown (`.md`) or JSON (`.json`)
 * file over to the board as an immutable artifact version and prints its version id. A task that gets it by that id
 * (read_artifact, or an explicit reference on create and follow-up) reads exactly these bytes, as data.
 *
 * One `POST /artifact` to the agent's control socket (`control-proxy.cjs`), which the supervisor relays to the driver
 * and the driver to the board under the run's lease; this process never holds the lease. The request carries a `key`
 * DERIVED from what is published (a hash over the name, the media type, the predecessor and the exact bytes), so the same
 * command in the same run always asks for the same version: a lost answer, a helper that timed out, a runner lost after the
 * board committed and a takeover all end in one version, and nothing is stored. Running the command again is safe.
 * `--new-version` mixes a nonce into the key, for the rare wish to publish the same content again as a version of its own.
 * Within one process every retry sends the same key.
 *
 * `publishArtifact(args, { socket, deadlineMs, key })` resolves, never rejects:
 *   { kind: 'published', version }  200 with a version id
 *   { kind: 'refused', message }    400, 413 or 422: the board refused this publish (name, size, JSON, predecessor): do not retry
 *   { kind: 'stopping' }            423: the run is being stopped; this publish is refused, the stop goes on
 *   { kind: 'gone' }                401, 403 or 409: this attempt is no longer the board's to answer
 *   { kind: 'unsupported', message } 501: the board has no artifact route (an older board)
 *   { kind: 'absent' }              no proxy socket at all
 *   { kind: 'unusable', message }   the file or name is wrong: refused before anything is sent
 *   { kind: 'inconclusive' }        no usable answer by the deadline; the publish may or may not have happened
 *
 *
 * `factory-artifact submit-result <file.json> [--schema <name>]`: the second verb. It hands the TYPED RESULT of the request this run
 * answers to the board (`result/v1` unless another schema is named): a JSON object of at most 64 KiB, e.g.
 * { "summary": "...", "artifacts": ["<version-id>"], "data": {} } (a judgment is text in the summary or a field of data). One `POST /result {schema, payload}` to
 * the same socket. A submission replaces the run's earlier one until the run ends, so a repeat of a lost answer is always safe:
 * the board keeps the last. A payload the board refuses (shape, size, an artifact this task may not read) comes back as
 * `refused` with the reason, so it can be fixed and submitted again.
 *
 * `submitResult(args, { socket, deadlineMs })` resolves, never rejects, with the same kinds as publishArtifact, `submitted`
 * in place of `published`.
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
/** `MAX_RESULT_BYTES` of core/src/task-results.ts: the board refuses a longer payload. */
const MAX_RESULT_BYTES = 64 * 1024;
const RESULT_SCHEMA = 'result/v1';
/** How much of a result file is read: a pretty-printed file may be larger than its payload, which is what the board bounds. */
const MAX_RESULT_FILE_BYTES = 1024 * 1024;
const SCHEMA_NAME = /^[A-Za-z0-9._\/-]{1,64}$/;
const EXIT_REFUSED = 1;
const EXIT_USAGE = 2;
/** EX_TEMPFAIL: no usable answer, ask again (the same file and name publish once). */
const EXIT_RETRYABLE = 75;

const INCONCLUSIVE = { kind: 'inconclusive' };
const unusable = (message) => ({ kind: 'unusable', message });

/** One POST of `text`, settled once: { status, json } for a whole answer, { absent } or { cut } otherwise. */
function post(socketPath, text, timeoutMs, path = '/artifact') {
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
                path,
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
function verdictOf({ status, json }, route = 'artifact') {
    const message = typeof json?.error === 'string' ? json.error : `the board answered ${status}`;
    if (route === 'result' && status === 200 && json?.submitted === true) return { kind: 'submitted' };
    if (route === 'artifact' && status === 200 && typeof json?.version?.id === 'string') return { kind: 'published', version: json.version };
    if ([400, 413, 422].includes(status)) return { kind: 'refused', message };
    if (status === 423) return { kind: 'stopping' };
    if ([401, 403, 409].includes(status)) return { kind: 'gone' };
    if (status === 501) return { kind: 'unsupported', message };
    return INCONCLUSIVE;
}

/**
 * The publish key: a hash over every part of the request, each length-prefixed so no two requests share an input. The
 * same command always derives the same key; `newVersion` adds a nonce, so that publish is a version of its own.
 */
function keyOf({ name, mediaType, predecessor, bytes, newVersion }) {
    const hash = crypto.createHash('sha256');
    const nonce = newVersion ? crypto.randomBytes(16) : Buffer.alloc(0);
    for (const part of [Buffer.from(name), Buffer.from(mediaType), Buffer.from(predecessor ?? ''), nonce, bytes]) {
        hash.update(`${part.length}:`).update(part);
    }
    return hash.digest('hex');
}

/** The request for one file, or the `unusable` result that says what is wrong. Nothing leaves the machine before this passes. */
function requestOf({ file, name, predecessor, newVersion }, keyOverride) {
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
        body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        return unusable(`${file} is not UTF-8 text`);
    }
    const key = keyOverride ?? keyOf({ name, mediaType, predecessor, bytes, newVersion });
    const text = JSON.stringify({ key, name, mediaType, body, ...(predecessor === undefined ? {} : { predecessorId: predecessor }) });
    if (Buffer.byteLength(text) > MAX_REQUEST_BYTES) return unusable(`${file} is too large once it is escaped for transport`);
    return { text };
}

/** Asks the control socket once per attempt until a verdict comes or the deadline passes; the same text every time. */
async function ask(route, request, options) {
    const socketPath = options.socket ?? process.env.FACTORY_CONTROL_SOCKET ?? SOCKET;
    const deadline = Date.now() + Math.max(1, options.deadlineMs ?? DEADLINE_MS);
    for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return INCONCLUSIVE;
        const answered = await post(socketPath, request.text, Math.min(remaining, ATTEMPT_MS), `/${route}`);
        if (answered.absent) return { kind: 'absent' };
        const verdict = answered.cut ? INCONCLUSIVE : verdictOf(answered, route);
        if (verdict.kind !== 'inconclusive') return verdict;
        await new Promise((resolve) => setTimeout(resolve, Math.min(RETRY_MS, Math.max(1, deadline - Date.now()))));
    }
}

async function publishArtifact(args, options = {}) {
    // One key for the whole publish, derived from its content: every retry, and every rerun of the command, asks for the same version.
    const request = requestOf(args, options.key);
    if (request.kind) return request;
    return ask('artifact', request, options);
}

/** The request for one result file, or the `unusable` result that says what is wrong. Nothing leaves the machine before this passes. */
function resultRequestOf({ file, schema = RESULT_SCHEMA }) {
    if (!SCHEMA_NAME.test(schema)) return unusable('a schema is letters, digits, ., _, / and -, up to 64');
    let bytes;
    try {
        if (!fs.statSync(file).isFile()) return unusable(`${file} is not a file`);
        if (fs.statSync(file).size > MAX_RESULT_FILE_BYTES) return unusable(`${file} is over ${MAX_RESULT_FILE_BYTES} bytes`);
        bytes = fs.readFileSync(file);
    } catch (error) {
        return unusable(`cannot read ${file}: ${error.code ?? error.message}`);
    }
    let payload;
    try {
        payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
        return unusable(`${file} is not a JSON document`);
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return unusable(`${file} is not a JSON object`);
    // The limit is the payload's JSON, as the board counts it, not the file with its whitespace.
    if (Buffer.byteLength(JSON.stringify(payload)) > MAX_RESULT_BYTES) return unusable(`the payload in ${file} is over ${MAX_RESULT_BYTES} bytes as JSON`);
    const text = JSON.stringify({ schema, payload });
    if (Buffer.byteLength(text) > MAX_REQUEST_BYTES) return unusable(`${file} is too large once it is escaped for transport`);
    return { text };
}

async function submitResult(args, options = {}) {
    const request = resultRequestOf(args);
    if (request.kind) return request;
    return ask('result', request, options);
}

const USAGE =
    'usage: factory-artifact publish <file.md|file.json> <name> [--predecessor <version-id>] [--new-version]\n' +
    '       factory-artifact submit-result <file.json> [--schema <name>]';

/** `publish <file> <name> [--predecessor <id>] [--new-version]` as { file, name, predecessor?, newVersion? }, or null for any other shape. */
function parseArgs(argv) {
    const [verb, file, name, ...rest] = argv;
    if (verb === 'submit-result') {
        const [first, ...others] = argv.slice(1);
        if (!first) return null;
        if (others.length === 0) return { verb, file: first };
        return others.length === 2 && others[0] === '--schema' ? { verb, file: first, schema: others[1] } : null;
    }
    if (verb !== 'publish' || !file || !name) return null;
    const args = { file, name };
    for (let i = 0; i < rest.length; i += 1) {
        if (rest[i] === '--new-version' && !args.newVersion) args.newVersion = true;
        else if (rest[i] === '--predecessor' && args.predecessor === undefined && rest[i + 1]) {
            i += 1;
            args.predecessor = rest[i];
        } else return null;
    }
    return args;
}

function exitWith(code, message) {
    process.stderr.write(`factory-artifact: ${message}\n`);
    process.exit(code);
}

/** The exit of `submit-result`, one line to say what the board did. */
function reportResult(result) {
    switch (result.kind) {
        case 'submitted':
            return process.stderr.write('factory-artifact: result submitted; the last submission before your run ends stands\n');
        case 'stopping':
            return exitWith(EXIT_REFUSED, 'this run is being stopped; nothing was submitted');
        case 'unusable':
            return exitWith(EXIT_USAGE, result.message);
        case 'refused':
            return exitWith(EXIT_REFUSED, `the board refused it: ${result.message}`);
        case 'unsupported':
            return exitWith(EXIT_REFUSED, `${result.message}; nothing was submitted`);
        case 'gone':
            return exitWith(EXIT_REFUSED, 'this attempt is no longer the board\'s to answer; nothing was submitted');
        case 'absent':
            return exitWith(EXIT_REFUSED, 'this environment has no run control; nothing was submitted');
        default:
            return exitWith(EXIT_RETRYABLE, 'no answer from the board; run the same command again');
    }
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!args) return exitWith(EXIT_USAGE, USAGE);
    if (args.verb === 'submit-result') return reportResult(await submitResult(args));
    const result = await publishArtifact(args);
    switch (result.kind) {
        case 'published':
            process.stderr.write(`factory-artifact: published ${args.name} v${result.version.version}\n`);
            return process.stdout.write(`${result.version.id}\n`);
        case 'stopping':
            return exitWith(EXIT_REFUSED, 'this run is being stopped; nothing was published');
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

module.exports = { publishArtifact, submitResult, SOCKET };
