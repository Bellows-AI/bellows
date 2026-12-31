import { ERROR_CODES, parseSubagent, type SubagentDefinition } from '@factory-ai/core/contract';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { callerOf, orgOf } from '../auth/plugin.js';
import { MAX_ORG_SUBAGENTS, type OrgSubagentRecord, type OrgSubagentStore } from '../db/org-subagent-store.js';
import { guard } from '../error-handler.js';
import { UUID } from '../identifiers.js';
import type { OrgRegistry } from '../orgs.js';
import { MAX_SUBAGENT_BYTES } from '../github/subagent-read.js';
import { bad, body } from './helpers.js';

const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const CONTROL_BODY_LIMIT = 4096;
/** A client may escape every character as `\uXXXX`, six bytes each; the decoded file is checked as well. */
const ESCAPED_BYTES_PER_BYTE = 6;
const FILE_BODY_LIMIT = ESCAPED_BYTES_PER_BYTE * MAX_SUBAGENT_BYTES + CONTROL_BODY_LIMIT;

/** The settings row: what the file says and who saved it. The file itself comes with `versions`. */
function wireOf({ content, ...record }: OrgSubagentRecord) {
    const parsed = parseSubagent(content, record.name);
    const { description, model, permissions } = parsed.ok
        ? parsed.subagent
        : { description: null, model: null, permissions: null };
    return { ...record, description, model, permissions };
}

/** The body's `content`: a whole agent file with a `name` that a running task may be offered. */
function fileOf(reply: FastifyReply, value: unknown): { content: string; subagent: SubagentDefinition } | null {
    const fits = typeof value === 'string' && Buffer.byteLength(value) <= MAX_SUBAGENT_BYTES;
    // No fallback name: a stored file has no path to take one from.
    const parsed = fits ? parseSubagent(value, '') : null;
    if (parsed?.ok) return { content: value as string, subagent: parsed.subagent };
    const message =
        parsed?.reason === 'not_offered'
            ? 'A primary, hidden or disabled agent is never offered to a task'
            : `content must be a Markdown agent file of at most ${MAX_SUBAGENT_BYTES} bytes: frontmatter with a name, then the instructions`;
    bad(reply, ERROR_CODES.BAD_SUBAGENT, message);
    return null;
}

/** Runs `work` over the org's store; a missing store or a failure is answered and gives null. */
async function withStore<T>(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply,
    work: (store: OrgSubagentStore) => Promise<T>
): Promise<{ value: T } | null> {
    const store = (await orgs.for(orgOf(request)))?.orgSubagents;
    if (!store) {
        bad(reply, ERROR_CODES.UNAVAILABLE, 'No subagent store for this organization', HTTP_UNAVAILABLE);
        return null;
    }
    const done = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'organization subagents failed'),
        () => work(store)
    );
    return done.ok ? { value: done.value } : null;
}

const missing = (reply: FastifyReply) => bad(reply, ERROR_CODES.UNKNOWN_SUBAGENT, 'No such subagent', HTTP_NOT_FOUND);

const idOf = (request: FastifyRequest): string | null => {
    const { id } = request.params as { id?: string };
    return id !== undefined && UUID.test(id) ? id : null;
};

async function handleCreate(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const file = fileOf(reply, body(request.body).content);
    if (!file) return reply;
    const by = callerOf(request)?.user.id ?? null;
    const { content, subagent } = file;
    const made = await withStore(orgs, request, reply, (store) => store.create({ name: subagent.name, content, by }));
    if (!made) return reply;
    if (made.value === 'exists') {
        const message = `The organization already has a subagent "${subagent.name}"`;
        return bad(reply, ERROR_CODES.SUBAGENT_EXISTS, message, HTTP_CONFLICT);
    }
    if (made.value === 'full') {
        const message = `An organization has at most ${MAX_ORG_SUBAGENTS} subagents`;
        return bad(reply, ERROR_CODES.SUBAGENT_LIMIT, message, HTTP_CONFLICT);
    }
    return reply.code(HTTP_CREATED).send({ id: made.value.id });
}

