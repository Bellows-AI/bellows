// @ts-check
// The close-time claude-code read: how many assistant response cycles the run's ROOT
// conversation took, and what the run's last words were — both read from the transcript the run
// wrote onto the task volume while it lived (FACTORY_TRANSCRIPT_DIR is the runner's
// CLAUDE_CONFIG_DIR, so the transcript is on disk the moment the CLI writes it — nothing dies
// with the container). One JSON line on stdout; any failure prints `{ "turns": null }` with the
// reason — unmeasured, never zero.
//
// Environment (set by the driver; paths, never credentials):
//   CLAUDE_TRANSCRIPT_DIR — the thread's transcript directory: the path the runner passed as
//                           FACTORY_TRANSCRIPT_DIR. The CLI munges the working directory into
//                           projects/<dir>/, so the transcript is found by glob, not by guess.
//   CLAUDE_SESSION_ID     — the session id the run was given. The file IS the session: matching
//                           the id excludes subagent conversations, which the CLI records under
//                           their own session ids (and, in older layouts, marks isSidechain on
//                           the entries — excluded here too, the same root-only rule either way).
//   RUN_STARTED_AT        — the run's first start as an ISO instant, across every attempt that held it
//                           (the board's `runStartedAt`: an adopted run keeps its lost runner's
//                           turns and usage). A follow-up RESUMES this
//                           transcript, so the count and the summary are bounded to entries
//                           written at or after the run began — its own delta, never the earlier
//                           runs' turns again. Absent, the whole transcript is counted (the
//                           pre-delta shape).
//
// The parse is pinned to the shapes below: a JSONL file where each line is an event object and
// an assistant response is a `type: "assistant"` entry whose message content carries the text
// blocks. A parse miss is null, not a wrong number — a CLI that changes its transcript shape
// costs its turn figure and its summary, never corrupts either.
//
// The same read lifts the run's model usage. Tokens: each assistant message id counted once (the CLI
// writes one entry per content block, every one repeating the message's usage), per model, over the
// same run window — subagent entries riding the file and the subagents' own files under <session>/subagents/ included, since they cost the run too. Input and
// output are always sent; a cache counter a message omits means none. Dollars: the bridge appends
// every `result` event's per-model cost to USAGE_LEDGER beside the transcript; each CLI process's
// figures are cumulative, so the latest per process and model inside the run window is summed. No
// ledger, or no entry for a model, leaves that model's cost null. A CLI killed before its `result`
// leaves tokens in the transcript but no dollars: the ledger covers only turns that finished.
const fs = require('node:fs');
const path = require('node:path');

const RUN_STARTED_MS = Date.parse(process.env.RUN_STARTED_AT ?? '');
const SUMMARY_MAX_CHARS = 400;
// The bound of a submitted answer's summary (core/src/task-results.ts), which this text stands in for.
const FINAL_MESSAGE_MAX_CHARS = 8000;
const CUT_NOTE = '\n[cut: the message is longer]';

// The first `max` characters, by code point: half a surrogate pair is text the board's jsonb columns refuse.
/** @param {string} text @param {number} max */
const cutTo = (text, max) => [...text].slice(0, max).join('');

// The summary's cut: by code point after a whole word, trailing punctuation stripped, ending in an ellipsis,
// within `max` code points in total. Never mid-word, never half a surrogate pair.
/** @param {string} text @param {number} max */
const clip = (text, max) => {
    const points = [...text];
    if (points.length <= max) return text;
    const head = points.slice(0, max - 1).join('');
    const space = head.search(/\s\S*$/);
    return `${(space > 0 ? head.slice(0, space) : head).replace(/[\s,;:.!?]+$/, '')}…`;
};

// The whole final message, line breaks kept, for the task that asked; null when the one-line summary already says
// all of it: the text fits the summary untrimmed and holds no line break to lose.
/** @param {string} text */
const finalMessageOf = (text) => {
    const whole = text.trim();
    const line = whole.replace(/\s+/g, ' ');
    if ([...line].length <= SUMMARY_MAX_CHARS && !/[\r\n]/.test(whole)) return null;
    return cutTo(whole, FINAL_MESSAGE_MAX_CHARS) === whole
        ? whole
        : cutTo(whole, FINAL_MESSAGE_MAX_CHARS - CUT_NOTE.length) + CUT_NOTE;
};
// Written by docker/claude-executor/claude-bridge.cjs; the two must agree on the name and the line shape.
const USAGE_LEDGER = 'factory-usage.jsonl';
const SYNTHETIC_MODEL = '<synthetic>';
const BLOCKED_MARKER = 'FACTORY_BLOCKED:';

// The agent's blocked report: the final text's LAST non-empty line, when it starts with the
// marker — read before the summary collapses the lines, so a mention mid-message never counts.
/** @param {string} text */
const blockedOf = (text) => {
    const last =
        text
            .split('\n')
            .map((/** @type {string} */ line) => line.trim())
            .filter(Boolean)
            .pop() ?? '';
    return last.startsWith(BLOCKED_MARKER) ? cutTo(last.slice(BLOCKED_MARKER.length).trim(), SUMMARY_MAX_CHARS) : null;
};

