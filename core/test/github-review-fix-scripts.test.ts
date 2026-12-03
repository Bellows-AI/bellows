import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * The github-review-fix scripts, characterized against recorded `gh` answers: a node fake `gh` on
 * PATH replays fixture payloads and logs its argv as JSONL, everything else is real (bash, jq, git,
 * a scratch repository and a bare origin for `ship` to push to). No network, no host gh login, and
 * every scratch directory goes away in afterEach.
 */

const SKILL = fileURLToPath(new URL('../../plugins/dev-toolkit/skills/github-review-fix/', import.meta.url));
const GATE = join(SKILL, 'pr-review-gate.sh');
const REPO = 'o/r';
const PR = '7';
const RUN_DIR_NAME = 'o-r-7';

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
});
