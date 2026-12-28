import type { PrFacts } from '@factory-ai/core/pr';
import type { PrLifecycleStore } from '../src/db/pr-lifecycle-store.js';

/** Builders the PR db suites share; each suite binds them to its own stores and author. */

/** The one repo every PR suite publishes to. */
export const PR_REPO = 'acme/web';

/** Records the PR a task's thread published, as the verdict's publication does. */
export const recordPr = (
    prs: PrLifecycleStore,
    root: string,
    prNumber: number,
    { repo = PR_REPO, base = 'main' }: { repo?: string; base?: string } = {}
) =>
    prs.recordPublication({
        root,
        repo,
        prNumber,
        prUrl: `https://github.com/${repo}/pull/${prNumber}`,
        headBranch: `factory/${root}`,
        baseBranch: base,
    });

export const checks = (state: 'passing' | 'failing' | 'pending') => [
    { name: 'build', state, url: 'https://ci/1', detail: null },
];

/** What the fake GitHub answers for an open, mergeable, green PR unless `extra` says otherwise. */
export const facts = (number: number, extra: Partial<PrFacts> = {}): PrFacts => ({
    repo: PR_REPO,
    number,
    url: `https://github.com/${PR_REPO}/pull/${number}`,
    state: 'open',
    merged: false,
    mergedAt: null,
    mergeCommitSha: null,
    updatedAt: null,
    baseBranch: 'main',
    headSha: 'h1',
    targetSha: 't1',
    mergeable: true,
    requiredContexts: ['build'],
    requiredApprovals: 0,
    approvals: 0,
    checks: checks('passing'),
    ...extra,
});
