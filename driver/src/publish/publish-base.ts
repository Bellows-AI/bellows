import type { BoardJob } from '../board/board.js';
import { containerScript as script } from '../container-scripts.js';
import { parseLastJsonLine } from '../json-parse.js';

/**
 * The values of the publish procedure that stand alone — the PR summary's script and parse, the
 * branch-name check, the claim's base branch and the push's credential helper — below both
 * `publish.ts` (which re-exports them) and `publish-pr.ts`, so neither imports the other's values.
 */

/** The PR summary's node script: see scripts/pr-summary.cjs. */
export const prSummaryScript = script('pr-summary.cjs');
/** The PR number a url names, or null when it does not point at a pull request. */
export const prNumberFromUrl = (url: string): number | null => {
    const match = /\/pull\/(\d+)\/?$/.exec(url.trim());
    if (!match) return null;
    const number = Number(match[1]);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
};
/**
 * The branch the claim bases its checkout and PR on, or null for the remote default: a value no
 * git branch can have is dropped here, before it becomes a sync env literal or a `gh --base`.
 */
export function baseBranchOf(job: Pick<BoardJob, 'baseBranch'>): string | null {
    return typeof job.baseBranch === 'string' && isBranchName(job.baseBranch) ? job.baseBranch : null;
}
/** What the PR summary script answered — either half is optional; nulls mean "fall back". */
export interface PrSummary {
    title: string | null;
    body: string | null;
}

/** Pulls the PR summary's answer out of its stdout, tolerating anything else. */
export function parsePrSummary(stdout: string): PrSummary {
    const p = parseLastJsonLine<Partial<PrSummary> | null>(stdout, () => null);
    if (p === null) return { title: null, body: null };
    return {
        title: typeof p.title === 'string' && p.title ? p.title : null,
        body: typeof p.body === 'string' && p.body ? p.body : null,
    };
}
/**
 * A branch name is about to become a `-w` path-adjacent argv value and a `gh --head` value. The
 * probe's names come from the checkout itself; the plan's are built here. Either way, assert the
 * shape a git branch can have before anything interpolates it.
 */
export const isBranchName = (name: string): boolean =>
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name) && !name.includes('..');
