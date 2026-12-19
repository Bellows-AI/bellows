import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { git, hasGit } from './fixtures/git-worktree-support.js';

const SCRIPT = join(import.meta.dirname, '..', 'src', 'scripts', 'replay-diff.cjs');
const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Verdict {
    ok: boolean;
    reason?: string;
    state?: string;
    cause?: string | null;
    file?: string;
}

/** A repo with `a.txt` and `b.txt` committed; returns its path, that commit's sha and an output directory. */
function repo(): { tree: string; start: string; out: string } {
    const root = mkdtempSync(join(tmpdir(), 'replay-diff-'));
    dirs.push(root);
    const tree = join(root, 'tree');
    git(root, 'init', '-q', tree);
    writeFileSync(join(tree, 'a.txt'), 'one\n');
    writeFileSync(join(tree, 'b.txt'), 'one\n');
    git(tree, 'add', '-A');
    git(tree, 'commit', '-q', '-m', 'start');
    return { tree, start: git(tree, 'rev-parse', 'HEAD'), out: join(root, 'out') };
}

function run(env: Record<string, string>): Verdict {
    const stdout = execFileSync('node', [SCRIPT], { env: { ...process.env, ...env }, encoding: 'utf8' });
    return JSON.parse(stdout.trim().split('\n').at(-1)!) as Verdict;
}

describe.skipIf(!hasGit())('the replay-diff script', () => {
    it('diffs committed, uncommitted and new files against the start commit without touching the index', () => {
        const { tree, start, out } = repo();
        writeFileSync(join(tree, 'a.txt'), 'two\n');
        git(tree, 'add', '-A');
        git(tree, 'commit', '-q', '-m', 'edit a');
        writeFileSync(join(tree, 'b.txt'), 'two\n');
        writeFileSync(join(tree, 'c.txt'), 'new\n');

        const verdict = run({ CHECKOUT: tree, START: start, OUT_DIR: out });
        const text = readFileSync(verdict.file!, 'utf8');

        expect(verdict).toMatchObject({ ok: true, state: 'complete', cause: null });
        expect(text.split('\n')[0]).toBe(`# replay-diff v1 start=${start} files=3 patch=included`);
        expect(text).toContain('diff --git a/a.txt b/a.txt');
        expect(text).toContain('diff --git a/b.txt b/b.txt');
        expect(text).toContain('diff --git a/c.txt b/c.txt');
        expect(git(tree, 'status', '--porcelain')).toContain('?? c.txt');
    });

    it('keeps the header and stat only when the patch is above the cap', () => {
        const { tree, start, out } = repo();
        writeFileSync(join(tree, 'a.txt'), 'x'.repeat(2000));

        const verdict = run({ CHECKOUT: tree, START: start, OUT_DIR: out, CAP_BYTES: '600' });
        const text = readFileSync(verdict.file!, 'utf8');

        expect(verdict).toMatchObject({ ok: true, state: 'truncated', cause: 'replay_diff_cap' });
        expect(text.split('\n')[0]).toMatch(/patch=omitted$/);
        expect(text).toContain('a.txt');
        expect(text).not.toContain('diff --git');
        expect(statSync(verdict.file!).size).toBeLessThanOrEqual(600);
    });

    it('keeps a tracked file that an ignore rule covers: its edit is in the patch, an unchanged one is not deleted', () => {
        const { tree, out } = repo();
        mkdirSync(join(tree, 'dist'));
        writeFileSync(join(tree, '.gitignore'), 'dist/\n');
        writeFileSync(join(tree, 'dist', 'edited.js'), 'one\n');
        writeFileSync(join(tree, 'dist', 'same.js'), 'one\n');
        git(tree, 'add', '-A');
        git(tree, 'add', '-f', 'dist/edited.js', 'dist/same.js');
        git(tree, 'commit', '-q', '-m', 'track ignored output');
        const start = git(tree, 'rev-parse', 'HEAD');
        writeFileSync(join(tree, 'dist', 'edited.js'), 'two\n');

        const verdict = run({ CHECKOUT: tree, START: start, OUT_DIR: out });
        const text = readFileSync(verdict.file!, 'utf8');

        expect(text.split('\n')[0]).toBe(`# replay-diff v1 start=${start} files=1 patch=included`);
        expect(text).toContain('diff --git a/dist/edited.js b/dist/edited.js');
        expect(text).not.toContain('same.js');
        expect(text).not.toContain('deleted file mode');
    });

    it('keeps a new file the real index tracks although an ignore rule covers it', () => {
        const { tree, start, out } = repo();
        mkdirSync(join(tree, 'dist'));
        writeFileSync(join(tree, '.gitignore'), 'dist/\n');
        writeFileSync(join(tree, 'dist', 'staged.js'), 'one\n');
        git(tree, 'add', '-f', 'dist/staged.js');

        const verdict = run({ CHECKOUT: tree, START: start, OUT_DIR: out });
        const text = readFileSync(verdict.file!, 'utf8');

        expect(text).toContain('diff --git a/dist/staged.js b/dist/staged.js');
        expect(text).toContain('diff --git a/.gitignore b/.gitignore');
    });

    it('diffs a tracked file replaced by a directory, and a directory replaced by a file, without aborting', () => {
        const { tree, out } = repo();
        mkdirSync(join(tree, 'lib'));
        writeFileSync(join(tree, 'lib', 'old.js'), 'one\n');
        writeFileSync(join(tree, 'foo.js'), 'one\n');
        git(tree, 'add', '-A');
        git(tree, 'commit', '-q', '-m', 'files');
        const start = git(tree, 'rev-parse', 'HEAD');
        rmSync(join(tree, 'foo.js'));
        mkdirSync(join(tree, 'foo.js'));
        writeFileSync(join(tree, 'foo.js', 'index.js'), 'two\n');
        rmSync(join(tree, 'lib'), { recursive: true });
        writeFileSync(join(tree, 'lib'), 'now a file\n');

        const verdict = run({ CHECKOUT: tree, START: start, OUT_DIR: out });
        const text = readFileSync(verdict.file!, 'utf8');

        expect(verdict).toMatchObject({ ok: true, state: 'complete' });
        expect(text).toMatch(/diff --git a\/foo\.js b\/foo\.js\ndeleted file mode/);
        expect(text).toContain('diff --git a/foo.js/index.js b/foo.js/index.js');
        expect(text).toMatch(/diff --git a\/lib\/old\.js b\/lib\/old\.js\ndeleted file mode/);
        expect(text).toContain('diff --git a/lib b/lib');
    });

    it('writes a header-only stream when nothing changed', () => {
        const { tree, start, out } = repo();

        const verdict = run({ CHECKOUT: tree, START: start, OUT_DIR: out });

        expect(verdict.state).toBe('complete');
        expect(readFileSync(verdict.file!, 'utf8')).toBe(`# replay-diff v1 start=${start} files=0 patch=included\n\n`);
    });

    it('refuses a missing start commit and a START that is not a full sha', () => {
        const { tree, out } = repo();

        expect(run({ CHECKOUT: tree, START: 'f'.repeat(40), OUT_DIR: out })).toEqual({
            ok: false,
            reason: 'the start revision is not in the tree',
        });
        expect(run({ CHECKOUT: tree, START: '--output=x', OUT_DIR: out })).toEqual({
            ok: false,
            reason: 'START is not a full commit sha',
        });
    });
});
