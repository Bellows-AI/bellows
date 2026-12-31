import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerOf } from '../auth/plugin.js';
import type { Caller } from '../auth/store.js';
import { UUID } from '../identifiers.js';
import type { JobStore } from '../db/jobs/job-store-types.js';
import type { OrgRegistry } from '../orgs.js';
import { bad, body } from './helpers.js';
import { boardsFor, storeFor } from './jobs/job-context.js';
import { validateClaimBody } from './jobs/job-field-validation.js';
import { noBoard, notFoundJob } from './jobs/job-limits.js';
import { guard } from '../error-handler.js';
import { DELEGATION_OFF } from '../db/board-access.js';

/**
 * The preambles the `:id` and CLAIM routes open with.
 *
 * These live beside `helpers.ts` rather than inside it because `job-limits` and
 * `job-field-validation` both import `helpers` for `bad`/`body`: putting the resolvers there makes
 * `helpers` import them back, and the pair becomes an import cycle (`noImportCycles`). `helpers`
 * stays the leaf every route module can reach for, and the composition that needs a board or a
 * claim body lands here, one edge further out.
 */

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
export const TASK_SCOPE_MESSAGE = 'A task may read only itself and the tasks it started.';
const TASK_STEER_MESSAGE = 'A task may follow up, stop, retry and answer the questions of only the tasks it started.';

/**
 * The preamble every `/api/jobs/:id` route opens with: the caller's board, and the id its URL
 * names. Null means the refusal is already sent — a 503 when the org has no board, a 400 BAD_ID
 * when the path segment is not a uuid — so the handler's first line is `if (!route) return reply`.
 *
 * Extracted at 15 copies: the BAD_ID sentence was 15 independent string literals, which is 15
 * chances for one of them to say something else.
 */
export async function resolveJobRoute<K extends keyof JobStore = keyof JobStore>(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply
): Promise<{ store: Pick<JobStore, K>; id: string } | null> {
    const store = await storeFor<K>(orgs, request);
    if (!store) {
        await noBoard(reply);
        return null;
    }
    const { id } = request.params as { id: string };
    if (!UUID.test(id)) {
        await bad(reply, ERROR_CODES.BAD_ID, 'id must be a uuid');
        return null;
    }
    return { store, id };
}

/**
 * The preamble the two CLAIM routes open with — the job queue's and the worktree-reclaim queue's.
 * Byte-identical in both: the boards this credential may poll, then the claim body they share
 * (`validateClaimBody` is already the one spelling of that). Null means the refusal is sent.
 */
export async function resolveClaimRoute<K extends keyof JobStore = keyof JobStore>(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply
): Promise<{
    boards: Pick<JobStore, K>[];
    worker: string;
    lease: number;
    readOnlyRuns: boolean;
    subtasks: boolean;
} | null> {
    const boards = await boardsFor<K>(orgs, request);
    if (!boards.length) {
        await noBoard(reply);
        return null;
    }
    const parsed = validateClaimBody(body(request.body));
    if (!parsed.ok) {
        await bad(reply, parsed.code, parsed.message);
        return null;
    }
    return { boards, ...parsed.value };
}

/**
 * The same preamble for the person-gated `:id` routes that read no board — workflows and tokens.
 * A missing caller is a 401 here rather than the jobs routes' 503: those refuse because the org
 * has no store, these because nobody is signed in.
 */
export function resolveCallerRoute(
    request: FastifyRequest,
    reply: FastifyReply
): { caller: Caller; id: string } | null {
    const caller = callerOf(request);
    if (!caller) {
        void bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
        return null;
    }
    const { id } = request.params as { id: string };
    if (!UUID.test(id)) {
        void bad(reply, ERROR_CODES.BAD_ID, 'id must be a uuid');
        return null;
    }
    return { caller, id };
}

/** The `leaseToken` of the body when it is a uuid, else null once the BAD_TOKEN refusal is sent. */
function leaseTokenOf(reply: FastifyReply, fields: Record<string, unknown>): string | null {
    const { leaseToken } = fields;
    if (typeof leaseToken !== 'string' || !UUID.test(leaseToken)) {
        bad(reply, ERROR_CODES.BAD_TOKEN, 'leaseToken must be a uuid');
        return null;
    }
    return leaseToken;
}

/** `resolveJobRoute` for the lease-holder's routes: also the body fields and their uuid `leaseToken`. */
export async function resolveLeasedRoute<K extends keyof JobStore = keyof JobStore>(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply
) {
    const route = await resolveJobRoute<K>(orgs, request, reply);
    if (!route) return null;
    const fields = body(request.body);
    const leaseToken = leaseTokenOf(reply, fields);
    return leaseToken === null ? null : { ...route, fields, leaseToken };
}

/** Whether a repository-free task caller was admitted while delegation was off: a person and a repository task never are. */
export const delegationOffFor = (request: FastifyRequest): boolean => {
    const task = callerOf(request)?.task;
    return task !== undefined && task.kind === 'coordinator' && !task.delegation;
};

/** The 403 every call that starts or steers a task answers a coordinator with while delegation is off; true once sent. */
export async function refuseDelegationOff(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    if (!delegationOffFor(request)) return false;
    await bad(reply, ERROR_CODES.DELEGATION_DISABLED, DELEGATION_OFF, HTTP_FORBIDDEN);
    return true;
}

/**
 * The one judgment of what a task caller asks of task `id`, made before anything of it is read: true once the refusal is
 * sent. `read` reaches its own thread and its subtree; `steer` (follow-up, stop, retry, answer) its subtree alone, and answers
 * the same for every other task, so a refusal tells nothing of the task's state. A person (no `task` on the caller) is never judged and costs no query. A task of another organization or none
 * is a 404, one outside the caller's thread and subtree a 403, and a lookup that fails is the `guard`'s retryable 503 —
 * never a refusal, never a 404. `delegation` (follow-up, retry and answer): a coordinator admitted while delegation is off is
 * refused for a task below it and allowed for a subtask below it, judged after the check on the caller's tree so a
 * stranger's task is refused as before and nothing is told of it.
 */
export async function refuseOutsideSubtree(
    store: Pick<JobStore, 'relationToTask'>,
    request: FastifyRequest,
    reply: FastifyReply,
    { id, to = 'read', delegation = false }: { id: string; to?: 'read' | 'steer'; delegation?: boolean }
): Promise<boolean> {
    const task = callerOf(request)?.task;
    if (!task) return false;
    const relation = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'task relation read failed'),
        () => store.relationToTask(task.rootJobId, id)
    );
    if (!relation.ok) return true;
    if (relation.value === null) {
        await notFoundJob(reply);
        return true;
    }
    const { relation: how, hasSource } = relation.value;
    if (how === 'other' || (to === 'steer' && how === 'own')) {
        const message = to === 'steer' ? TASK_STEER_MESSAGE : TASK_SCOPE_MESSAGE;
        await bad(reply, ERROR_CODES.FORBIDDEN, message, HTTP_FORBIDDEN);
        return true;
    }
    return delegation && !hasSource ? refuseDelegationOff(request, reply) : false;
}
