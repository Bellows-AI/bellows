import { describe, expect, it } from 'vitest';
import { readRepoFile, walkShellScripts } from './fixtures/repo-files.js';

/*
 * A lane or image check that bind-mounts the host checkout into a container mounts it read-only: an agent
 * run against a writable checkout leaves its files in the developer's tree (a scripted model's
 * `touch step-N` did). An agent run gets a scratch workspace instead. test-jobs.sh `cd`s into $REPO, so
 * $PWD and $(pwd) there are the checkout too.
 */

const CHECKOUT_MOUNT = /(?<!\S)(?:-v|--volume)[ =]+"?((?:\$\{?(?:REPO|ROOT)\}?|\$PWD|\$\(pwd\))[^"\s]*)"?/g;

const READ_ONLY = /:(?:[^:]*,)?ro(?:,[^:]*)?$/;

const checkoutMounts = (): { at: string; arg: string }[] =>
    [...walkShellScripts('docker'), ...walkShellScripts('scripts')].flatMap((file) => {
        const text = readRepoFile(file).replace(/^[ \t]*#.*$/gm, (comment) => ' '.repeat(comment.length));
        return [...text.matchAll(CHECKOUT_MOUNT)].map((match) => ({
            at: `${file}:${text.slice(0, match.index).split('\n').length}`,
            arg: match[1] as string,
        }));
    });

describe('host checkout mounts in lanes and image checks', () => {
    it('finds the checkout mounts it polices', () => {
        expect(checkoutMounts().map((mount) => mount.at.split(':')[0])).toContain('docker/claude-executor/test.sh');
    });

    it('mounts the host checkout read-only in every lane and image check', () => {
        const offenders = checkoutMounts()
            .filter((mount) => !READ_ONLY.test(mount.arg))
            .map((mount) => `${mount.at}: ${mount.arg}`);
        expect(offenders).toEqual([]);
    });
});
