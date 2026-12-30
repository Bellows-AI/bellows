import { execFileSync, spawnSync } from 'node:child_process';
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pathOf } from './fixtures/scripts-support.js';

/**
 * The source scan (`source-scan.cjs`), against a real tree: a digest over each entry's path, type, size, mtime and ctime,
 * so a change shows although it was undone, and nothing is read but metadata.
 */
describe('the source scan', () => {
    let root: string;
    beforeEach(() => {
        root = realpathSync(mkdtempSync(join(tmpdir(), 'factory-source-scan-')));
    });
    afterEach(() => {
        spawnSync('chmod', ['-R', 'u+rwx', root]);
        rmSync(root, { recursive: true, force: true });
    });

    const scan = (env: Record<string, string> = {}) => {
        const run = spawnSync('node', [pathOf('source-scan.cjs')], {
            env: { ...process.env, SOURCE_ROOT: root, ...env },
            encoding: 'utf8',
        });
        const answer = JSON.parse(run.stdout.trim().split('\n').pop()!) as {
            ok: boolean;
            digest?: string;
            reason?: string;
        };
        return { ...answer, status: run.status };
    };
    const digest = (env: Record<string, string> = {}): string => {
        const answer = scan(env);
        expect(answer).toMatchObject({ ok: true, status: 0 });
        return answer.digest!;
    };
    const OLD = new Date('2020-01-01T00:00:00Z');

    it('is the same for the same tree, and reading is no change', () => {
        writeFileSync(join(root, 'a.txt'), 'one');
        mkdirSync(join(root, 'dir'));
        writeFileSync(join(root, 'dir', 'b.txt'), 'two');
        const first = digest();
        readFileSync(join(root, 'a.txt'));
        execFileSync('ls', ['-lR', root]);
        expect(digest()).toBe(first);
    });

    it('an edit undone with its old mtime is yes: ctime cannot be set back', () => {
        const file = join(root, 'a.txt');
        writeFileSync(file, 'one');
        utimesSync(file, OLD, OLD);
        const before = digest();
        writeFileSync(file, 'two');
        // The same size, and the old mtime back: only the ctime says the file was written.
        utimesSync(file, OLD, OLD);
        expect(digest()).not.toBe(before);
        // The content is the same again, still not the same digest.
        writeFileSync(file, 'one');
        utimesSync(file, OLD, OLD);
        expect(digest()).not.toBe(before);
    });

    it('a file made and deleted again is yes: its directory’s ctime changed', () => {
        mkdirSync(join(root, 'dir'));
        writeFileSync(join(root, 'dir', 'keep'), 'x');
        const before = digest();
        writeFileSync(join(root, 'dir', 'scratch'), 'y');
        rmSync(join(root, 'dir', 'scratch'));
        expect(digest()).not.toBe(before);
    });

    it('skips .git wherever it is and the .factory at the root of the scan, and no other', () => {
        mkdirSync(join(root, '.git'));
        mkdirSync(join(root, '.factory'));
        mkdirSync(join(root, 'sub', '.factory'), { recursive: true });
        const before = digest();
        writeFileSync(join(root, '.git', 'index'), 'x');
        writeFileSync(join(root, '.factory', 'session.jsonl'), 'x');
        expect(digest()).toBe(before);
        // Only the root's own entries are left out of the files; a `.factory` below it is part of the tree.
        writeFileSync(join(root, 'sub', '.factory', 'note'), 'x');
        expect(digest()).not.toBe(before);
    });

    it('scans the checkout when it is there and the whole volume otherwise', () => {
        mkdirSync(join(root, 'repo'));
        writeFileSync(join(root, 'repo', 'a'), '1');
        const checkout = join(root, 'repo');
        const before = digest({ SOURCE_CHECKOUT: checkout });
        writeFileSync(join(root, 'elsewhere'), 'x');
        expect(digest({ SOURCE_CHECKOUT: checkout })).toBe(before);
        // No checkout there (a coordinator's volume): the whole volume.
        const whole = digest({ SOURCE_CHECKOUT: join(root, 'missing') });
        writeFileSync(join(root, 'elsewhere'), 'y');
        expect(digest({ SOURCE_CHECKOUT: join(root, 'missing') })).not.toBe(whole);
    });

    it('does not follow a link', () => {
        const outside = realpathSync(mkdtempSync(join(tmpdir(), 'factory-source-outside-')));
        try {
            execFileSync('ln', ['-s', outside, join(root, 'link')]);
            const before = digest();
            writeFileSync(join(outside, 'file'), 'x');
            expect(digest()).toBe(before);
        } finally {
            rmSync(outside, { recursive: true, force: true });
        }
    });

    it.skipIf(process.getuid?.() === 0)('an unreadable directory is unknown, not a digest', () => {
        mkdirSync(join(root, 'locked'));
        writeFileSync(join(root, 'locked', 'a'), 'x');
        chmodSync(join(root, 'locked'), 0o000);
        const answer = scan();
        expect(answer).toMatchObject({ ok: false, status: 1 });
        expect(answer.reason).toContain('EACCES');
        expect(answer.digest).toBeUndefined();
    });

    it('a scan past its deadline is unknown', () => {
        mkdirSync(join(root, 'dir'));
        expect(scan({ SCAN_DEADLINE_MS: '-1' })).toMatchObject({
            ok: false,
            status: 1,
            reason: expect.stringContaining('deadline'),
        });
    });

    it('a flat directory whose clock runs out in the middle of it is unknown, not a digest', () => {
        for (let i = 0; i < 6_000; i++) writeFileSync(join(root, `f${i}`), '');
        expect(scan({ SCAN_DEADLINE_MS: '5' })).toMatchObject({
            ok: false,
            status: 1,
            reason: expect.stringContaining('deadline'),
        });
    });

    it('a source that is not there is unknown', () => {
        expect(scan({ SOURCE_ROOT: join(root, 'gone') })).toMatchObject({ ok: false, status: 1 });
    });
});
