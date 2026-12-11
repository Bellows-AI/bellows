#!/usr/bin/env node
// Assemble everything a semantic judge needs for one board task into one directory.
//
//   node bundle.mjs <investigate.json> <outDir> [--max-transcript-bytes N]
//
// Writes investigate.json, evidence.json, dimensions.json, candidates.json (the existing chain,
// called in-process), spec.json, transcript.<runId>.jsonl + .digest.json per run, pr.json + pr.diff
// when the task has a pull request, and manifest.json naming each file's source and whether it is
// measured. Only the injectable runner `run(command, args) -> stdout` touches a CLI or the network;
// a failing read is recorded as `unmeasured` with its reason and never fails the bundle.
// Exit: 0 written, 2 usage, unreadable input, or the chain could not run.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { candidates } from '../causes/candidates.mjs';
import { score } from '../dimensions/score.mjs';
import { enrich, parseJsonStream } from '../evidence/enrich.mjs';
import { extractBoard } from '../evidence/extract.mjs';
import { digest } from './digest.mjs';

export const DEFAULT_MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
export const DIFF_MAX_LINES = 4000;
const USAGE = 'usage: bundle.mjs <investigate.json> <outDir> [--max-transcript-bytes N]\n';
const MAX_BUFFER = 256 * 1024 * 1024;
const MAIN_SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSCRIPT_STREAM = 'transcript';
const PR_FIELDS = 'title,body,files,reviews,comments';
/** A tracker key: 2+ capitals, a dash, digits (`ABC-123`); the first one in the task text wins. */
export const ISSUE_KEY = /\b([A-Z][A-Z0-9]+-\d+)\b/;
/** A GitHub issue reference: `owner/repo#12`, a bare `#12`, or an issues URL. */
export const GITHUB_REF = /(?:[\w.-]+\/[\w.-]+)?#\d+\b|github\.com\/[^/\s]+\/[^/\s]+\/issues\/\d+/;

