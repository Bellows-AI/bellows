import { ERROR_CODES, isSubagentName } from '@factory-ai/core/contract';
import { isBranchName } from '@factory-ai/core/pr';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { callerOf, orgOf } from '../auth/plugin.js';
import { guard } from '../error-handler.js';
import type { OrgRegistry, OrgRuntime } from '../orgs.js';
import { abortOnClose } from '../skill-catalog.js';
import { findSubagent, type SubagentCatalog, subagentCatalog } from '../subagents.js';
import { sameRepo } from '../identifiers.js';
import { bad, checkReposVisible } from './helpers.js';
import { validateRepoField } from './jobs/job-field-validation.js';

const HTTP_FORBIDDEN = 403;
const HTTP_UNAVAILABLE = 503;
const BRANCH_LIMIT = 255;

type SubagentsRoute = { Querystring: { repo?: string; branch?: string; name?: string } };
interface Target {
    repo: string;
    branch: string | null;
}

/** The repository of the calling task, at its base branch. A task that has one lists no other's. */
async function ownTarget(
    rt: OrgRuntime | null,
    request: FastifyRequest,
    reply: FastifyReply,
    asked: { jobId: string; repo: string | null; branch: string | null }
): Promise<Target | null> {
    const own = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'the calling task could not be read'),
        async () => {
            const found = await rt?.jobs?.subtaskDefaultsOf(asked.jobId);
            if (!found?.repo) throw new Error('the repository of the calling task was not found');
            return { repo: found.repo, branch: asked.branch ?? found.baseBranch };
        }
    );
    if (!own.ok) return null;
    if (asked.repo !== null && !sameRepo(asked.repo, own.value.repo)) {
        const message = 'A task lists the subagents of its own repository only';
        bad(reply, ERROR_CODES.FORBIDDEN, message, HTTP_FORBIDDEN);
        return null;
    }
    return own.value;
}

/** The repository and branch to read, or null once a refusal is on `reply`. */
async function targetOf(
    rt: OrgRuntime | null,
    request: FastifyRequest<SubagentsRoute>,
    reply: FastifyReply
): Promise<Target | null> {
    const repo = validateRepoField(request.query.repo);
    if (!repo.ok) {
        bad(reply, ERROR_CODES.BAD_REPO, repo.message);
        return null;
    }
    const branch = request.query.branch ?? null;
    if (branch !== null && (branch.length > BRANCH_LIMIT || !isBranchName(branch))) {
        bad(reply, ERROR_CODES.BAD_BASE_BRANCH, 'branch must be a valid git branch name');
        return null;
    }
    const task = callerOf(request)?.task;
    if (task?.kind === 'task') return ownTarget(rt, request, reply, { jobId: task.jobId, repo: repo.value, branch });
    if (repo.value === null) {
        bad(reply, ERROR_CODES.BAD_REPO, 'repo is required: name a repository (owner/name)');
        return null;
    }
    return { repo: repo.value, branch };
}

/** The subagents of `target`, or null once the 503 of a read that did not confirm is on `reply`. */
export async function confirmedCatalog(
    rt: OrgRuntime | null,
    request: FastifyRequest,
    reply: FastifyReply,
    target: Target
): Promise<SubagentCatalog | null> {
    try {
        return await subagentCatalog({ read: rt?.repoSubagents, ...target, signal: abortOnClose(reply) });
    } catch (err) {
        request.log.warn({ err }, 'subagents read failed');
        const message = `The subagents of ${target.repo} could not be read`;
        bad(reply, ERROR_CODES.UNAVAILABLE, message, HTTP_UNAVAILABLE);
        return null;
    }
}

/** Whether the board tracks the repository; a refusal is on `reply` otherwise. */
async function tracked(rt: OrgRuntime, reply: FastifyReply, repo: string): Promise<boolean> {
    const [owner, name] = repo.split('/') as [string, string];
    const visible = await checkReposVisible(rt.repos, [{ owner, name }], { subject: 'the repository' });
    if (!visible.ok) bad(reply, visible.code, visible.message, visible.status);
    return visible.ok;
}

async function handleSubagents(orgs: OrgRegistry, request: FastifyRequest<SubagentsRoute>, reply: FastifyReply) {
    const { name } = request.query;
    if (name !== undefined && !isSubagentName(name)) {
        return bad(reply, ERROR_CODES.BAD_SUBAGENT, 'name is not a subagent name');
    }
    const rt = await orgs.for(orgOf(request));
    const target = await targetOf(rt, request, reply);
    if (!target || (rt && !(await tracked(rt, reply, target.repo)))) return reply;
    const catalog = await confirmedCatalog(rt, request, reply, target);
    if (!catalog) return reply;
    const { entries, ...read } = catalog;
    if (name === undefined) {
        return { ...target, ...read, subagents: entries.map(({ prompt: _prompt, ...entry }) => entry) };
    }
    const found = findSubagent(catalog, name);
    if (!found.ok) return bad(reply, found.code, found.message, found.status);
    return { ...target, ...read, subagents: [found.entry] };
}

/**
 * `GET /api/subagents`: the subagents a repository keeps, without their prompts; `name` answers that one with its
 * prompt. A read that did not confirm is a 503, never an empty list.
 */
export const subagentRoutes =
    (orgs: OrgRegistry): FastifyPluginAsync =>
    async (app) => {
        app.get<SubagentsRoute>('/api/subagents', (request, reply) => handleSubagents(orgs, request, reply));
    };
