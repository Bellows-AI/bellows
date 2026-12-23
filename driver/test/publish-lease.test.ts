import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { pushRecorded } from '../src/publish/publish-pr.js';
import type { RunPublishStep } from '../src/publish/publish.js';

const exec = promisify(execFile);
const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'a',
    GIT_AUTHOR_EMAIL: 'a@x',
    GIT_COMMITTER_NAME: 'a',
    GIT_COMMITTER_EMAIL: 'a@x',
};

/** A bare remote with a task branch holding `base`, and an agent checkout of it. */
async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'lease-'));
    const git = async (cwd: string, ...args: string[]) =>
        (await exec('git', args, { cwd: join(dir, cwd), env })).stdout.trim();
    const commit = async (cwd: string, file: string, message: string) => {
        writeFileSync(join(dir, cwd, file), message);
        await git(cwd, 'add', '.');
        await git(cwd, 'commit', '-qm', message);
    };
    const publish = async (cwd: string) => {
        const run = (async (step: { entrypoint: string; args: string[] }) => {
            if (step.entrypoint !== 'git') return { stdout: '{}' };
            return exec('git', step.args, { cwd: join(dir, cwd), env });
        }) as unknown as RunPublishStep;
        const sha = await git(cwd, 'rev-parse', 'HEAD');
        return pushRecorded(run, run, { repo: 'x', branch: 'task', op: `task@${sha}`, sha }).then(
            () => 'pushed',
            (e: Error) => e.message
        );
    };
    const remoteLog = async () => (await git('r.git', 'log', '--format=%s', 'task')).split('\n');
    await git('.', 'init', '-q', '--bare', 'r.git');
    await git('.', 'clone', '-q', 'r.git', 'agent');
    await git('agent', 'checkout', '-qb', 'task');
    await commit('agent', 'a', 'base');
    await git('agent', 'push', '-qu', 'origin', 'HEAD');
    return {
        git,
        commit,
        publish,
        remoteLog,
        clone: (to: string) => git('.', 'clone', '-q', '-b', 'task', 'r.git', to),
    };
}

describe('pushRecorded against real git', () => {
    it.each([false, true])(
        "a person's commit on the task branch survives the publish (agent fetched: %s)",
        async (fetched) => {
            const f = await fixture();
            await f.clone('person');
            await f.commit('person', 'p', 'person');
            await f.git('person', 'push', '-q');
            await f.commit('agent', 'b', 'agent');
            if (fetched) await f.git('agent', 'fetch', '-q', 'origin');
            const outcome = await f.publish('agent');
            expect(outcome).not.toBe('pushed');
            expect(outcome).toContain(await f.git('person', 'rev-parse', 'HEAD'));
            expect(await f.remoteLog()).toContain('person');
        }
    );

    it("publishes a rebase of the agent's own pushed commits", async () => {
        const f = await fixture();
        await f.commit('agent', 'b', 'agent');
        await f.git('agent', 'push', '-q');
        await f.git('agent', 'commit', '-q', '--amend', '-m', 'agent rebased');
        expect(await f.publish('agent')).toBe('pushed');
        expect(await f.remoteLog()).toEqual(['agent rebased', 'base']);
    });

    it('publishes a rebase from a restored checkout, whose reflog is new', async () => {
        const f = await fixture();
        await f.commit('agent', 'b', 'agent');
        await f.git('agent', 'push', '-q');
        // How the checkout scripts build a tree: init, fetch the task branch by refspec, check it out.
        await f.git('.', 'init', '-q', 'restored');
        await f.git('restored', 'remote', 'add', 'origin', '../r.git');
        await f.git('restored', 'fetch', '-q', '--no-tags', 'origin', '+refs/heads/task:refs/remotes/origin/task');
        await f.git('restored', 'checkout', '-q', '-b', 'task', 'origin/task');
        await f.git('restored', 'commit', '-q', '--amend', '-m', 'agent rebased');
        expect(await f.publish('restored')).toBe('pushed');
        expect(await f.remoteLog()).toEqual(['agent rebased', 'base']);
    });
});
