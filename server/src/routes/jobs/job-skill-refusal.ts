import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { orgOf } from '../../auth/plugin.js';
import type { OrgRegistry } from '../../orgs.js';
import { abortOnClose, effectiveCatalog, installedNames, standingOf, storedOf } from '../../skill-catalog.js';
import type { ExecutorTypeRead } from '../../skill-catalog.js';
import { skillCatalog } from '../../skills.js';
import { bad } from '../helpers.js';
import { HTTP_NOT_FOUND } from './job-limits.js';

/**
 * The create body's `skills` names, resolved through the one catalog at the task's base branch. Refuses
 * with `404 UNKNOWN_SKILL` only a name the catalog and a CONFIRMED repository read both lack; a read that failed,
 * timed out or could not parse that name's directory accepts it (the claim and the runner are the backstops). True
 * once the refusal has landed on `reply`.
 */
export async function refusedAsUnknownSkill(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply,
    opts: { names: readonly string[]; repo: string | null; baseBranch: string | null; executorType: ExecutorTypeRead }
): Promise<boolean> {
    const { names, repo, baseBranch, executorType } = opts;
    if (names.length === 0) return false;
    const rt = await orgs.for(orgOf(request));
    const catalog = await effectiveCatalog({
        builtin: skillCatalog(),
        read: rt?.repoSkills,
        repo,
        branch: baseBranch,
        executorType,
        signal: abortOnClose(reply),
        need: names,
        stored: storedOf(rt, request),
        onUnconfirmed: (err) => request.log.warn({ err }, 'repo skills read inconclusive; accepting'),
    });
    const unknown = names.filter((name) => standingOf(catalog, name) === 'absent');
    if (unknown.length === 0) return false;
    const named = unknown.map((name) => `"${name}"`).join(', ');
    bad(
        reply,
        ERROR_CODES.UNKNOWN_SKILL,
        `unknown skill ${named} (installed: ${installedNames(catalog).join(', ')})`,
        HTTP_NOT_FOUND
    );
    return true;
}
