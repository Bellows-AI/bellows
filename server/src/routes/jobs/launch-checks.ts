import { ERROR_CODES, type ExecutorScope } from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { orgOf } from '../../auth/plugin.js';
import type { OrgRegistry } from '../../orgs.js';
import { guard } from '../../error-handler.js';
import { bad, checkReposVisible } from '../helpers.js';
import { refusedAsMissingModelKey, type UsableSelection, usableSelection } from './executor-usable.js';
import { branchHeadFor, executorsFor, reposFor } from './job-context.js';
import { refusedAsUnknownSkill } from './job-skill-refusal.js';

/**
 * A task runs against a repository: it must be one this board tracks (the org's repo list).
 * Revalidated here, whatever the browser believed. A miss invalidates the cached list and asks once
 * more before refusing, so a repo that became visible after the last read is not refused for the
 * cache's age; a miss while the list read has an error is a 503, never `UNKNOWN_REPO`
 * (`checkReposVisible`). Follow-up and retry are not re-checked: they inherit the root's repo.
 * True when a refusal (or a failed read) has already landed on `reply`.
 */
export async function refusedAsUntracked(
    request: FastifyRequest,
    reply: FastifyReply,
    opts: { repos: Awaited<ReturnType<typeof reposFor>>; repo: string | null }
): Promise<boolean> {
    const { repos, repo } = opts;
    if (repo === null) {
        bad(reply, ERROR_CODES.BAD_REPO, 'repo is required: name the repository the task runs against (owner/name)');
        return true;
    }
    if (!repos) return false;
    const [owner, name] = repo.split('/') as [string, string];
    const check = async () =>
        guard(
            reply,
            (e) => request.log.error({ err: e }, 'repo list read failed'),
            () => checkReposVisible(repos, [{ owner, name }], { subject: 'the repository' })
        );
    let checked = await check();
    if (!checked.ok) return true;
    if (!checked.value.ok) {
        repos.invalidate();
        checked = await check();
        if (!checked.ok) return true;
    }
    const verdict = checked.value;
    if (verdict.ok) return false;
    bad(reply, verdict.code, verdict.message, verdict.status);
    return true;
}

const HTTP_UNPROCESSABLE = 422;
/** The wall-clock bound on the whole create-time branch check; past it the read is inconclusive. */
const BASE_BRANCH_CHECK_DEADLINE_MS = 5000;

/**
 * Whether the create's `baseBranch` is confirmed absent on the remote: only a branch read that
 * answers `null` (GitHub's 404) refuses, with `422 UNKNOWN_BASE_BRANCH`. A throw, a timeout past
 * the deadline or a board that cannot read GitHub is inconclusive and accepts — the claim-time
 * `missing_base_branch` is the backstop. True once the refusal has landed on `reply`.
 */
export async function refusedAsUnknownBranch(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply,
    opts: { repo: string | null; baseBranch: string | null }
): Promise<boolean> {
    const { repo, baseBranch } = opts;
    if (repo === null || baseBranch === null) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'deadline'>((resolve) => {
        timer = setTimeout(() => resolve('deadline'), BASE_BRANCH_CHECK_DEADLINE_MS);
    });
    try {
        const read = (async () => {
            const branchHead = await branchHeadFor(orgs, request);
            return branchHead ? await branchHead(repo, baseBranch) : 'unchecked';
        })();
        // A read that loses the race may reject later: swallow it so it is never unhandled.
        read.catch(() => undefined);
        const head = await Promise.race([read, deadline]);
        if (head !== null) return false;
    } catch (e) {
        request.log.warn({ err: e }, 'base branch check inconclusive; accepting');
        return false;
    } finally {
        clearTimeout(timer);
    }
    bad(
        reply,
        ERROR_CODES.UNKNOWN_BASE_BRANCH,
        `"${repo}" has no branch ${baseBranch} the board can read`,
        HTTP_UNPROCESSABLE
    );
    return true;
}

/** What a launch asks for, its fields already well-formed. */
interface LaunchAsk {
    /** Every repository that must be tracked; `repo` is the one the task runs against, null for none. */
    repos: readonly string[];
    repo: string | null;
    baseBranch: string | null;
    executor: string | null;
    scope: ExecutorScope;
    skills: string[];
    /** Whose executors and credentials the task runs on: the member, or an agent's bot. */
    userId: string | null;
}

/**
 * Whether this selection may launch a task, asked the same way by a create, an agent run and an agent save: the
 * repositories, the executor, its model credential, the branch, then the skills, so the same bad request is
 * refused for the same reason everywhere. The executor it runs on, or null once a refusal is on `reply`.
 * A batch launch judges a whole plan and the preflight reports every check, so both call the single checks.
 */
export async function launchableSelection(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply,
    ask: LaunchAsk
): Promise<UsableSelection | null> {
    const { repo, baseBranch, userId } = ask;
    const tracked = await reposFor(orgs, request);
    for (const name of ask.repos) {
        if (await refusedAsUntracked(request, reply, { repos: tracked, repo: name })) return null;
    }
    const selection = await usableSelection(request, reply, {
        executors: await executorsFor(orgs, request),
        createdBy: userId,
        executor: ask.executor,
        scope: ask.scope,
    });
    if (!selection) return null;
    const { type, config, connection } = selection;
    const subject = { userId, repo, type, config, connection };
    if (await refusedAsMissingModelKey(request, reply, await orgs.for(orgOf(request)), subject)) return null;
    if (await refusedAsUnknownBranch(orgs, request, reply, { repo, baseBranch })) return null;
    const names = ask.skills;
    if (await refusedAsUnknownSkill(orgs, request, reply, { names, repo, baseBranch, executorType: type })) return null;
    return selection;
}
