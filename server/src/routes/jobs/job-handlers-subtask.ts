import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { callerOf } from '../../auth/plugin.js';
import type { TaskPrincipal } from '../../auth/task-principal.js';
import type { JobActionStore } from '../../db/jobs/job-store-action-types.js';
import type { SubtaskStore } from '../../db/jobs/job-store-subtasks.js';
import { guard } from '../../error-handler.js';
import type { OrgRegistry } from '../../orgs.js';
import { bad, body } from '../helpers.js';
import {
    validateCommandField,
    validateExecutorField,
    validateExecutorScopeField,
    validateModelField,
    validateRepoField,
} from './job-field-validation.js';
import { guardKeyed, idempotencyOf, sendQueued } from './job-idempotency.js';
import { storeFor } from './job-context.js';
import { BODY_LIMIT, HTTP_FORBIDDEN, noBoard } from './job-limits.js';
import { sourceRoutes } from './job-handlers-source.js';
import { launchAsSubagent, sendLaunched, subagentField } from './job-subagent.js';
import { launchableSelection } from './launch-checks.js';
import { callerClaimOf } from './job-handlers-follow-up.js';

/** Said when a person, or a run with no claim, asks for a subtask: it reads the volume of the run that asks. */
export const SUBTASK_CALLER_MESSAGE = 'Only a running task starts a subtask';
/** A task that has a repository starts subtasks on that repository alone (R28). */
export const SUBTASK_REPO_MESSAGE = 'A task starts subtasks only on its own repository';
/** A repository task never creates a task (R26): the route refuses it whatever tools it was offered. */
export const TASK_CREATE_MESSAGE = 'A task with a repository starts subtasks, not tasks';

/** The body's fields, each well-formed, or null once a refusal is on `reply`. */
function subtaskFields(reply: FastifyReply, fields: Record<string, unknown>) {
    const command = validateCommandField(fields.command);
    if (!command.ok) return void bad(reply, ERROR_CODES.BAD_COMMAND, command.message);
    const repo = validateRepoField(fields.repo);
    if (!repo.ok) return void bad(reply, ERROR_CODES.BAD_REPO, repo.message);
    const executor = validateExecutorField(fields.executor);
    if (!executor.ok) return void bad(reply, ERROR_CODES.BAD_EXECUTOR, executor.message);
    const scope = validateExecutorScopeField(fields.executorScope);
    if (!scope.ok) return void bad(reply, ERROR_CODES.BAD_EXECUTOR_SCOPE, scope.message);
    const model = validateModelField(fields.model);
    if (!model.ok) return void bad(reply, ERROR_CODES.BAD_BODY, model.message);
    const subagent = subagentField(reply, fields.subagent);
    if (!subagent.ok) return;
    return {
        command: command.value,
        repo: repo.value,
        executor: executor.value,
        scope: scope.value,
        model: model.value,
        subagent: subagent.name,
    };
}

type Fields = NonNullable<ReturnType<typeof subtaskFields>>;

/**
 * What the subtask runs as: the caller's defaults (a failed read is the retryable 503, never "no defaults"), the
 * repository it may name (R28), and an executor and model the user may use. Null once a refusal is on `reply`.
 */
async function resolveSubtask(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply,
    caller: { store: Pick<SubtaskStore, 'subtaskDefaultsOf'>; task: TaskPrincipal; userId: string; fields: Fields }
) {
    const { store, task, userId, fields } = caller;
    const defaults = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'subtask defaults read failed'),
        async () => {
            const found = await store.subtaskDefaultsOf(task.jobId);
            if (found === null) throw new Error('the calling run was not found');
            return found;
        }
    );
    if (!defaults.ok) return null;
    const own = defaults.value;
    if (task.kind === 'task' && fields.repo !== null && fields.repo !== own.repo) {
        void bad(reply, ERROR_CODES.FORBIDDEN, SUBTASK_REPO_MESSAGE, HTTP_FORBIDDEN);
        return null;
    }
    // A task's subtask runs on its own repository; a coordinator's on none, or the one it names.
    const repo = task.kind === 'task' ? own.repo : fields.repo;
    const named = fields.executor !== null || own.executorScope === null;
    const selection = await launchableSelection(orgs, request, reply, {
        repos: repo === null ? [] : [repo],
        repo,
        baseBranch: null,
        executor: fields.executor ?? own.executor,
        scope: named ? fields.scope : (own.executorScope ?? fields.scope),
        skills: [],
        userId,
    });
    return selection ? { repo, selection, own } : null;
}

/**
 * `POST /api/jobs/subtasks`: a read-only run that reads the caller's volume. The body is `command`, and optionally
 * `repo` (a coordinator's read-only checkout; a task's own repository is the default and the only choice), `executor`,
 * `executorScope`, `model` and `subagent` (a name from `list_subagents`; its instructions go below `command`), each
 * defaulting to the caller's own. Never the agent, skills, workflow or title.
 */
export async function handleCreateSubtask(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const caller = callerOf(request);
    const task = caller?.task;
    const claim = callerClaimOf(request);
    if (!caller || !task || !claim) return bad(reply, ERROR_CODES.FORBIDDEN, SUBTASK_CALLER_MESSAGE, HTTP_FORBIDDEN);
    const store = await storeFor<keyof JobActionStore | keyof SubtaskStore>(orgs, request);
    if (!store) return noBoard(reply);
    const raw = body(request.body);
    const fields = subtaskFields(reply, raw);
    if (!fields) return reply;
    const idempotency = idempotencyOf(request, reply, 'create', { subtask: true, ...raw });
    if (!idempotency.ok) return reply;

    const resolved = await resolveSubtask(orgs, request, reply, { store, task, userId: caller.user.id, fields });
    if (!resolved) return reply;
    const { repo, selection, own } = resolved;
    // A repeat of a recorded request answers the first subtask before its subagent is read again: the file may be gone.
    if (fields.subagent !== null && idempotency.value) {
        const key = idempotency.value;
        const recorded = await guardKeyed(
            reply,
            (e) => request.log.error({ err: e }, 'subtask replay read failed'),
            () => store.recordedCreateOf(caller.user.id, claim, key)
        );
        if (!recorded.ok) return reply;
        if (recorded.value !== null) return sendQueued(reply, { id: recorded.value, replayed: true });
    }
    // A coordinator's checkout is the default branch; a task's subagents are read at its own base branch.
    const branch = task.kind === 'task' ? own.baseBranch : null;
    const asked = { name: fields.subagent, command: fields.command, repo, branch };
    const launch = await launchAsSubagent(orgs, request, reply, asked);
    if (!launch) return reply;

    const created = await guardKeyed(
        reply,
        (e) => request.log.error({ err: e }, 'subtask create failed'),
        () =>
            store.createSubtask(launch.command, caller.user.id, {
                repo,
                executor: selection.executor,
                executorScope: selection.scope,
                // The caller's model is the default only on the caller's own executor: another executor has its own default.
                agentModel: fields.model ?? (fields.executor === null ? own.agentModel : null),
                idempotency: idempotency.value,
                subagent: launch.subagent ?? undefined,
                callerClaim: claim,
            })
    );
    if (!created.ok) return reply;
    return sendLaunched(reply, created.value, launch.subagent);
}

/** The route of a subtask's start and the worker routes of its source (`sourceRoutes`). */
export function subtaskRoutes(app: FastifyInstance, orgs: OrgRegistry): void {
    app.post('/api/jobs/subtasks', { bodyLimit: BODY_LIMIT }, (request, reply) =>
        handleCreateSubtask(orgs, request, reply)
    );
    sourceRoutes(app, orgs);
}
