// @ts-check
// The close-time opencode readout: one read-only query pair against the session database a
// finished run left behind — the ROOT session that ran in OPENCODE_DIR (subagents create children
// under a parent_id; the conversation a follow-up continues is the run's own root) and, from its
// messages, the finish reason of the run's last word, the context it reached, its cost, the last
// provider error it recorded, and the run's summary (the last assistant TEXT, what the run did,
// in the agent's own words). One JSON line on stdout; a failure prints one parseable error
// line — an empty answer and a broken query are otherwise indistinguishable to the parse.
//
// The same read exports the task's session records. Every read runs inside ONE
// read transaction, so the raw rows, the normalized stream and the summary line describe a single
// consistent snapshot of the database — never a live file copy, never rows from two moments. When
// EXPORT_LIMIT_BYTES is set, the lines BEFORE the final summary line are the export, each tagged
// with its `stream`:
//   raw        — every row of the session, message and part tables, verbatim
//                ({stream,table,row}): the source of truth.
//   normalized — one event per session, message and part ({stream,kind,source,...}) keeping its
//                provenance (table, row id, session, message) and carrying tool calls and usage.
// Each stream is tail-kept at EXPORT_LIMIT_BYTES at a line boundary; a stream that dropped lines
// leads with {stream,truncated:true,droppedLines}. The summary line stays the LAST line.
//
// Environment (set by the driver; paths, never credentials):
//   OPENCODE_DB  — the session database: <task volume>/.factory/opencode/<root>/opencode/opencode.db,
//                  one directory per task (thread root), so a follow-up's `--session` resumes in it.
//   OPENCODE_DIR — the working directory the run had: the scope that keeps this readout answering
//                  the root session that ran there.
//   RUN_STARTED_MS — the run's start as epoch ms. A follow-up RESUMES the root conversation, so
//                  the turn count and the summary are bounded to messages created at or after
//                  this instant — the run's own delta, never the earlier runs' turns again.
//                  Absent, the whole conversation is counted (the pre-delta shape, kept for
//                  tolerance).
//
// The role is a field INSIDE the message's data JSON, not a column: filtering it in SQL throws
// "no such column: role" on every read, and the failure reads as an empty database. Filtered
// in JS instead, where the parsed role actually is. The message text lives in `part` rows —
// one row per block, keyed by message_id — and a database whose schema predates the table (or
// otherwise refuses the summary read) costs the summary alone, never the rest of the line.
const { DatabaseSync } = require('node:sqlite');

const RUN_STARTED_MS = Number(process.env.RUN_STARTED_MS);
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
const BLOCKED_MARKER = 'FACTORY_BLOCKED:';

// The agent's blocked report: the final text's LAST non-empty line, when it starts with the
// marker — read before the summary collapses the lines, so a mention mid-message never counts.
/** @param {string} text */
const blockedOf = (text) => {
    const last =
        text
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .pop() ?? '';
    return last.startsWith(BLOCKED_MARKER) ? cutTo(last.slice(BLOCKED_MARKER.length).trim(), SUMMARY_MAX_CHARS) : null;
};

const EXPORT_LIMIT_BYTES = Number(process.env.EXPORT_LIMIT_BYTES);
const EXPORT_TABLES = ['session', 'message', 'part'];
const STREAM_RAW = 'raw';
const STREAM_NORMALIZED = 'normalized';

// A blob column has no JSON form; base64 keeps the raw row lossless.
/**
 * @param {string} _key
 * @param {any} value
 */
const rawReplacer = (_key, value) =>
    value instanceof Uint8Array ? { $blob: Buffer.from(value).toString('base64') } : value;

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const INVALID_KEY = /authentication[ _]error|invalid x-api-key|invalid api key|incorrect api key/i;
const MODEL_NOT_ALLOWED = /is not available for this API key/i;
/**
 * The provider's auth refusal an assistant message's error states: an explicit HTTP 401/403, or the provider's
 * invalid-key error type (a 401). Nothing else counts — an error with no status or invalid-key signal is no refusal.
 * @param {any} error
 * @param {unknown} message
 */
const authRefusalOf = (error, message) => {
    if (!error) return null;
    const text = String(message ?? '');
    const status = Number(error.data?.statusCode ?? error.statusCode);
    const explicit = status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN;
    if (status === HTTP_FORBIDDEN && MODEL_NOT_ALLOWED.test(text)) return null;
    if (!explicit && !INVALID_KEY.test(text)) return null;
    return {
        status: explicit ? status : HTTP_UNAUTHORIZED,
        message: cutTo(text, SUMMARY_MAX_CHARS),
    };
};

/** @param {string} text */
const parseJson = (text) => {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
};

// The usage block opencode keeps on an assistant message and on a step-finish part.
/** @param {any} d */
const usageOf = (d) =>
    d && (d.tokens || typeof d.cost === 'number') ? { tokens: d.tokens ?? null, cost: d.cost ?? null } : null;

// One normalized event per part: the text, the tool call (name, call id, status, input, output)
// or the step's usage — whatever else a part is keeps its type and its own data.
/**
 * @param {any} p
 * @param {any} d
 */