async function handleSave(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const id = idOf(request);
    if (id === null) return missing(reply);
    const { content, baseVersion } = body(request.body);
    if (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion)) {
        return bad(reply, ERROR_CODES.BAD_BODY, 'baseVersion must be the version you edited');
    }
    const file = fileOf(reply, content);
    if (!file) return reply;
    const by = callerOf(request)?.user.id ?? null;
    const input = { name: file.subagent.name, content: file.content, base: baseVersion, by };
    const saved = await withStore(orgs, request, reply, (store) => store.save(id, input));
    if (!saved) return reply;
    if (saved.value === 'missing') return missing(reply);
    if (saved.value === 'stale') {
        const message = 'Someone saved a newer version since you opened this one';
        return bad(reply, ERROR_CODES.SUBAGENT_VERSION_STALE, message, HTTP_CONFLICT);
    }
    if (saved.value === 'renamed') {
        return bad(reply, ERROR_CODES.BAD_SUBAGENT, 'The name cannot change: create another subagent instead');
    }
    return reply.code(HTTP_NO_CONTENT).send();
}

async function handleEnabled(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const id = idOf(request);
    if (id === null) return missing(reply);
    const { enabled } = body(request.body);
    if (typeof enabled !== 'boolean') return bad(reply, ERROR_CODES.BAD_BODY, 'enabled must be true or false');
    const set = await withStore(orgs, request, reply, (store) => store.setEnabled(id, enabled));
    if (!set) return reply;
    return set.value === 'missing' ? missing(reply) : reply.code(HTTP_NO_CONTENT).send();
}

/** One page of versions, the newest first; `nextBefore` is the version to ask below, null at the first one. */
async function handleVersions(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const id = idOf(request);
    if (id === null) return missing(reply);
    const { before } = request.query as { before?: unknown };
    if (before !== undefined && (typeof before !== 'string' || !/^[1-9]\d{0,8}$/.test(before))) {
        return bad(reply, ERROR_CODES.BAD_QUERY, 'before must be a positive integer');
    }
    const page = before === undefined ? undefined : Number(before);
    const read = await withStore(orgs, request, reply, (store) => store.versions(id, page));
    if (!read) return reply;
    if (read.value === null) return missing(reply);
    // Versions are numbered from 1 without gaps, so a last row above 1 means older ones remain.
    const last = read.value[read.value.length - 1]!.version;
    return { versions: read.value, nextBefore: last > 1 ? last : null };
}

/** The organization's subagents: every member reads them, an admin writes them (the class table holds the roles). */
export const orgSubagentRoutes =
    (orgs: OrgRegistry): FastifyPluginAsync =>
    async (app) => {
        app.get('/api/org/subagents', async (request, reply) => {
            const listed = await withStore(orgs, request, reply, (store) => store.list());
            return listed ? { subagents: listed.value.map(wireOf) } : reply;
        });
        app.get('/api/org/subagents/:id/versions', (request, reply) => handleVersions(orgs, request, reply));
        app.post('/api/org/subagents', { bodyLimit: FILE_BODY_LIMIT }, (request, reply) =>
            handleCreate(orgs, request, reply)
        );
        app.put('/api/org/subagents/:id', { bodyLimit: FILE_BODY_LIMIT }, (request, reply) =>
            handleSave(orgs, request, reply)
        );
        app.put('/api/org/subagents/:id/enabled', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleEnabled(orgs, request, reply)
        );
        app.delete('/api/org/subagents/:id', { bodyLimit: CONTROL_BODY_LIMIT }, async (request, reply) => {
            const id = idOf(request);
            if (id === null) return missing(reply);
            const removed = await withStore(orgs, request, reply, (store) => store.remove(id));
            if (!removed) return reply;
            return removed.value === 'missing' ? missing(reply) : reply.code(HTTP_NO_CONTENT).send();
        });
    };
