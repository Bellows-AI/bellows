import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

/**
 * A suite run inside a runner inherits the runner's own settings. `vitest.runner-env.ts` strips them
 * before any test file runs; these cases start a nested vitest under those settings and require the
 * fixtures that spawn scripts to behave as on a developer machine.
 */
const ROOT = join(import.meta.dirname, '..', '..');
const CASE_TIMEOUT_MS = 90_000;
const RUNNER_ENV = {
    FACTORY_CTL_GO: '/nonexistent/go',
    FACTORY_CTL_IN: '/nonexistent/in',
    FACTORY_CTL_OUT: '/nonexistent/out',
    BASE_BRANCH: 'some-missing-branch',
    DEFAULT_BRANCH: 'some-missing-default',
};

const exec = promisify(execFile);

/** Exit status and output of a nested run; a timeout kills it and reads as a failure. */
const runNested = async (file: string, name?: string): Promise<{ status: number | string; out: string }> =>
    exec('npx', ['vitest', 'run', '--project', 'spawn', file, ...(name ? ['-t', name] : [])], {
        cwd: ROOT,
        env: { ...process.env, ...RUNNER_ENV },
        timeout: CASE_TIMEOUT_MS,
    }).then(
        ({ stdout, stderr }) => ({ status: 0, out: stdout + stderr }),
        (e: { code?: number | string; stdout?: string; stderr?: string }) => ({
            status: e.code ?? 'killed',
            out: `${e.stdout ?? ''}${e.stderr ?? ''}`,
        })
    );

describe('the suite under the runner environment', () => {
    it('passes the worktree sync fixture', { timeout: CASE_TIMEOUT_MS + 10_000 }, async () => {
        const run = await runNested('driver/test/scripts-task-checkout-base.test.ts');
        expect(run.status, run.out).toBe(0);
    });

    it('passes the entrypoint case without waiting on a control channel', {
        timeout: CASE_TIMEOUT_MS + 10_000,
    }, async () => {
        const run = await runNested(
            'driver/test/executor-images.test.ts',
            'the opencode entrypoint asks the finish gate'
        );
        expect(run.status, run.out).toBe(0);
    });
});
