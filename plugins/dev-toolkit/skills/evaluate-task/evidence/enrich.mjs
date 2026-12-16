#!/usr/bin/env node
// Enrich one board task's investigate JSON with what GitHub knows and `investigate` does not print.
//
//   node enrich.mjs <investigate.json>   prints the same JSON with an `enrichment` block
//
// `enrichment` is what extract.mjs reads: `pr` ({state, mergedAt, closedAt, mergedBy, reviewComments[]}) and
// `commits` ([{sha, at}]). Counts, times, `human`/`automation`, and a review comment's text (capped,
// email addresses masked) and file path are kept: no login, name, email or avatar is ever written.
// Without a publication the block is `{}`.
// A failing, empty or malformed `gh` answer is inconclusive: exit 1 with the reason, print nothing,
// never a guessed state. The only network access is the injectable `gh` runner.
// Exit: 0 printed, 1 inconclusive answer, 2 usage or unreadable input.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ACTOR = { human: 'human', automation: 'automation' };
const PR_STATES = { MERGED: 'merged', OPEN: 'open', CLOSED: 'closed' };
const VIEW_FIELDS = 'state,mergedAt,closedAt,mergedBy,commits,reviews';
const PR_URL_PATTERN = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/;
const USAGE = 'usage: enrich.mjs <investigate.json>\n';
const GH_MAX_BUFFER = 64 * 1024 * 1024;
const COMMENT_TEXT_LIMIT = 4000;
const EMAIL_PATTERN = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

const text = (v) => (typeof v === 'string' && v !== '' ? v : null);

