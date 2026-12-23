import type { PublishStep, RunPublishStep } from './publish.js';

/**
 * What git says when `--force-with-lease` finds the remote ref differs from the tracking ref
 * ("stale info"), or when `--force-if-includes` finds the tracking ref was never part of the
 * local branch ("remote ref updated since checkout").
 */
const STALE_INFO = /stale info|remote ref updated since checkout/;

/**
 * Pushes with a lease, recovering from a stale one. Something outside the runner can
 * push the task branch between turns, leaving the checkout's tracking ref behind: the bare lease
 * then refuses a push that is fine. On that refusal alone, refresh the tracking ref and look —
 * a remote head HEAD already contains retries as a fast-forward, a remote head HEAD lacks fails
 * naming its SHA, because forcing would discard the outside push. The fetch runs the repository's
 * hooks, so HEAD must still be `sha` — the commit the publish validated and records — before the
 * retry pushes it.
 */
export async function pushWithLease(
    step: RunPublishStep,
    push: PublishStep,
    { branch, sha }: { branch: string; sha: string }
): Promise<void> {
    try {
        await step(push);
        return;
    } catch (e) {
        if (!STALE_INFO.test((e as Error).message)) throw e;
    }
    const tracking = `refs/remotes/origin/${branch}`;
    await step({
        label: 'git fetch',
        entrypoint: 'git',
        args: ['fetch', 'origin', `+refs/heads/${branch}:${tracking}`],
        env: true,
        inRepo: true,
    });
    const read = async (label: string, args: string[]): Promise<string> =>
        (await step({ label, entrypoint: 'git', args, env: false, inRepo: true })).stdout.trim();
    const head = await read('git rev-parse HEAD', ['rev-parse', 'HEAD']);
    if (head !== sha) {
        throw new Error(
            `git push: HEAD moved from ${sha} to ${head} during the stale-lease fetch — nothing was pushed`
        );
    }
    const remoteHead = await read('git rev-parse', ['rev-parse', tracking]);
    if ((await read('git rev-list', ['rev-list', '--count', `HEAD..${tracking}`])) !== '0') {
        throw new Error(
            `git push: origin/${branch} moved to ${remoteHead} outside the runner and HEAD does not contain it — ` +
                'merge it into the branch before publishing'
        );
    }
    await step(push);
}
