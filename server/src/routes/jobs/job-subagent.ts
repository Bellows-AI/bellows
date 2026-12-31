import {
    COMMAND_LIMIT,
    ERROR_CODES,
    isSubagentName,
    type JobSubagent,
    subagentCommand,
} from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerOf, orgOf } from '../../auth/plugin.js';
import type { OrgRegistry, OrgRuntime } from '../../orgs.js';
import { abortOnClose } from '../../skill-catalog.js';
import { findSubagent, type SubagentCatalog, subagentCatalog } from '../../subagents.js';
import { bad } from '../helpers.js';
import type { TaskClaim } from '../../db/jobs/caller-claim.js';
import type { IdempotencyInput } from '../../db/jobs/job-store-idempotency.js';
import type { SubtaskStore } from '../../db/jobs/job-store-subtasks.js';
import { guardKeyed, sendQueued } from './job-idempotency.js';
import { HTTP_CREATED, HTTP_FORBIDDEN, HTTP_UNAVAILABLE } from './job-limits.js';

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

/** Whose keyed request it is, and the store that recorded it. */
export interface KeyedAsk {
    store: Pick<SubtaskStore, 'recordedCreateOf'>;
    userId: string;
    claim: TaskClaim | undefined;
    idempotency: IdempotencyInput | undefined;
}

/**
 * Answers a repeat of a recorded request with the first run, before the subagent's file is read again: it may be gone.
 * True once an answer or a refusal is on `reply`; false when the run is still to be made.
 */
export async function answeredRepeat(
    request: FastifyRequest,
    reply: FastifyReply,
    { store, userId, claim, idempotency }: KeyedAsk
): Promise<boolean> {
    if (!claim || !idempotency) return false;
    const recorded = await guardKeyed(
        reply,
        (e) => request.log.error({ err: e }, 'the recorded request could not be read'),
        () => store.recordedCreateOf(userId, claim, idempotency)
    );
    if (!recorded.ok) return true;
    if (recorded.value === null) return false;
    sendQueued(reply, { id: recorded.value, replayed: true });
    return true;
}

/** Said when a person or an agent's token names a subagent: they start agents, a task works with subagents. */
export const SUBAGENT_CALLER_MESSAGE = 'Only a running task starts a task as a subagent';

/**
 * What a create asked for with `subagent` runs: the composed command, for a running task alone and never beside a
 * workflow, whose own prompts lead the run. Null once a refusal is on `reply`; nothing is created.
 */
export async function launchTaskAsSubagent(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply,
    asked: {
        value: unknown;
        command: string;
        repo: string | null;
        branch: string | null;
        workflow: boolean;
        keyed: Omit<KeyedAsk, 'userId'>;
    }
): Promise<SubagentLaunch | null> {
    const field = subagentField(reply, asked.value);
    if (!field.ok) return null;
    const caller = callerOf(request);
    if (field.name !== null && !caller?.task) {
        bad(reply, ERROR_CODES.FORBIDDEN, SUBAGENT_CALLER_MESSAGE, HTTP_FORBIDDEN);
        return null;
    }
    if (field.name !== null && asked.workflow) {
        bad(reply, ERROR_CODES.BAD_SUBAGENT, 'subagent cannot be combined with a workflow');
        return null;
    }
    const { command, repo, branch } = asked;
    if (field.name !== null && caller) {
        const keyed = { ...asked.keyed, userId: caller.user.id };
        if (await answeredRepeat(request, reply, keyed)) return null;
    }
    return launchAsSubagent(orgs, request, reply, { name: field.name, command, repo, branch });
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