/** The default runner: `gh <args>`, stdout on success, a thrown reason otherwise. */
export const ghRunner = (args) => {
    const r = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: GH_MAX_BUFFER });
    if (r.error) throw new Error(`gh could not run: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`gh ${args[0]} failed (exit ${r.status}): ${String(r.stderr).trim().slice(0, 300)}`);
    return r.stdout;
};

/** Every top-level JSON value in `raw`: `gh api --paginate` prints one array per page, back to back. */
export const parseJsonStream = (raw) => {
    const values = [];
    let depth = 0;
    let inString = false;
    let escaped = false;
    let start = -1;
    for (let i = 0; i < raw.length; i++) {
        const c = raw[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (c === '\\') escaped = true;
            else if (c === '"') inString = false;
        } else if (c === '"') inString = true;
        else if (c === '[' || c === '{') {
            if (depth === 0) start = i;
            depth++;
        } else if (c === ']' || c === '}') {
            depth--;
            if (depth === 0) values.push(JSON.parse(raw.slice(start, i + 1)));
            if (depth < 0) throw new Error('unbalanced JSON');
        } else if (depth === 0 && !/\s/.test(c)) throw new Error('unexpected text outside JSON');
    }
    if (depth !== 0 || inString) throw new Error('truncated JSON');
    return values;
};

const isBot = (account) =>
    account?.is_bot === true || account?.type === 'Bot' || /\[bot\]$/.test(account?.login ?? '') || /^app\//.test(account?.login ?? '');
const actorOf = (account) => (isBot(account) ? ACTOR.automation : ACTOR.human);

const iso = (value, what) => {
    const t = Date.parse(text(value) ?? '');
    if (Number.isNaN(t)) throw new Error(`${what} has no usable time`);
    return new Date(t).toISOString();
};
/** A review comment's words, for the review-finding lane: capped, email addresses masked. */
const commentText = (body) => text(body)?.replace(EMAIL_PATTERN, '<email>').slice(0, COMMENT_TEXT_LIMIT) ?? null;
const byTime = (a, b) => a.at.localeCompare(b.at) || String(a.sha ?? '').localeCompare(String(b.sha ?? ''));

const readJson = (raw, what) => {
    if (!text(raw) || !raw.trim()) throw new Error(`${what} answered nothing`);
    try {
        return JSON.parse(raw);
    } catch {
        throw new Error(`${what} did not answer JSON`);
    }
};

const publicationOf = (input) => {
    const data = input?.data ?? input;
    for (const run of Array.isArray(data?.thread) ? data.thread : []) {
        if (run?.publication) return run.publication;
    }
    return null;
};

const locate = (publication) => {
    const url = text(publication.prUrl);
    const match = url?.match(PR_URL_PATTERN);
    if (!url || !match) throw new Error('the publication has no usable pull request URL');
    return { url, repo: `${match[1]}/${match[2]}`, number: match[3] };
};

const readPr = (view) => {
    const state = PR_STATES[view?.state];
    if (!state) throw new Error(`gh pr view reported no known state (${JSON.stringify(view?.state ?? null)})`);
    if (!Array.isArray(view.commits)) throw new Error('gh pr view listed no commits');
    let mergedAt = null;
    let mergedBy = null;
    // Only a pull request closed unmerged has a close time of its own: a merge is its end.
    const closedAt = state === 'closed' && text(view.closedAt) ? iso(view.closedAt, 'gh pr view closedAt') : null;
    if (state === 'merged') {
        mergedAt = iso(view.mergedAt, 'gh pr view mergedAt');
        if (!view.mergedBy) throw new Error('gh pr view reported a merged pull request with no merger');
        mergedBy = actorOf(view.mergedBy);
    }
    const commits = view.commits
        .map((c) => ({ sha: text(c?.oid) ?? text(c?.sha), at: iso(c?.committedDate, 'a commit') }))
        .map((c) => {
            if (!c.sha) throw new Error('a commit has no sha');
            return c;
        })
        .sort(byTime);
    // A submitted review that says something is a review comment; an empty approval is not.
    const reviews = (Array.isArray(view.reviews) ? view.reviews : [])
        .filter((r) => text(r?.body) && text(r?.submittedAt))
        .map((r) => ({ at: iso(r.submittedAt, 'a review'), actor: actorOf(r.author), text: commentText(r.body), path: null }));
    return { state, mergedAt, closedAt, mergedBy, commits, reviews };
};

const readLineComments = (raw) => {
    if (!raw.trim()) throw new Error('gh api comments answered nothing');
    let pages;
    try {
        pages = parseJsonStream(raw);
    } catch (e) {
        throw new Error(`gh api comments did not answer JSON (${e.message})`);
    }
    if (pages.length === 0 || !pages.every(Array.isArray)) throw new Error('gh api comments did not answer a list');
    return pages.flat().map((c) => ({
        at: iso(c?.created_at, 'a review comment'),
        actor: actorOf(c?.user),
        text: commentText(c?.body),
        path: text(c?.path),
    }));
};

/** The input with its `enrichment` replaced by what GitHub says; `run(args)` is the injectable `gh`. */
export const enrich = (input, run = ghRunner) => {
    const publication = publicationOf(input);
    if (!publication) return { ...input, enrichment: {} };
    const target = locate(publication);
    const { commits, reviews, ...pr } = readPr(readJson(run(['pr', 'view', target.url, '--json', VIEW_FIELDS]), 'gh pr view'));
    const lineComments = readLineComments(run(['api', `repos/${target.repo}/pulls/${target.number}/comments`, '--paginate']));
    return {
        ...input,
        enrichment: { pr: { ...pr, reviewComments: [...reviews, ...lineComments].sort(byTime) }, commits },
    };
};

export const main = (argv, { run = ghRunner } = {}) => {
    if (argv.length !== 1) return { code: 2, stdout: '', stderr: USAGE };
    let input;
    try {
        input = JSON.parse(readFileSync(argv[0], 'utf8'));
    } catch (e) {
        return { code: 2, stdout: '', stderr: `enrich.mjs: ${e.message}\n` };
    }
    try {
        return { code: 0, stdout: `${JSON.stringify(enrich(input, run), null, 2)}\n`, stderr: '' };
    } catch (e) {
        return { code: 1, stdout: '', stderr: `enrich.mjs: inconclusive, nothing written: ${e.message}\n` };
    }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { code, stdout, stderr } = main(process.argv.slice(2));
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    process.exitCode = code;
}