/** The default runner: stdout on success, a thrown reason otherwise. */
export const cliRunner = (command, args) => {
    const r = spawnSync(command, args, { encoding: 'utf8', maxBuffer: MAX_BUFFER });
    if (r.error) throw new Error(`${command} could not run: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`${command} ${args[0]} failed (exit ${r.status}): ${String(r.stderr).trim().slice(0, 300)}`);
    return r.stdout;
};

const unmeasured = (reason) => ({ state: 'unmeasured', reason });
const reasonOf = (e) => (e instanceof Error ? e.message : String(e));
const text = (v) => (typeof v === 'string' && v !== '' ? v : null);

const threadOf = (input) =>
    [...(input?.data ?? input).thread].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));

/** The task's spec: a tracker issue its first command names, else the command itself. */
export const readSpec = (command, run) => {
    const body = text(command);
    if (!body) return unmeasured('the first run has no command');
    const key = ISSUE_KEY.exec(body)?.[1];
    if (!key) {
        if (GITHUB_REF.test(body)) return unmeasured('the task references a GitHub issue, which is not fetched');
        return { state: 'measured', source: 'task', text: body };
    }
    try {
        const raw = JSON.parse(run('linear', ['issue', 'view', key, '--json']));
        const issue = raw?.issue ?? raw;
        if (!text(issue?.title)) throw new Error('the issue has no title');
        return { state: 'measured', source: 'linear', key, title: issue.title, description: typeof issue.description === 'string' ? issue.description : '' };
    } catch (e) {
        return unmeasured(`${key} could not be fetched with linear: ${reasonOf(e)}`);
    }
};

/** The main agent session of a run: the `transcript` stream whose session is not a subagent's (`agent-…`). */
export const mainSession = (listing) => {
    const streams = Array.isArray(listing) ? listing : (listing?.data?.streams ?? listing?.streams ?? []);
    const sessions = streams
        .filter((s) => (s.stream ?? s.name) === TRANSCRIPT_STREAM)
        .map((s) => s.session ?? s.sessionId)
        .filter((s) => typeof s === 'string' && !s.startsWith('agent-'));
    return sessions.find((s) => MAIN_SESSION.test(s)) ?? sessions[0] ?? null;
};

/**
 * The transcript text of a `bellows job read --json` answer. `--all` prints one envelope per page, back to
 * back; the transcript is the concatenation of every `data.segments[].text` in order. `offset` and
 * `gapBefore` (strings in the envelope) are the first segment's: a run resumed from a session starts mid-file.
 */
export const transcriptOf = (raw) => {
    const segments = parseJsonStream(raw).flatMap((doc) => {
        if (doc?.ok === false || !Array.isArray(doc?.data?.segments)) throw new Error('the read answered no segments');
        return doc.data.segments;
    });
    const number = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
    return {
        text: segments.map((s) => (typeof s.text === 'string' ? s.text : '')).join(''),
        offset: number(segments[0]?.offset),
        gapBefore: number(segments[0]?.gapBefore),
        incomplete: segments.some((s) => s.state !== 'ok'),
    };
};

const cut = (raw, maxBytes) => {
    const buf = Buffer.from(raw, 'utf8');
    if (buf.length <= maxBytes) return { kept: raw, truncated: false, bytes: buf.length };
    const head = buf.subarray(0, maxBytes).toString('utf8');
    return { kept: head.slice(0, head.lastIndexOf('\n') + 1), truncated: true, bytes: buf.length };
};

/** `{files, entries}` for one run: transcript.<id>.jsonl and its digest, or an unmeasured digest. */
const readTranscript = (runId, run, maxBytes) => {
    const digestFile = `transcript.${runId}.digest.json`;
    const failed = (reason) => ({ files: { [digestFile]: unmeasured(reason) }, entries: [{ file: digestFile, source: `bellows job streams ${runId}`, ...unmeasured(reason) }] });
    let session;
    try {
        session = mainSession(JSON.parse(run('bellows', ['job', 'streams', runId, '--json'])));
    } catch (e) {
        return failed(`streams of ${runId} could not be listed: ${reasonOf(e)}`);
    }
    if (!session) return failed(`run ${runId} has no main-session transcript stream`);
    let raw;
    try {
        raw = run('bellows', ['job', 'read', runId, '--stream', TRANSCRIPT_STREAM, '--session', session, '--all', '--json']);
    } catch (e) {
        return failed(`transcript of ${runId} could not be read: ${reasonOf(e)}`);
    }
    let read;
    try {
        read = transcriptOf(raw);
    } catch (e) {
        return failed(`transcript of ${runId} could not be parsed: ${reasonOf(e)}`);
    }
    const { kept, truncated, bytes } = cut(read.text, maxBytes);
    const slice = { offset: read.offset, gapBefore: read.gapBefore, incomplete: read.incomplete };
    const d = digest(read.text, { runId, session, ...slice, rawBytes: bytes, rawTruncated: truncated, ...(truncated ? { rawKeptBytes: Buffer.byteLength(kept) } : {}) });
    const source = `bellows job read ${runId} --stream transcript --session ${session}`;
    return {
        files: { [`transcript.${runId}.jsonl`]: kept, [digestFile]: d },
        entries: [
            { file: `transcript.${runId}.jsonl`, source, state: 'measured', ...(truncated ? { note: `truncated to ${maxBytes} bytes` } : {}) },
            { file: digestFile, source: 'derived from the transcript', state: d.state, ...(d.state === 'unmeasured' ? { reason: d.reason } : {}) },
        ],
    };
};

/** `{files, entries}` for the pull request the thread published, or a manifest note when there is none. */
const readPr = (thread, run) => {
    const url = text(thread.find((r) => r?.publication?.prUrl)?.publication.prUrl);
    if (!url) return { files: {}, entries: [{ file: 'pr.json', source: 'gh pr view', state: 'absent', reason: 'the task has no pull request' }] };
    const files = {};
    const entries = [];
    try {
        files['pr.json'] = JSON.parse(run('gh', ['pr', 'view', url, '--json', PR_FIELDS]));
        entries.push({ file: 'pr.json', source: `gh pr view ${url}`, state: 'measured' });
    } catch (e) {
        entries.push({ file: 'pr.json', source: `gh pr view ${url}`, ...unmeasured(reasonOf(e)) });
    }
    try {
        const lines = run('gh', ['pr', 'diff', url]).split('\n');
        const capped = lines.length > DIFF_MAX_LINES;
        files['pr.diff'] = `${lines.slice(0, DIFF_MAX_LINES).join('\n')}\n`;
        entries.push({ file: 'pr.diff', source: `gh pr diff ${url}`, state: 'measured', ...(capped ? { note: `truncated to ${DIFF_MAX_LINES} lines` } : {}) });
    } catch (e) {
        entries.push({ file: 'pr.diff', source: `gh pr diff ${url}`, ...unmeasured(reasonOf(e)) });
    }
    return { files, entries };
};

/** The bundle as `{files: {name: object|string}, manifest}`; `run` is the injectable runner. */
export const assemble = (input, { run = cliRunner, maxTranscriptBytes = DEFAULT_MAX_TRANSCRIPT_BYTES } = {}) => {
    const thread = threadOf(input);
    let enriched = input;
    let enrichmentNote = {};
    try {
        enriched = enrich(input, (args) => run('gh', args));
    } catch (e) {
        enrichmentNote = { note: `pull request enrichment left out: ${reasonOf(e)}` };
    }
    const evidence = extractBoard(enriched);
    const files = { 'investigate.json': input, 'evidence.json': evidence, 'dimensions.json': score(evidence), 'candidates.json': candidates(evidence) };
    const entries = [
        { file: 'investigate.json', source: 'bellows job investigate', state: 'measured' },
        { file: 'evidence.json', source: 'evidence/extract.mjs', state: 'measured', ...enrichmentNote },
        { file: 'dimensions.json', source: 'dimensions/score.mjs', state: 'measured' },
        { file: 'candidates.json', source: 'causes/candidates.mjs', state: 'measured' },
    ];
    const spec = readSpec(thread[0]?.command, run);
    files['spec.json'] = spec;
    entries.push({ file: 'spec.json', source: spec.source === 'linear' ? `linear issue view ${spec.key}` : 'the first run command', state: spec.state, ...(spec.reason ? { reason: spec.reason } : {}) });
    for (const r of thread) {
        const t = readTranscript(r.id, run, maxTranscriptBytes);
        Object.assign(files, t.files);
        entries.push(...t.entries);
    }
    const pr = readPr(thread, run);
    Object.assign(files, pr.files);
    entries.push(...pr.entries);
    return { files, manifest: { schemaVersion: 1, source: evidence.source, files: entries } };
};

export const write = (outDir, { files, manifest }) => {
    mkdirSync(outDir, { recursive: true });
    for (const [name, body] of Object.entries(files)) {
        writeFileSync(join(outDir, name), typeof body === 'string' ? body : `${JSON.stringify(body, null, 2)}\n`);
    }
    writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
};

export const main = (argv, { run = cliRunner } = {}) => {
    const args = [...argv];
    let maxTranscriptBytes = DEFAULT_MAX_TRANSCRIPT_BYTES;
    const flag = args.indexOf('--max-transcript-bytes');
    if (flag >= 0) {
        maxTranscriptBytes = Number(args[flag + 1]);
        args.splice(flag, 2);
        if (!Number.isInteger(maxTranscriptBytes) || maxTranscriptBytes < 0) return { code: 2, stderr: USAGE };
    }
    if (args.length !== 2) return { code: 2, stderr: USAGE };
    try {
        write(args[1], assemble(JSON.parse(readFileSync(args[0], 'utf8')), { run, maxTranscriptBytes }));
        return { code: 0, stderr: '' };
    } catch (e) {
        return { code: 2, stderr: `bundle.mjs: ${reasonOf(e)}\n` };
    }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { code, stderr } = main(process.argv.slice(2));
    process.stderr.write(stderr);
    process.exitCode = code;
}
