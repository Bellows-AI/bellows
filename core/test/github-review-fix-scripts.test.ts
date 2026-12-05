import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * The github-review-fix scripts, characterized against recorded `gh` answers: a node fake `gh` on
 * PATH replays fixture payloads and logs its argv as JSONL, everything else is real (bash, jq, git,
 * a scratch repository and a bare origin for `ship` to push to). No network, no host gh login, and
 * every scratch directory goes away in afterEach.
 */

const SKILL = fileURLToPath(new URL('../../plugins/dev-toolkit/skills/github-review-fix/', import.meta.url));
const FIX = join(SKILL, 'pr-review-fix.sh');
const GATE = join(SKILL, 'pr-review-gate.sh');
const RESOLVE = join(SKILL, 'pr-review-resolve.sh');
const REPO = 'o/r';
const PR = '7';
const RUN_DIR_NAME = 'o-r-7';
const ME = 'dev';
const REVIEWER = 'reviewer';

/** A recorded `gh` payload: readFileSync on a URL built from this prefix. */
const fixture = (name: string): unknown =>
    JSON.parse(readFileSync(new URL(`./fixtures/github-review-fix/${name}`, import.meta.url), 'utf8'));

/** The latest PR-level comment, the one `list` fetches for context. */
const LATEST_COMMENT = {
    comments: [{ author: { login: REVIEWER }, body: 'Overall: the retry logic needs a second look' }],
};

/** Routes every list/status run needs: who we are, the latest PR comment, and the comment pages. */
const ghRoutes = (comments: unknown, extra: Route[] = []): Route[] => [
    ...extra,
    { match: 'api user', body: { login: ME } },
    { match: '--json author', body: { author: { login: ME } } },
    { match: '--json comments', body: LATEST_COMMENT },
    { match: 'pulls/7/comments', body: comments },
];

/** The payload `list` writes, seeded straight into a run dir for plan/reply-batch/status. */
const seedPayload = (
    unanswered: Array<{ id: number; path: string; line: number; body: string; author?: string; diff_hunk?: string }>
) => ({
    pr: 7,
    repo: REPO,
    run_dir: 'seeded',
    latest_pr_comment: {},
    unanswered,
});

/** One canned `gh` answer: the first route whose `match` sits in the joined argv wins. */
interface Route {
    match: string;
    body?: unknown;
    exit?: number;
    stderr?: string;
}

