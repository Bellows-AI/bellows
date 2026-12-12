#!/usr/bin/env node
/**
 * The provider's auth refusal of the run's key, read once when the CLI has ended (the entrypoint runs it on a non-zero
 * exit). The close-time session read says the same on its own path; this prints the one marker line the driver reads from
 * the output tail when that read cannot (`FACTORY_PROVIDER_AUTH_REFUSED: <status> <message>`, loop-ledger.ts).
 *
 * Evidence is the member log's last word for THIS run (bound by its boot line, like rate-limit-watch.cjs): a `stream
 * error` carrying a 401/403 after a status word (`HTTP`, `status`, `API Error`) or the invalid-key wording. A run that kept logging after it recovered; a
 * timeout, a 5xx or an unreadable log prints nothing.
 *
 * Environment (set by the entrypoint; paths, never credentials): WORKDIR, XDG_DATA_HOME (unset means inert).
 */
const { closeSync, fstatSync, openSync, readSync } = require('node:fs');
const { join } = require('node:path');

const MARKER = 'FACTORY_PROVIDER_AUTH_REFUSED:';
const TAIL_BYTES = 4 * 1024 * 1024;
const MESSAGE_MAX = 300;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const INVALID_KEY = /authentication[ _]error|invalid x-api-key|invalid api key|incorrect api key/i;
const MODEL_NOT_ALLOWED = /is not available for this API key/i;

const WORKDIR = process.env.WORKDIR ?? process.cwd();
const DATA = (process.env.XDG_DATA_HOME ?? '').trim();
if (!DATA || !WORKDIR) process.exit(0);

/** The log's last TAIL_BYTES as lines, or null when it cannot be read. */
function tail() {
    try {
        const fd = openSync(join(DATA, 'opencode', 'log', 'opencode.log'), 'r');
        try {
            const size = fstatSync(fd).size;
            const length = Math.min(size, TAIL_BYTES);
            const buf = Buffer.alloc(length);
            readSync(fd, buf, 0, length, size - length);
            return buf.toString('utf8').split('\n');
        } finally {
            closeSync(fd);
        }
    } catch {
        return null;
    }
}

/** The status a stream error's message states, or null: a 401/403 after a status word, else the invalid-key wording as 401. A 403 about a model outside the key's allowlist is none. */
function statusOf(message) {
    const explicit = /\b(?:HTTP|status(?:Code| code)?|API ?Error)[\s:=]*(401|403)\b(?!\.\d)/i.exec(message);
    if (explicit) {
        const status = Number(explicit[1]);
        return status === HTTP_FORBIDDEN ? (MODEL_NOT_ALLOWED.test(message) ? null : HTTP_FORBIDDEN) : HTTP_UNAUTHORIZED;
    }
    return INVALID_KEY.test(message) ? HTTP_UNAUTHORIZED : null;
}

const lines = tail();
if (lines === null) process.exit(0);
const boot = lines.findLastIndex(
    (line) =>
        line.includes('creating instance') &&
        (line.includes(`directory=${WORKDIR}`) || line.includes(`directory="${WORKDIR}"`)) &&
        /\brun=[0-9A-Za-z_-]+/.test(line)
);
if (boot === -1) process.exit(0);
const runId = /\brun=([0-9A-Za-z_-]+)/.exec(lines[boot])[1];
const mine = lines.slice(boot + 1).filter((line) => line.includes(` run=${runId} `));
const last = mine.at(-1);
if (last === undefined || !last.includes('stream error')) process.exit(0);
const message = /error\.error="([^"]*)"/.exec(last)?.[1] ?? '';
const status = statusOf(message);
if (status === null) process.exit(0);
process.stdout.write(`${MARKER} ${status} ${message.replace(/\s+/g, ' ').trim().slice(0, MESSAGE_MAX)}\n`);