const normalizePart = (p, d) => {
    const base = {
        stream: STREAM_NORMALIZED,
        source: { table: 'part', id: String(p.id), session_id: p.session_id, message_id: String(p.message_id) },
    };
    if (d.type === 'text') return { ...base, kind: 'text', text: d.text ?? null };
    if (d.type === 'tool') {
        const state = d.state ?? {};
        return {
            ...base,
            kind: 'tool',
            tool: d.tool ?? null,
            callId: d.callID ?? null,
            status: state.status ?? null,
            input: state.input ?? null,
            output: state.output ?? null,
            error: state.error ?? null,
            time: state.time ?? null,
        };
    }
    if (d.type === 'step-finish') return { ...base, kind: 'step-finish', reason: d.reason ?? null, usage: usageOf(d) };
    return { ...base, kind: d.type ?? 'unknown', data: d };
};

// The newest `limit` bytes of whole lines, with a marker line first when any were dropped.
/**
 * @param {string} stream
 * @param {string[]} lines
 * @param {number} limit
 */
const tailKept = (stream, lines, limit) => {
    const kept = [];
    let bytes = 0;
    let dropped = lines.length;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
        const size = Buffer.byteLength(lines[i] + '\n', 'utf8');
        if (bytes + size > limit && kept.length > 0) break;
        kept.unshift(lines[i]);
        bytes += size;
        dropped = i;
    }
    if (dropped > 0) kept.unshift(JSON.stringify({ stream, truncated: true, droppedLines: dropped }));
    return kept;
};

/** @param {any} s */
const normalizeSession = (s) => ({
    stream: STREAM_NORMALIZED,
    kind: 'session',
    source: { table: 'session', id: String(s.id), session_id: s.id },
    parentSessionId: s.parent_id ?? null,
    directory: s.directory ?? null,
    time: s.time_created ?? null,
});

/**
 * @param {any} m
 * @param {any} d
 */
const normalizeMessage = (m, d) => ({
    stream: STREAM_NORMALIZED,
    kind: 'message',
    source: { table: 'message', id: String(m.id), session_id: m.session_id },
    role: d.role ?? null,
    time: d.time ?? null,
    model: d.modelID ?? d.model?.modelID ?? null,
    provider: d.providerID ?? d.model?.providerID ?? null,
    finish: d.finish ?? null,
    usage: usageOf(d),
    error: d.error ?? null,
});

// Every row of the export tables, read inside the caller's open transaction. A table the schema
// lacks costs its own rows only.
/** @param {import('node:sqlite').DatabaseSync} db */
const readRows = (db) => {
    /** @type {Record<string, any[]>} */
    const rows = {};
    for (const table of EXPORT_TABLES) {
        try {
            rows[table] = db.prepare(`select * from ${table} order by rowid`).all();
        } catch {
            rows[table] = [];
        }
    }
    return rows;
};

// Sessions first, then each message followed by its parts, in row order.
/** @param {Record<string, any[]>} rows */
const normalizedLines = (rows) => {
    const lines = rows.session.map((s) => JSON.stringify(normalizeSession(s)));
    const partsOf = new Map();
    for (const p of rows.part) {
        const held = partsOf.get(String(p.message_id)) ?? [];
        held.push(p);
        partsOf.set(String(p.message_id), held);
    }
    for (const m of rows.message) {
        lines.push(JSON.stringify(normalizeMessage(m, parseJson(m.data) ?? {})));
        for (const p of partsOf.get(String(m.id)) ?? []) {
            const pd = parseJson(p.data);
            if (pd) lines.push(JSON.stringify(normalizePart(p, pd)));
        }
    }
    return lines;
};

/** @param {import('node:sqlite').DatabaseSync} db */
const printExport = (db) => {
    const rows = readRows(db);
    const raw = EXPORT_TABLES.flatMap((table) =>
        rows[table].map((row) => JSON.stringify({ stream: STREAM_RAW, table, row }, rawReplacer))
    );
    for (const line of [
        ...tailKept(STREAM_RAW, raw, EXPORT_LIMIT_BYTES),
        ...tailKept(STREAM_NORMALIZED, normalizedLines(rows), EXPORT_LIMIT_BYTES),
    ]) {
        console.log(line);
    }
};

/** A finite non-negative number, or null. @param {any} v */
const measured = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
/** @param {number | null} total @param {any} v */
const plus = (total, v) => (measured(v) === null ? total : (total ?? 0) + v);

// One assistant message's usage booked under its model. Reasoning tokens are billed as output, so they
// count there. A counter the message does not carry leaves that model's figure unmeasured until a
// message carries it; a message with no model is not attributable and books nothing.
/**
 * @param {Map<string, any>} perModel
 * @param {any} d
 */