// The provider's auth refusal: an API-error assistant entry (the CLI writes the failure of a model call as one) that
// names HTTP 401/403 or the provider's invalid-key error. It counts only as the run's LAST entry — a refusal the run
// retried past and recovered from is not evidence. A timeout, a 5xx or an unparseable error is none: an explicit auth
// signal is required. The message is the provider's own sentence, capped; the board strips names before storing it.
const AUTH_STATUS = /\bAPI Error:?\s*(401|403)\b/;
const INVALID_KEY = /authentication[ _]error|invalid x-api-key|invalid api key/i;
// A 403 about a model outside the key's allowlist says nothing about the key itself.
const HTTP_FORBIDDEN = 403;
const MODEL_NOT_ALLOWED = /is not available for this API key/i;
/** A finite non-negative number, or null. @param {any} v */
const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** @param {number | null} total @param {any} v */
const plus = (total, v) => (count(v) === null ? total : (total ?? 0) + v);

/**
 * One ledger line's `[process\0model, model, usd]` figures when it is a row inside the run window, else none.
 * @param {string} line
 * @returns {[string, string, number][]}
 */
const ledgerRow = (line) => {
    let row;
    try {
        row = JSON.parse(line);
    } catch {
        return [];
    }
    if (!row || typeof row.models !== 'object' || row.models === null) return [];
    if (!Number.isNaN(RUN_STARTED_MS)) {
        const at = typeof row.at === 'string' ? Date.parse(row.at) : Number.NaN;
        if (Number.isNaN(at) || at < RUN_STARTED_MS) return [];
    }
    const key = typeof row.process === 'string' ? row.process : '';
    return Object.entries(row.models)
        .filter(([, usd]) => typeof usd === 'number' && count(usd) !== null)
        .map(([model, usd]) => [`${key}\u0000${model}`, model, /** @type {number} */ (usd)]);
};

/**
 * The ledger's dollars per model inside the run window.
 * @param {string} dir
 * @returns {Map<string, number>}
 */
const ledgerCosts = (dir) => {
    /** @type {Map<string, number>} */
    const costs = new Map();
    let raw = '';
    try {
        raw = fs.readFileSync(path.join(dir, USAGE_LEDGER), 'utf8');
    } catch {
        return costs;
    }
    // A CLI's figures are cumulative over its own process: the latest per process and model, then summed.
    /** @type {Map<string, { model: string, usd: number }>} */
    const latest = new Map();
    for (const [id, model, usd] of raw.split('\n').flatMap(ledgerRow)) {
        latest.set(id, { model, usd: Math.max(latest.get(id)?.usd ?? 0, usd) });
    }
    for (const { model, usd } of latest.values()) costs.set(model, (costs.get(model) ?? 0) + usd);
    return costs;
};

/**
 * Books one assistant message's usage under its id, so a message repeated per content block counts once.
 * @param {Map<string, { model: string, usage: any }>} messageUsage
 * @param {any} message
 */
const bookMessageUsage = (messageUsage, message) => {
    if (!message || typeof message.id !== 'string' || typeof message.model !== 'string') return;
    if (message.model === SYNTHETIC_MODEL || !message.usage || typeof message.usage !== 'object') return;
    messageUsage.set(message.id, { model: message.model, usage: message.usage });
};

/** Whether an entry was written inside the run window; one with no usable timestamp is in neither. @param {any} entry */
const inRunWindow = (entry) => {
    if (Number.isNaN(RUN_STARTED_MS)) return true;
    const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
    return !Number.isNaN(at) && at >= RUN_STARTED_MS;
};

/**
 * Books the usage of the subagents' own session files, `<project>/<session>/subagents/*.jsonl` (the newer layout),
 * inside the run window. A subagent's calls cost the run, and its file is never read for turns.
 * @param {string} sessionFile
 * @param {Map<string, { model: string, usage: any }>} messageUsage
 */
const bookSubagentUsage = (sessionFile, messageUsage) => {
    const dir = path.join(sessionFile.slice(0, -'.jsonl'.length), 'subagents');
    let names = [];
    try {
        names = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
    } catch {
        return;
    }
    for (const name of names) {
        for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
            let entry;
            try {
                entry = JSON.parse(line);
            } catch {
                continue;
            }
            if (entry && entry.type === 'assistant' && inRunWindow(entry))
                bookMessageUsage(messageUsage, entry.message);
        }
    }
};

/**
 * The per-model usage answer: tokens from the booked messages, dollars from the ledger.
 * @param {Map<string, { model: string, usage: any }>} messageUsage
 * @param {string} dir
 */
