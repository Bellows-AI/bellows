import {
    COMMAND_LIMIT,
    ERROR_CODES,
    isSubagentName,
    type JobSubagent,
    subagentCommand,
} from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { orgOf } from '../../auth/plugin.js';
import type { OrgRegistry, OrgRuntime } from '../../orgs.js';
import { abortOnClose } from '../../skill-catalog.js';
import { findSubagent, type SubagentCatalog, subagentCatalog } from '../../subagents.js';
import { bad } from '../helpers.js';
import { sendQueued } from './job-idempotency.js';
import { HTTP_CREATED, HTTP_UNAVAILABLE } from './job-limits.js';

/** The subagents of `target`, or null once the 503 of a read that did not confirm is on `reply`. */
export async function confirmedCatalog(
    rt: OrgRuntime | null,
    request: FastifyRequest,
    reply: FastifyReply,
    target: { repo: string; branch: string | null }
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

/** What the run is given: the composed command, and the subagent its thread keeps (null when none was named). */
export interface SubagentLaunch {
    readonly command: string;
    readonly subagent: JobSubagent | null;
}

/** The body's `subagent`: absent or null is none. `ok: false` once a refusal is on `reply`. */
export function subagentField(reply: FastifyReply, value: unknown): { ok: true; name: string | null } | { ok: false } {
    if (value === undefined || value === null) return { ok: true, name: null };
    if (isSubagentName(value)) return { ok: true, name: value };
    bad(reply, ERROR_CODES.BAD_SUBAGENT, 'subagent must be a name from list_subagents');
    return { ok: false };
}

/** Reads the named subagent and composes the run's command. Null once a refusal is on `reply`; nothing is created. */
export async function launchAsSubagent(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply,
    asked: { name: string | null; command: string; repo: string | null; branch: string | null }
): Promise<SubagentLaunch | null> {
    const { name, command, repo, branch } = asked;
    if (name === null) return { command, subagent: null };
    if (repo === null) {
        bad(reply, ERROR_CODES.BAD_REPO, 'A subagent belongs to a repository: name one with repo');
        return null;
    }
    const catalog = await confirmedCatalog(await orgs.for(orgOf(request)), request, reply, { repo, branch });
    if (catalog === null) return null;
    const found = findSubagent(catalog, name);
    if (!found.ok) {
        bad(reply, found.code, found.message, found.status);
        return null;
    }
    const composed = subagentCommand(command, found.entry);
    if (composed.length > COMMAND_LIMIT) {
        const message = `The command with the instructions of "${name}" has ${composed.length} characters; at most ${COMMAND_LIMIT} fit`;
        bad(reply, ERROR_CODES.SUBAGENT_TOO_LONG, message);
        return null;
    }
    const { source, path, revision, description, model } = found.entry;
    return { command: composed, subagent: { name, source, path, revision, description, model } };
}

/** The 201 of a queued run, naming the subagent it works as. A repeated request answers the first run's id alone. */
export function sendLaunched(
    reply: FastifyReply,
    created: { id: string; replayed?: boolean },
    subagent: JobSubagent | null
) {
    if (subagent === null || created.replayed) return sendQueued(reply, created);
    return reply.code(HTTP_CREATED).send({ id: created.id, status: 'queued', subagent });
}