// A stand-in for `gh` the scripts cannot tell from the real one: it records each argv as a JSONL
// line, answers from GRF_GH_ROUTES, applies a `--jq`/`-q` filter the way gh does (top-level strings
// raw), and fails loudly when no route matches — an unrecorded call is a bug in the test, not an
// empty answer.
const FAKE_GH = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
appendFileSync(process.env.GRF_GH_LOG, JSON.stringify(args) + '\\n');
const raw = args.join(' ');
const routes = JSON.parse(readFileSync(process.env.GRF_GH_ROUTES, 'utf8'));
const route = routes.find(function (candidate) { return raw.includes(candidate.match); });
if (!route || route.exit) {
    process.stderr.write((route && route.stderr) || 'fake gh: no route for: ' + raw + '\\n');
    process.exit(1);
}
let out = typeof route.body === 'string' ? route.body : JSON.stringify(route.body);
const flag = args.includes('--jq') ? '--jq' : args.includes('-q') ? '-q' : '';
if (flag) {
    const run = spawnSync('jq', ['-r', args[args.indexOf(flag) + 1]], { input: out, encoding: 'utf8' });
    if (run.status !== 0) {
        process.stderr.write(run.stderr);
        process.exit(run.status === null ? 1 : run.status);
    }
    out = run.stdout;
}
process.stdout.write(out);
`;

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), 'grf-scripts-'));
    dirs.push(dir);
    return dir;
};

/** A workspace: the fake gh on PATH, its routes, and GRF_RUN_ROOT pointing inside it. */
const workspace = (routes: Route[]) => {
    const dir = scratch();
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
    writeFileSync(join(dir, 'routes.json'), JSON.stringify(routes));
    return {
        dir,
        env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            GRF_RUN_ROOT: join(dir, 'runs'),
            GRF_GH_ROUTES: join(dir, 'routes.json'),
            GRF_GH_LOG: join(dir, 'gh.jsonl'),
        },
        runDir: join(dir, 'runs', RUN_DIR_NAME),
        /** Every `gh` call the scripts made, argv arrays in order. */
        calls: (): string[][] =>
            existsSync(join(dir, 'gh.jsonl'))
                ? readFileSync(join(dir, 'gh.jsonl'), 'utf8')
                      .trim()
                      .split('\n')
                      .map((line) => JSON.parse(line) as string[])
                : [],
    };
};

const run = (script: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) =>
    spawnSync(script, args, { cwd, env, encoding: 'utf8' });

/** A scratch repository with a bare origin: a base commit, one tracked edit and one untracked file already dirty. */
const gitRepo = (dir: string) => {
    const repo = join(dir, 'repo');
    const origin = join(dir, 'origin.git');
    spawnSync('git', ['init', '-q', '-b', 'main', repo]);
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    const git = (args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    git(['config', 'user.email', 'dev@example.com']);
    git(['config', 'user.name', 'Dev']);
    writeFileSync(join(repo, 'kept.txt'), 'kept\n');
    writeFileSync(join(repo, 'pre-dirty.txt'), 'original\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'base']);
    // The dirt the baseline must record, so ship stages nothing of it: one tracked edit, one untracked file.
    writeFileSync(join(repo, 'pre-dirty.txt'), 'edited before the agents ran\n');
    writeFileSync(join(repo, 'scratch.txt'), 'unrelated scratch\n');
    git(['remote', 'add', 'origin', origin]);
    return { repo, origin, git };
};

describe('pr-review-fix.sh list', () => {
    it("drops a thread whose last comment is ours and keeps one whose last word is the reviewer's", () => {
        const ws = workspace(ghRoutes(fixture('pages-mixed.json')));
        const out = run(FIX, ['list', PR, REPO], ws.env);
        expect(out.status, out.stderr).toBe(0);
        const payload = JSON.parse(out.stdout);
        expect(payload.pr).toBe(7);
        expect(payload.repo).toBe(REPO);
        expect(payload.latest_pr_comment).toEqual({
            author: REVIEWER,
            body: 'Overall: the retry logic needs a second look',
        });
        // Thread 201 ends in our reply, so it is answered; 210's last word is the reviewer's.
        expect(payload.unanswered).toEqual([
            {
                id: 210,
                path: 'src/open.ts',
                line: 8,
                body: 'this branch is unreachable when the list is empty',
                diff_hunk: '@@ -8,2 +8,5 @@\n if (!list) {\n-return;\n+return null;',
                author: REVIEWER,
                html_url: 'https://github.com/o/r/pull/7#discussion_r210',
                replies: [],
            },
        ]);
    });

    it('list keeps a root comment with no reply and reads every page', () => {
        const ws = workspace(ghRoutes(fixture('pages-two.json')));
        const out = run(FIX, ['list', PR, REPO], ws.env);
        expect(out.status, out.stderr).toBe(0);
        const payload = JSON.parse(out.stdout);
        expect(payload.unanswered.map((comment: { id: number }) => comment.id)).toEqual([301, 302]);
        expect(payload.unanswered.every((comment: { line: number }) => typeof comment.line === 'number')).toBe(true);
        // The fetch is one paginated call, slurped: both fixture pages reached the payload.
        const fetch = ws.calls().find((argv) => argv.includes('--paginate'));
        expect(fetch).toContain('repos/o/r/pulls/7/comments');
        expect(fetch).toContain('--slurp');
    });

    it('list falls back to the PR author when gh api user fails', () => {
        const ws = workspace(ghRoutes(fixture('pages-mixed.json'), [{ match: 'api user', exit: 1 }]));
        const out = run(FIX, ['list', PR, REPO], ws.env);
        expect(out.status, out.stderr).toBe(0);
        // The author login drives the same answered rule: 201 (ours) dropped, 210 kept.
        expect(JSON.parse(out.stdout).unanswered.map((comment: { id: number }) => comment.id)).toEqual([210]);
        expect(ws.calls().some((argv) => argv.join(' ').includes('--json author'))).toBe(true);
    });

    it('list exits non-zero and writes no unanswered list when the comments fetch fails', () => {
        const ws = workspace([
            { match: 'api user', body: { login: ME } },
            { match: 'pulls/7/comments', exit: 1 },
        ]);
        const out = run(FIX, ['list', PR, REPO], ws.env);
        expect(out.status).not.toBe(0);
        // An unconfirmed read never becomes an empty unanswered list.
        const list = join(ws.runDir, 'unanswered.json');
        expect(existsSync(list) ? readFileSync(list, 'utf8') : '').toBe('');
    });

    it('list exits non-zero on an unconfirmed comments answer — empty output or a null page', () => {
        for (const body of ['', [null]]) {
            const ws = workspace(ghRoutes(body));
            const out = run(FIX, ['list', PR, REPO], ws.env);
            // gh answered successfully but the read proved nothing: inconclusive, never "no work".
            expect(out.status, `body=${JSON.stringify(body)}: ${out.stderr}`).not.toBe(0);
            const list = join(ws.runDir, 'unanswered.json');
            expect(existsSync(list) ? readFileSync(list, 'utf8') : '').toBe('');
        }
    });

    it('list exits non-zero when the latest-comment read comes back empty', () => {
        // The empty route shadows the real latest-comment answer: gh exits 0 and prints nothing.
        const ws = workspace(ghRoutes(fixture('pages-mixed.json'), [{ match: '--json comments', body: '' }]));
        const out = run(FIX, ['list', PR, REPO], ws.env);
        // An unconfirmed read is inconclusive — never "no PR-level context".
        expect(out.status, out.stderr).not.toBe(0);
        const list = join(ws.runDir, 'unanswered.json');
        expect(existsSync(list) ? readFileSync(list, 'utf8') : '').toBe('');
    });

    it('list treats a confirmed empty page as zero comments', () => {
        const ws = workspace(ghRoutes([[]]));
        const out = run(FIX, ['list', PR, REPO], ws.env);
        expect(out.status, out.stderr).toBe(0);
        expect(JSON.parse(out.stdout).unanswered).toEqual([]);
    });

    it('list carries the thread replies and the brief renders them after the root comment', () => {
        // The reviewer came back after our "fixed in abc1234" reply: the live objection is in the
        // thread's last reply, so it must reach the agent — in the payload and in the brief.
        const ws = workspace(ghRoutes(fixture('pages-reviewer-replied.json')));
        const out = run(FIX, ['list', PR, REPO], ws.env);
        expect(out.status, out.stderr).toBe(0);
        expect(JSON.parse(out.stdout).unanswered).toEqual([
            {
                id: 201,
                path: 'src/done.ts',
                line: 3,
                body: 'please handle the error path here',
                diff_hunk: '@@ -1,3 +1,4 @@\n const x = read();',
                author: REVIEWER,
                html_url: 'https://github.com/o/r/pull/7#discussion_r201',
                replies: [
                    { author: ME, body: 'fixed in abc1234 — the error path now returns' },
                    { author: REVIEWER, body: 'no, still wrong at line 40' },
                ],
            },
        ]);

        // The brief for the file shows the follow-up objection, not just the root comment.
        const { repo } = gitRepo(ws.dir);
        const planned = run(FIX, ['plan', PR, REPO], ws.env, repo);
        expect(planned.status, planned.stderr).toBe(0);
        const brief = readFileSync(join(ws.runDir, 'briefs', '01-src-done-ts.md'), 'utf8');
        expect(brief).toContain('### comment 201 — src/done.ts:3 (by reviewer)');
        expect(brief).toContain('no, still wrong at line 40');
        expect(brief).toContain('Reply by dev');
    });
});

describe('pr-review-fix.sh plan', () => {
    const seed = seedPayload([
        {
            id: 501,
            path: 'src/a.ts',
            line: 10,
            body: 'comment one on a',
            author: REVIEWER,
            diff_hunk: '@@ -10,1 +10,2 @@',
        },
        {
            id: 502,
            path: 'src/a.ts',
            line: 20,
            body: 'comment two on a',
            author: REVIEWER,
            diff_hunk: '@@ -20,1 +20,3 @@',
        },
        { id: 503, path: 'src/b.ts', line: 5, body: 'comment on b', author: REVIEWER, diff_hunk: '@@ -5,1 +5,2 @@' },
    ]);

    it('plan writes one brief per file holding every comment on that file, and the manifest lists their ids', () => {
        const ws = workspace([]);
        mkdirSync(ws.runDir, { recursive: true });
        writeFileSync(join(ws.runDir, 'unanswered.json'), JSON.stringify(seed));
        const { repo } = gitRepo(ws.dir);
        const out = run(FIX, ['plan', PR, REPO], ws.env, repo);
        expect(out.status, out.stderr).toBe(0);
        expect(JSON.parse(out.stdout)).toEqual([
            { file: 'src/a.ts', brief: join(ws.runDir, 'briefs', '01-src-a-ts.md'), comment_ids: [501, 502] },
            { file: 'src/b.ts', brief: join(ws.runDir, 'briefs', '02-src-b-ts.md'), comment_ids: [503] },
        ]);
        const a = readFileSync(join(ws.runDir, 'briefs', '01-src-a-ts.md'), 'utf8');
        expect(a).toContain('### comment 501 — src/a.ts:10 (by reviewer)');
        expect(a).toContain('comment one on a');
        expect(a).toContain('comment two on a');
        expect(a).toContain('@@ -10,1 +10,2 @@');
        expect(a).not.toContain('comment on b');
        expect(readFileSync(join(ws.runDir, 'briefs', '02-src-b-ts.md'), 'utf8')).toContain('comment on b');
        // The brief is self-contained: the static rules and the exact return format travel inside it.
        expect(a).toContain(readFileSync(join(SKILL, 'brief-rules.md'), 'utf8'));
        expect(a).toContain('501: <what changed and why, one line>');
    });

    it('plan refuses an empty unanswered list', () => {
        const ws = workspace([]);
        mkdirSync(ws.runDir, { recursive: true });
        writeFileSync(join(ws.runDir, 'unanswered.json'), JSON.stringify({ ...seed, unanswered: [] }));
        const { repo } = gitRepo(ws.dir);
        const out = run(FIX, ['plan', PR, REPO], ws.env, repo);
        expect(out.status).not.toBe(0);
        expect(out.stderr).toContain('nothing to plan');
    });
});

describe('pr-review-fix.sh reply-batch', () => {
    it('reply-batch skips UNGROUNDED and stale ids, appends the pushed sha, and fails when it posted nothing', () => {
        const ws = workspace([
            { match: '/replies', body: { html_url: 'https://github.com/o/r/pull/7#discussion_r501' } },
        ]);
        mkdirSync(ws.runDir, { recursive: true });
        writeFileSync(
            join(ws.runDir, 'unanswered.json'),
            JSON.stringify(
                seedPayload([
                    { id: 501, path: 'a', line: 1, body: 'x' },
                    { id: 502, path: 'a', line: 2, body: 'y' },
                ])
            )
        );
        writeFileSync(join(ws.runDir, 'sha'), 'abc1234');
        const resolutions = join(ws.dir, 'resolutions.txt');
        writeFileSync(
            resolutions,
            [
                '# pasted verbatim from the agents',
                '501: reworked the loop to early-return',
                '',
                '502: UNGROUNDED — the hunk no longer exists',
                '999: stale comment fix',
                '',
            ].join('\n')
        );

        const out = run(FIX, ['reply-batch', resolutions, PR, REPO], ws.env);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('replied 501');
        expect(out.stdout).toContain('skip 502 — UNGROUNDED');
        expect(out.stderr).toContain('SKIP 999');
        expect(readFileSync(join(ws.runDir, 'replied.tsv'), 'utf8')).toContain(
            '501\treworked the loop to early-return (abc1234)'
        );
        const post = ws.calls().find((argv) => argv.join(' ').includes('/replies'));
        expect(post?.join(' ')).toContain('body=reworked the loop to early-return (abc1234)');

        // Nothing posted is not success: a run whose every line is UNGROUNDED or stale fails.
        const empty = workspace([
            { match: '/replies', body: { html_url: 'https://github.com/o/r/pull/7#discussion_r' } },
        ]);
        mkdirSync(empty.runDir, { recursive: true });
        writeFileSync(
            join(empty.runDir, 'unanswered.json'),
            JSON.stringify(seedPayload([{ id: 501, path: 'a', line: 1, body: 'x' }]))
        );
        const skipped = join(empty.dir, 'resolutions.txt');
        writeFileSync(skipped, ['501: UNGROUNDED — no test to ground it', '999: stale fix', ''].join('\n'));
        const nothing = run(FIX, ['reply-batch', skipped, PR, REPO], empty.env);
        expect(nothing.status).not.toBe(0);
        expect(nothing.stderr).toContain('posted nothing');
    });
});

describe('pr-review-fix.sh status', () => {
    it('status fails while a replied thread is still unanswered, and when nothing was replied but threads are open', () => {
        // The reviewer came back after our reply: the thread we replied to is still open.
        const stuck = workspace(ghRoutes(fixture('pages-reviewer-replied.json')));
        mkdirSync(stuck.runDir, { recursive: true });
        writeFileSync(join(stuck.runDir, 'replied.tsv'), '201\tfixed in abc1234\n');
        const out = run(FIX, ['status', PR, REPO], stuck.env);
        expect(out.status).toBe(1);
        expect(out.stderr).toContain('replied but still unanswered — 201');

        // A run that never replied, with threads still open, is not a pass either.
        const idle = workspace(ghRoutes(fixture('pages-mixed.json')));
        const out2 = run(FIX, ['status', PR, REPO], idle.env);
        expect(out2.status).toBe(1);
        expect(out2.stderr).toContain('posted no replies, yet threads are still unanswered');
    });

    it("status passes once every replied thread's last comment is ours", () => {
        const ws = workspace(ghRoutes(fixture('pages-all-ours.json')));
        mkdirSync(ws.runDir, { recursive: true });
        writeFileSync(join(ws.runDir, 'replied.tsv'), '201\tfixed in abc1234\n402\tmoved in def5678\n');
        const out = run(FIX, ['status', PR, REPO], ws.env);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('all 2 replied thread(s) confirmed answered');
    });

    it('status fails when the re-fetch fails', () => {
        const ws = workspace([
            { match: 'api user', body: { login: ME } },
            { match: 'pulls/7/comments', exit: 1 },
        ]);
        mkdirSync(ws.runDir, { recursive: true });
        writeFileSync(join(ws.runDir, 'replied.tsv'), '201\tfixed in abc1234\n');
        const out = run(FIX, ['status', PR, REPO], ws.env);
        // A failed read is never "confirmed".
        expect(out.status).not.toBe(0);
        expect(out.stdout).not.toContain('confirmed');
    });

    it('status exits non-zero when the re-fetch answer is empty or a null page — never "confirmed"', () => {
        for (const body of ['', [null]]) {
            const ws = workspace(ghRoutes(body));
            mkdirSync(ws.runDir, { recursive: true });
            writeFileSync(join(ws.runDir, 'replied.tsv'), '201\tfixed in abc1234\n');
            const out = run(FIX, ['status', PR, REPO], ws.env);
            // An unconfirmed read is inconclusive: no thread is "confirmed answered" over it.
            expect(out.status, `body=${JSON.stringify(body)}: ${out.stderr}`).not.toBe(0);
            expect(out.stdout).not.toContain('confirmed');
        }
    });
});

describe('pr-review-resolve.sh', () => {
    it('resolve applies the same last-word-is-ours rule as list', () => {
        const ws = workspace([
            { match: 'api user', body: { login: ME } },
            { match: 'graphql', body: fixture('threads-mixed.json') },
        ]);
        const out = run(RESOLVE, [PR, REPO], ws.env);
        expect(out.status, out.stderr).toBe(0);
        // The thread whose last word is ours is resolvable; the reviewer's open thread is left alone.
        expect(out.stdout).toContain('2 threads, 2 unresolved, 1 answered and resolvable');
        expect(out.stdout).toContain('src/done.ts  root=reviewer  last=dev  replies=1');
        expect(out.stdout).not.toContain('src/open.ts');
        expect(out.stdout).toContain('dry run');
        // A dry run resolves nothing.
        expect(ws.calls().filter((argv) => argv.join(' ').includes('resolveReviewThread'))).toEqual([]);
    });

    it('resolve exits non-zero on an unconfirmed threads answer, and nothing-to-do on a confirmed empty one', () => {
        const routes = (body: unknown): Route[] => [
            { match: 'api user', body: { login: ME } },
            { match: 'graphql', body },
        ];
        // Empty output, a null page, a page without nodes: inconclusive, never "nothing to do".
        for (const body of [
            '',
            [null],
            {
                data: {
                    repository: {
                        pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null } } },
                    },
                },
            },
        ]) {
            const ws = workspace(routes(body));
            const out = run(RESOLVE, [PR, REPO], ws.env);
            expect(out.status, `body=${JSON.stringify(body)}: ${out.stderr}`).not.toBe(0);
            expect(out.stdout).not.toContain('nothing to do');
        }
        // A page whose nodes array is present and empty is a confirmed zero.
        const ws = workspace(
            routes({
                data: {
                    repository: {
                        pullRequest: {
                            reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                        },
                    },
                },
            })
        );
        const out = run(RESOLVE, [PR, REPO], ws.env);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('nothing to do');
    });
});

describe('pr-review-gate.sh', () => {
    it('baseline then check then ship stages and commits only the file edited after the baseline', () => {
        const ws = workspace([
            { match: 'nameWithOwner', body: { nameWithOwner: REPO } },
            { match: '--json number', body: { number: 7 } },
        ]);
        const { repo, origin, git } = gitRepo(ws.dir);

        // Baseline: what was already dirty before the agents ran.
        const base = run(GATE, ['baseline', PR, REPO], ws.env, repo);
        expect(base.stdout, base.stderr).toContain('baseline of 2 already-dirty path(s)');
        const baseline = readFileSync(join(ws.runDir, 'baseline.tsv'), 'utf8');
        expect(baseline).toContain('pre-dirty.txt');
        expect(baseline).toContain('scratch.txt');

        // The agent edits one file after the baseline; the gate runs the repo's own command.
        writeFileSync(join(repo, 'fix.txt'), 'the fix\n');
        expect(run(GATE, ['check', 'true'], ws.env, repo).status).toBe(0);

        // Ship: one commit of only the post-baseline edit, pushed to the origin.
        const ship = run(GATE, ['ship', '-m', 'fix review comments'], ws.env, repo);
        expect(ship.stderr).not.toMatch(/error|refused|fatal/);
        expect(ship.stdout).toContain('fix.txt');
        expect(ship.status).toBe(0);
        expect(git(['show', '--name-only', '--format=', 'HEAD']).stdout.trim()).toBe('fix.txt');
        expect(git(['status', '--porcelain']).stdout).toContain('pre-dirty.txt');
        expect(git(['status', '--porcelain']).stdout).toContain('scratch.txt');
        expect(readFileSync(join(ws.runDir, 'sha'), 'utf8')).toBe(git(['rev-parse', '--short', 'HEAD']).stdout.trim());
        expect(
            spawnSync('git', ['log', '--format=%s', '-1', 'main'], { cwd: origin, encoding: 'utf8' }).stdout.trim()
        ).toBe('fix review comments');

        // Without a baseline, ship refuses even with a green gate.
        rmSync(ws.runDir, { recursive: true, force: true });
        expect(run(GATE, ['check', 'true'], ws.env, repo).status).toBe(0);
        const noBase = run(GATE, ['ship', '-m', 'again'], ws.env, repo);
        expect(noBase.status).not.toBe(0);
        expect(noBase.stderr).toContain('no baseline for this run');
    });

    it('ship commits only the paths edited after the baseline — a file staged before it stays staged', () => {
        const ws = workspace([
            { match: 'nameWithOwner', body: { nameWithOwner: REPO } },
            { match: '--json number', body: { number: 7 } },
        ]);
        const { repo, origin, git } = gitRepo(ws.dir);

        // Another ticket's work sits in the index before the baseline.
        writeFileSync(join(repo, 'staged.txt'), 'someone else staged this\n');
        git(['add', 'staged.txt']);
        const base = run(GATE, ['baseline', PR, REPO], ws.env, repo);
        expect(base.stdout, base.stderr).toContain('baseline of 3 already-dirty path(s)');

        // The agent edits one file after the baseline; the gate runs the repo's own command.
        writeFileSync(join(repo, 'fix.txt'), 'the fix\n');
        expect(run(GATE, ['check', 'true'], ws.env, repo).status).toBe(0);

        const ship = run(GATE, ['ship', '-m', 'fix review comments'], ws.env, repo);
        expect(ship.status, ship.stderr).toBe(0);
        // The commit carries only the agents' edit.
        expect(git(['show', '--name-only', '--format=', 'HEAD']).stdout.trim()).toBe('fix.txt');
        // The pre-baseline staging survives, uncommitted and unshipped.
        expect(git(['status', '--porcelain']).stdout).toContain('A  staged.txt');
        expect(
            spawnSync('git', ['log', '--format=%s', '-1', 'main'], { cwd: origin, encoding: 'utf8' }).stdout.trim()
        ).toBe('fix review comments');
    });

    it('ship handles a path with a space', () => {
        const ws = workspace([
            { match: 'nameWithOwner', body: { nameWithOwner: REPO } },
            { match: '--json number', body: { number: 7 } },
        ]);
        const { repo, origin, git } = gitRepo(ws.dir);

        const base = run(GATE, ['baseline', PR, REPO], ws.env, repo);
        expect(base.status, base.stderr).toBe(0);

        // The agent's edit lands in a file whose name carries a space.
        const spaced = join(repo, 'docs/my guide.md');
        mkdirSync(dirname(spaced), { recursive: true });
        writeFileSync(spaced, 'the fix\n');
        expect(run(GATE, ['check', 'true'], ws.env, repo).status).toBe(0);

        const ship = run(GATE, ['ship', '-m', 'fix review comments'], ws.env, repo);
        expect(ship.status, ship.stderr).toBe(0);
        expect(ship.stdout).toContain('docs/my guide.md');
        expect(git(['show', '--name-only', '--format=', 'HEAD']).stdout.trim()).toBe('docs/my guide.md');
        expect(
            spawnSync('git', ['log', '--format=%s', '-1', 'main'], { cwd: origin, encoding: 'utf8' }).stdout.trim()
        ).toBe('fix review comments');
    });

    it('ship handles a path git would quote — non-ASCII arrives as raw bytes, not C-quoted', () => {
        const ws = workspace([
            { match: 'nameWithOwner', body: { nameWithOwner: REPO } },
            { match: '--json number', body: { number: 7 } },
        ]);
        const { repo, origin, git } = gitRepo(ws.dir);

        const base = run(GATE, ['baseline', PR, REPO], ws.env, repo);
        expect(base.status, base.stderr).toBe(0);

        // core.quotepath (on by default) would C-quote this path in git's text output, so the
        // manifest must be read NUL-delimited: the quoted spelling matches no file, and staging
        // it would die at `git add`.
        const fixed = join(repo, 'docs/über.md');
        mkdirSync(dirname(fixed), { recursive: true });
        writeFileSync(fixed, 'the fix\n');
        expect(run(GATE, ['check', 'true'], ws.env, repo).status).toBe(0);

        const ship = run(GATE, ['ship', '-m', 'fix review comments'], ws.env, repo);
        expect(ship.status, ship.stderr).toBe(0);
        expect(ship.stdout).toContain('docs/über.md');
        expect(
            git(['-c', 'core.quotepath=off', 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).stdout.trim()
        ).toBe('docs/über.md');
        expect(
            spawnSync('git', ['log', '--format=%s', '-1', 'main'], { cwd: origin, encoding: 'utf8' }).stdout.trim()
        ).toBe('fix review comments');
    });
});