const usageOf = (messageUsage, dir) => {
    const none = { input: null, output: null, cacheRead: null, cacheCreation: null };
    /** @type {Map<string, typeof none>} */
    const perModel = new Map();
    for (const { model, usage } of messageUsage.values()) {
        const held = perModel.get(model) ?? { ...none };
        held.input = plus(held.input, usage.input_tokens);
        held.output = plus(held.output, usage.output_tokens);
        held.cacheRead = plus(held.cacheRead, usage.cache_read_input_tokens ?? 0);
        held.cacheCreation = plus(held.cacheCreation, usage.cache_creation_input_tokens ?? 0);
        perModel.set(model, held);
    }
    const costs = ledgerCosts(dir);
    return [...new Set([...perModel.keys(), ...costs.keys()])].sort().map((model) => ({
        model,
        ...(perModel.get(model) ?? none),
        costUsd: costs.get(model) ?? null,
    }));
};

/** @param {string} text */
const refusalMessage = (text) => {
    const json = text.slice(text.indexOf('{'));
    try {
        const message = JSON.parse(json)?.error?.message;
        if (typeof message === 'string' && message) return cutTo(message, SUMMARY_MAX_CHARS);
    } catch {
        // Not JSON: the text itself is the message.
    }
    return cutTo(text.replace(/\s+/g, ' ').trim(), SUMMARY_MAX_CHARS);
};
/**
 * @param {any} entry
 * @param {string} text
 * @returns {{ status: number, message: string } | null}
 */
const authRefusalOf = (entry, text) => {
    if (entry.isApiErrorMessage !== true) return null;
    const status = AUTH_STATUS.exec(text);
    if (status) {
        if (Number(status[1]) === HTTP_FORBIDDEN && MODEL_NOT_ALLOWED.test(text)) return null;
        return { status: Number(status[1]), message: refusalMessage(text) };
    }
    if (entry.error === 'authentication_failed' || INVALID_KEY.test(text)) {
        return { status: 401, message: refusalMessage(text) };
    }
    return null;
};

try {
    const dir = process.env.CLAUDE_TRANSCRIPT_DIR;
    const sessionId = process.env.CLAUDE_SESSION_ID;
    if (!dir) throw new Error('CLAUDE_TRANSCRIPT_DIR is not set');
    if (!sessionId) throw new Error('CLAUDE_SESSION_ID is not set');
    if (!/^[0-9a-fA-F-]{36}$/.test(sessionId)) throw new Error(`not a session id: ${sessionId}`);

    const projects = path.join(dir, 'projects');
    const found = fs
        .readdirSync(projects, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(projects, e.name, `${sessionId}.jsonl`))
        .find((file) => fs.existsSync(file));
    if (!found) throw new Error(`no transcript for session ${sessionId} under ${projects}`);

    let turns = 0;
    let summary = null;
    let finalMessage = null;
    // The message the last text belongs to: Claude writes each content block of one message as an entry of its own.
    let spoken = { id: '', text: '' };
    let blocked = null;
    let providerAuthRefusal = null;
    /** @type {Map<string, { model: string, usage: any }>} */
    const messageUsage = new Map();
    for (const line of fs.readFileSync(found, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line);
        if (entry.type !== 'assistant') continue;
        // The per-run delta: an entry written before this run began belongs to the run (or
        // runs) before it. An entry with no timestamp cannot be placed in either — skipped
        // rather than mis-booked, for the same reason a parse miss is null.
        if (!Number.isNaN(RUN_STARTED_MS)) {
            const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : null;
            if (at === null || Number.isNaN(at) || at < RUN_STARTED_MS) continue;
        }
        bookMessageUsage(messageUsage, entry.message);
        // A sidechain entry is a subagent conversation riding the same file — not the run's
        // own conversation, never counted as a turn (its usage was booked above).
        if (entry.isSidechain === true) continue;
        turns += 1;
        // The run's summary: the LAST assistant entry that carries text blocks — the agent's
        // final words, collapsed to one line. A run cut off mid-tool-call has none here, and
        // answers null rather than a fabricated line.
        const content = entry.message && entry.message.content;
        const text =
            typeof content === 'string'
                ? content
                : Array.isArray(content)
                  ? content
                        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
                        .map((block) => block.text)
                        .join('\n')
                  : '';
        providerAuthRefusal = authRefusalOf(entry, text);
        if (text && text.trim()) {
            const id = typeof entry.message.id === 'string' ? entry.message.id : '';
            spoken = { id, text: id && id === spoken.id ? `${spoken.text}\n${text}` : text };
            summary = clip(spoken.text.replace(/\s+/g, ' ').trim(), SUMMARY_MAX_CHARS);
            finalMessage = finalMessageOf(spoken.text);
            blocked = blockedOf(spoken.text);
        }
    }
    bookSubagentUsage(found, messageUsage);
    const usage = usageOf(messageUsage, dir);
    console.log(JSON.stringify({ turns, summary, finalMessage, blocked, providerAuthRefusal, usage }));
} catch (e) {
    console.log(
        JSON.stringify({
            turns: null,
            summary: null,
            answer: null,
            blocked: null,
            providerAuthRefusal: null,
            usage: null,
            error: e instanceof Error ? e.message : String(e),
        })
    );
}
