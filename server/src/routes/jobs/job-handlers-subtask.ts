import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerOf } from '../../auth/plugin.js';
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
import { HTTP_FORBIDDEN, noBoard } from './job-limits.js';
import { launchableSelection } from './launch-checks.js';
import { callerClaimOf } from './job-handlers-follow-up.js';

/** Said when a person, or a run with no claim, asks for a subtask: it reads the volume of the run that asks. */
export const SUBTASK_CALLER_MESSAGE = 'Only a running task starts a subtask';
/** A task that has a repository starts subtasks on that repository alone (R28). */
export const SUBTASK_REPO_MESSAGE = 'A task starts subtasks only on its own repository';
/** A repository task never creates a task (R26): the route refuses it whatever tools it was offered. */
export const TASK_CREATE_MESSAGE = 'A task with a repository starts subtasks, not tasks';

/**
 * `POST /api/jobs/subtasks`: a read-only run that reads the caller's volume. The body is `command`, and optionally
 * `repo` (a coordinator's read-only checkout; a task's own repository is the default and the only choice), `executor`,
 * `executorScope` and `model`, each defaulting to the caller's own. Never the agent, skills, workflow or title.
 */
export async function handleCreateSubtask(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const caller = callerOf(request);
    const task = caller?.task;
    if (!task) return bad(reply, ERROR_CODES.FORBIDDEN, SUBTASK_CALLER_MESSAGE, HTTP_FORBIDDEN);
    const store = await storeFor<keyof JobActionStore | keyof SubtaskStore>(orgs, request);
    if (!store) return noBoard(reply);
    const fields = body(request.body);
    const command = validateCommandField(fields.command);
    if (!command.ok) return bad(reply, ERROR_CODES.BAD_COMMAND, command.message);
    const repo = validateRepoField(fields.repo);
    if (!repo.ok) return bad(reply, ERROR_CODES.BAD_REPO, repo.message);
    const executor = validateExecutorField(fields.executor);
    if (!executor.ok) return bad(reply, ERROR_CODES.BAD_EXECUTOR, executor.message);
    const scope = validateExecutorScopeField(fields.executorScope);
    if (!scope.ok) return bad(reply, ERROR_CODES.BAD_EXECUTOR_SCOPE, scope.message);
    const model = validateModelField(fields.model);
    if (!model.ok) return bad(reply, ERROR_CODES.BAD_BODY, model.message);
    const idempotency = idempotencyOf(request, reply, 'create', {
        subtask: true,
        command: fields.command,
        repo: fields.repo,
        executor: fields.executor,
        executorScope: fields.executorScope,
        model: fields.model,
    });
    if (!idempotency.ok) return reply;

    // A read that fails is the retryable 503, never "the caller has no defaults".
    const defaults = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'subtask defaults read failed'),
        async () => {
            const found = await store.subtaskDefaultsOf(task.jobId);
            if (found === null) throw new Error('the calling run was not found');
            return found;
        }
    );
    if (!defaults.ok) return reply;
    const own = defaults.value;
    if (task.kind === 'task' && repo.value !== null && repo.value !== own.repo) {
        return bad(reply, ERROR_CODES.FORBIDDEN, SUBTASK_REPO_MESSAGE, HTTP_FORBIDDEN);
    }
    // A task's subtask runs on its own repository; a coordinator's on none, or the one it names.
    const subtaskRepo = task.kind === 'task' ? own.repo : repo.value;
    const named = executor.value !== null;
    const selection = await launchableSelection(orgs, request, reply, {
        repos: subtaskRepo === null ? [] : [subtaskRepo],
        repo: subtaskRepo,
        baseBranch: null,
        executor: executor.value ?? own.executor,
        scope: named || own.executorScope === null ? scope.value : own.executorScope,
        skills: [],
        userId: caller.user.id,
    });
    if (!selection) return reply;
    const claim = callerClaimOf(request);
    if (!claim) return bad(reply, ERROR_CODES.FORBIDDEN, SUBTASK_CALLER_MESSAGE, HTTP_FORBIDDEN);

    const created = await guardKeyed(
        reply,
        (e) => request.log.error({ err: e }, 'subtask create failed'),
        () =>
            store.createSubtask(command.value, caller.user.id, {
                repo: subtaskRepo,
                executor: selection.executor,
                executorScope: selection.scope,
                agentModel: model.value ?? own.agentModel,
                idempotency: idempotency.value,
                callerClaim: claim,
            })
    );
    if (!created.ok) return reply;
    return sendQueued(reply, created.value);
}