function bookUsage(perModel, d) {
    const model = d.modelID ?? d.model?.modelID;
    if (typeof model !== 'string' || !model) return;
    const held = perModel.get(model) ?? {
        input: null,
        output: null,
        cacheRead: null,
        cacheCreation: null,
        costUsd: null,
    };
    const t = d.tokens && typeof d.tokens === 'object' ? d.tokens : {};
    held.input = plus(held.input, t.input);
    const out = measured(t.output) === null ? null : t.output + (measured(t.reasoning) ?? 0);
    held.output = plus(held.output, out);
    held.cacheRead = plus(held.cacheRead, t.cache?.read);
    held.cacheCreation = plus(held.cacheCreation, t.cache?.write);
    held.costUsd = plus(held.costUsd, d.cost);
    perModel.set(model, held);
}

try {
    const dbPath = process.env.OPENCODE_DB;
    const dir = process.env.OPENCODE_DIR;
    if (!dbPath) throw new Error('OPENCODE_DB is not set');
    if (!dir)
        throw new Error(
            'OPENCODE_DIR is not set: the session database is per member, so a readout without a directory answers whichever task closed last'
        );
    const db = new DatabaseSync(dbPath, { readOnly: true });
    // One read transaction: the first read pins the snapshot every later read sees.
    db.exec('BEGIN');
    const s = db
        .prepare('select id from session where parent_id is null and directory = ? order by time_created desc limit 1')
        .get(dir);
    if (s && s.id) {
        const msgs = db.prepare('select id, data from message where session_id=? order by id').all(s.id);
        let finish = null;
        let tokens = 0;
        let cost = 0;
        let error = null;
        // Per-model usage over the same window as the figures above: `modelID` -> counters.
        /** @type {Map<string, { input: number | null, output: number | null, cacheRead: number | null, cacheCreation: number | null, costUsd: number | null }>} */
        const perModel = new Map();
        // The provider's auth refusal that ENDED the run: HTTP 401/403 (or opencode's provider-auth error) on an
        // assistant message, cleared by any later message that went through. A timeout or 5xx is none.
        let authRefusal = null;
        // The agent-turn count: assistant messages of the ROOT session only. Subagent
        // conversations are child sessions under a parent_id, and the session selection above
        // already excluded them — what is left here is exactly the run's own conversation.
        let turns = 0;
        // The run's assistant messages, in conversation order — the summary walks them from
        // the end once the parts are in hand.
        const assistantIds = [];
        for (const m of msgs) {
            const d = JSON.parse(/** @type {string} */ (m.data));
            if (d.role !== 'assistant') continue;
            // The per-run delta: a message whose own created time predates this run belongs to
            // the run (or runs) before it. A message with no usable time cannot be placed in
            // either — skipped rather than mis-booked, for the same reason a parse miss is null.
            if (!Number.isNaN(RUN_STARTED_MS)) {
                const created = d.time && typeof d.time.created === 'number' ? d.time.created : null;
                if (created === null || created < RUN_STARTED_MS) continue;
            }
            turns += 1;
            assistantIds.push(String(m.id));
            if (d.finish) finish = d.finish;
            if (d.tokens && typeof d.tokens.total === 'number') tokens = Math.max(tokens, d.tokens.total);
            if (typeof d.cost === 'number') cost += d.cost;
            bookUsage(perModel, d);
            // The run's last word on why it stopped — an APIError whose provider message is the
            // premature stop's cause. The LAST one wins: an error opencode retried through is
            // history, and only the final rejection explains how the run ended.
            const message = d.error && (d.error.data?.message ?? d.error.message);
            if (typeof message === 'string' && message) error = message;
            authRefusal = authRefusalOf(d.error, message);
        }
        let summary = null;
        let finalMessage = null;
        let blocked = null;
        try {
            const texts = new Map();
            for (const p of db.prepare('select message_id, data from part where session_id=? order by id').all(s.id)) {
                const d = JSON.parse(/** @type {string} */ (p.data));
                if (d.type !== 'text' || typeof d.text !== 'string' || !d.text.trim()) continue;
                const held = texts.get(String(p.message_id));
                texts.set(String(p.message_id), held ? `${held}\n${d.text}` : d.text);
            }
            for (let i = assistantIds.length - 1; i >= 0; i -= 1) {
                const text = texts.get(assistantIds[i]);
                if (!text) continue;
                summary = clip(text.replace(/\s+/g, ' ').trim(), SUMMARY_MAX_CHARS);
                finalMessage = finalMessageOf(text);
                blocked = blockedOf(text);
                break;
            }
        } catch {
            summary = null;
            finalMessage = null;
            blocked = null;
        }
        if (Number.isFinite(EXPORT_LIMIT_BYTES) && EXPORT_LIMIT_BYTES > 0) printExport(db);
        const usage = [...perModel].sort(([a], [b]) => (a < b ? -1 : 1)).map(([model, held]) => ({ model, ...held }));
        console.log(
            JSON.stringify({
                id: s.id,
                finish,
                tokens,
                cost,
                turns,
                summary,
                finalMessage,
                blocked,
                error,
                authRefusal,
                usage,
            })
        );
    } else {
        console.log(JSON.stringify({ error: `no session ran in ${dir}` }));
    }
} catch (e) {
    console.log(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
}
