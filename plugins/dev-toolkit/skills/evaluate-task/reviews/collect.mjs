#!/usr/bin/env node
// List every review round one task received, with its words, for the review-finding judge.
//
//   node collect.mjs --task <label> [--evidence <evidence.json>] [<transcript.jsonl>...]
//
// Sources (lib.mjs SOURCES):
// - `codex`: a Bash or Read call in a Claude Code transcript that reads a `codex-<stage>-…-r<n>.out`
//   file (the fix skill's Codex round output); the result is the round.
// - `subagent`: an Agent/Task call whose `subagent_type` is `reviewer` (any plugin prefix); the
//   round is its synchronous result, else the handback or last text in that agent's own transcript
//   (pass the agent stream files too), else the `<result>` of its task notification.
// - `named_reviewer`: a Bash call whose answer is a review service's JSON (`done: true`, a string
//   `verdict`, `findings`); the last such answer per command (a poll of one review) is the round.
// - `github`: `review_comment` events of an evidence document that carry `detail.text`.
// A source with nothing to read is `unmeasured` with the reason, never an empty success.
// Deterministic: no clock, no network, stable order. Exit 2 on usage or unreadable input.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SOURCES } from './lib.mjs';

const USAGE = 'usage: collect.mjs --task <label> [--evidence <evidence.json>] [<transcript.jsonl>...]';
const ROUND_TEXT_LIMIT = 12000;
const CODEX_OUT = /codex-(plan|code)?[^\s/'"]*?(?:-r(\d+))?\.out\b/;
const REVIEWER_AGENT = /(^|:)reviewer$/;
const ASYNC_NOTICE = /^Async agent launched/;
const BACKGROUND_NOTICE = /^Command running in background with ID/;
const HANDED_BACK = /delivered to you as a message/;

const text = (v) => (typeof v === 'string' && v.trim() !== '' ? v : null);
const blocksOf = (entry) => (Array.isArray(entry?.message?.content) ? entry.message.content : []);
const capped = (s) => s.slice(0, ROUND_TEXT_LIMIT);

/** A tool result's text: a string, or its text blocks joined. */
const resultText = (block) => {
    const c = block?.content;
    if (typeof c === 'string') return text(c);
    if (Array.isArray(c)) return text(c.map((b) => (b?.type === 'text' ? String(b.text ?? '') : '')).join('\n'));
    return null;
};

/** One transcript file as `{file, line, entry}` rows; an unparsable line is skipped (a torn write). */
const rowsOf = (file, raw) =>
    raw.split('\n').flatMap((l, i) => {
        if (!l.trim()) return [];
        try {
            return [{ file, line: i + 1, entry: JSON.parse(l) }];
        } catch {
            return [];
        }
    });

const pointer = (row) => `tx:${row.file}:${row.line}`;

/** The tool results of the main (non-sidechain) rows, by tool_use id. */
const resultsById = (rows) => {
    const out = new Map();
    for (const row of rows) {
        for (const b of blocksOf(row.entry)) if (b?.type === 'tool_result' && b.tool_use_id) out.set(b.tool_use_id, { row, block: b });
    }
    return out;
};

/** What an agent's own transcript hands back: its SubagentHandback message, else its last text. */
const agentReport = (rows, agentId) => {
    let last = null;
    for (const row of rows) {
        if (row.entry.agentId !== agentId || row.entry.type !== 'assistant') continue;
        for (const b of blocksOf(row.entry)) {
            if (b?.type === 'tool_use' && /Handback$/.test(String(b.name)) && text(b.input?.message)) last = { row, text: b.input.message };
            else if (b?.type === 'text' && text(b.text)) last = { row, text: b.text };
        }
    }
    return last;
};

const notificationReport = (rows, agentId) => {
    for (const row of rows) {
        const raw = typeof row.entry.message?.content === 'string' ? row.entry.message.content : String(row.entry.content ?? '');
        if (!raw.includes('<task-notification>') || !raw.includes(`<task-id>${agentId}</task-id>`)) continue;
        const result = raw.match(/<result>([\s\S]*?)<\/result>/)?.[1];
        if (text(result) && !HANDED_BACK.test(result)) return { row, text: result.trim() };
    }
    return null;
};

/** A finished review service answer as words, recognised by its shape, never by a command name. */
const namedText = (raw) => {
    let answer;
    try {
        answer = JSON.parse(raw);
    } catch {
        return null;
    }
    if (answer?.done !== true || typeof answer.verdict !== 'string' || !('findings' in answer)) return null;
    const findings = Array.isArray(answer.findings) ? answer.findings.join('\n') : (text(answer.findings) ?? '');
    return `verdict: ${answer.verdict ?? 'none'}\n${findings}`.trim();
};

/** The rounds of the transcripts: codex reads, reviewer subagents, named reviews. */
const transcriptRounds = (rows) => {
    const main = rows.filter((r) => r.entry.isSidechain !== true);
    const results = resultsById(main);
    const rounds = [];
    const seenCodex = new Set();
    const seenUses = new Set();
    const named = new Map();
    for (const row of main) {
        if (row.entry.type !== 'assistant') continue;
        for (const use of blocksOf(row.entry)) {
            // A resumed session's next attempt file can repeat a call: one tool_use id is one call.
            if (use?.type !== 'tool_use' || seenUses.has(use.id)) continue;
            seenUses.add(use.id);
            const result = results.get(use.id);
            const said = result && result.block.is_error !== true ? resultText(result.block) : null;
            const command = String(use.input?.command ?? '');
            const at = row.entry.timestamp ?? null;
            if (use.name === 'Bash' || use.name === 'Read') {
                const target = use.name === 'Read' ? String(use.input?.file_path ?? '') : command;
                const codex = target.match(CODEX_OUT);
                // A command that runs codex exec writes the file; only a read of it returns the words.
                // The same file read twice is one round; two rounds that both say "No blockers." are two.
                // A background launch answers with a notice, not the file's words: the read comes later.
                const words = said && !BACKGROUND_NOTICE.test(said) ? said : null;
                if (codex && words && !/\bcodex\s+exec\b/.test(command) && !seenCodex.has(`${codex[0]}\n${said}`)) {
                    seenCodex.add(`${codex[0]}\n${said}`);
                    rounds.push({ source: 'codex', stage: codex[1] ?? null, round: codex[2] ? Number(codex[2]) : null, name: null, at, text: said, evidence: [pointer(row), pointer(result.row)] });
                }
                const answer = use.name === 'Bash' && said ? namedText(said) : null;
                if (answer) named.set(command, { source: 'named_reviewer', stage: 'code', round: null, name: command.trim().split(/\s+/).at(-1) ?? null, at, text: answer, evidence: [pointer(row), pointer(result.row)] });
            }
            if ((use.name === 'Agent' || use.name === 'Task') && REVIEWER_AGENT.test(String(use.input?.subagent_type ?? ''))) {
                const agentId = result?.row.entry.toolUseResult?.agentId ?? said?.match(/agentId: (\w+)/)?.[1] ?? null;
                const report =
                    said && !ASYNC_NOTICE.test(said)
                        ? { row: result.row, text: said }
                        : agentId
                          ? (agentReport(rows, agentId) ?? notificationReport(rows, agentId))
                          : null;
                const base = { source: 'subagent', stage: null, round: null, name: text(use.input?.description), at };
                rounds.push(
                    report
                        ? { ...base, text: report.text, evidence: [pointer(row), pointer(report.row)] }
                        : { ...base, text: null, evidence: [pointer(row)], missing: 'the reviewer agent left no report in the transcripts given' }
                );
            }
        }
    }
    return [...rounds, ...named.values()];
};

const githubRounds = (evidence) =>
    (evidence.events ?? [])
        .filter((e) => e?.type === 'review_comment' && text(e.detail?.text))
        .map((e) => ({ source: 'github', stage: 'code', round: null, name: e.actor ?? null, path: e.detail.path ?? null, at: e.at ?? null, text: e.detail.text, evidence: [`event:${e.seq}`] }));

/** The rounds document for one task. `transcripts` is `[{file, raw}]`; `evidence` an evidence document or null. */
export const collect = ({ task, evidence = null, transcripts = [] }) => {
    const rows = transcripts.flatMap(({ file, raw }) => rowsOf(file, raw));
    const fromTx = transcripts.length ? transcriptRounds(rows) : [];
    const fromGh = evidence ? githubRounds(evidence) : [];
    const all = [...fromTx, ...fromGh]
        .map((r) => ({ ...r, text: r.text === null ? null : capped(r.text) }))
        .sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')) || a.evidence[0].localeCompare(b.evidence[0]));
    const rounds = all.map((r, i) => ({ ref: `round:${i}`, ...r }));
    const unmeasured = [];
    if (!transcripts.length) {
        for (const s of ['codex', 'subagent', 'named_reviewer']) unmeasured.push({ source: s, reason: 'no transcript given' });
    }
    if (!evidence) unmeasured.push({ source: 'github', reason: 'no evidence document given' });
    else if ((evidence.events ?? []).some((e) => e?.type === 'review_comment' && !text(e.detail?.text))) {
        unmeasured.push({ source: 'github', reason: 'review comments without text (evidence enriched before comment text was kept)' });
    }
    for (const r of rounds.filter((x) => x.text === null)) unmeasured.push({ source: r.source, reason: `${r.ref}: ${r.missing}` });
    const bySource = Object.fromEntries(SOURCES.map((s) => [s, rounds.filter((r) => r.source === s).length]));
    return { schemaVersion: 1, task, rounds: rounds.map(({ missing, ...r }) => r), bySource, unmeasured };
};

export const main = (argv, read = (file) => readFileSync(file, 'utf8')) => {
    try {
        let task = null;
        let evidence = null;
        const files = [];
        for (let i = 0; i < argv.length; i++) {
            if (argv[i] === '--task') task = argv[++i] ?? null;
            else if (argv[i] === '--evidence') evidence = JSON.parse(read(argv[++i]));
            else if (argv[i].startsWith('--')) throw new Error(USAGE);
            else files.push(argv[i]);
        }
        if (!text(task)) throw new Error(USAGE);
        const transcripts = files.map((f) => ({ file: basename(f), raw: read(f) }));
        return { code: 0, out: `${JSON.stringify(collect({ task, evidence, transcripts }), null, 2)}\n`, err: '' };
    } catch (err) {
        return { code: 2, out: '', err: `collect.mjs: ${err.message}\n` };
    }
};

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    const { code, out, err } = main(process.argv.slice(2));
    process.stdout.write(out);
    process.stderr.write(err);
    process.exitCode = code;
}
