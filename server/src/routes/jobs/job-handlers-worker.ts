import { ERROR_CODES } from '@factory-ai/core/contract';
import { interruptionOf } from './job-interruption-body.js';
import { withoutModelRoute } from './claim-model-route.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerOf } from '../../auth/plugin.js';
import type { Caller } from '../../auth/store.js';
import type { GitIdentity } from '../../github/git-identity.js';
import type { OrgRegistry } from '../../orgs.js';
import { launchableSelection } from './launch-checks.js';
import { launchTaskAsSubagent, sendLaunched } from './job-subagent.js';
import {
    type BoardScanner,
    type FairBoardScanner,
    boardsFor,
    everyBoard,
    storeFor,
    workflowsFor,
} from './job-context.js';
import { taskRefsOf } from './job-task-refs.js';
import { resolveLaunchWorkflow } from './job-workflow-resolution.js';
import { createIdempotencyOf, guardKeyed } from './job-idempotency.js';
import {
    type ResolvedWorkflow,
    validateBaseBranchField,
    validateCommandField,
    validateExecutorField,
    validateExecutorScopeField,
    validateModelField,
    validateRepoField,
    validateTitleField,
    validateSkillsField,
} from './job-field-validation.js';
import { validateGates } from './job-gate-validation.js';
import { bad, body } from '../helpers.js';
import { validateVerdict } from './job-verdict-body.js';
import { guard } from '../../error-handler.js';
import { refuseDelegationOff, resolveLeasedRoute, resolveClaimRoute, resolveJobRoute } from '../route-guards.js';
import { UUID } from '../../identifiers.js';
import type { ClaimPollOutcome } from '../../metrics.js';
import { markClaimed, markIdlePoll } from '../../board-span.js';
import {
    HTTP_CONFLICT,
    HTTP_FORBIDDEN,
    HTTP_NO_CONTENT,
    HTTP_OK,
    HTTP_UNAVAILABLE,
    LEASE_BATCH_MAX,
    LEASE_SECONDS_MAX,
    SUBTASK_ASKERS_MAX,
    OUTPUT_LIMIT,
    SESSION_ID,
    conclusionConflict,
    leaseSeconds,
    leaseLost,
    noBoard,
    notFoundJob,
    sessionEvidenceOf,
    runtimeVitals,
} from './job-limits.js';
import { callerClaimOf } from './job-handlers-follow-up.js';
import { callerDefaultsOf, ownRepositoryMessage } from './job-handlers-subtask.js';
import { sameRepo } from '../../identifiers.js';
import type { SubtaskStore } from '../../db/jobs/job-store-subtasks.js';
import type { JobActionStore } from '../../db/jobs/job-store-action-types.js';
import type { JobAdmissionStore } from '../../db/jobs/job-store-admission.js';
import type { JobClaimStore } from '../../db/jobs/job-store-claim.js';
import type { JobConclusionStore } from '../../db/jobs/job-store-conclusions.js';
import type { JobReadStore } from '../../db/jobs/job-store-reads.js';
import type { JobWorkerStore } from '../../db/jobs/job-store-worker.js';

/** The parent root a create records (188): the caller's own task when a task principal asks, else none. */
export function orchestratorRootOf(caller: Caller | null | undefined): string | null {
    return caller?.task?.rootJobId ?? null;
}

/**
 * The create's target by its shape alone: no repository (a repository-free task, which takes no baseBranch or
 * workflow), or a repository with a well-formed `baseBranch`. Undefined once a refusal — `400 BAD_BASE_BRANCH`,
 * or `400 BAD_WORKFLOW` for a workflow without a repo — has landed on `reply`.
 */
function targetShape(
    reply: FastifyReply,
    opts: { repo: string | null; rawBaseBranch: unknown; rawWorkflow: unknown }
): string | null | undefined {
    const branch = validateBaseBranchField(opts.rawBaseBranch);
    if (!branch.ok) return void bad(reply, ERROR_CODES.BAD_BASE_BRANCH, branch.message);
    if (opts.repo !== null) return branch.value;
    if (branch.value !== null) return void bad(reply, ERROR_CODES.BAD_BASE_BRANCH, 'baseBranch requires a repo');
    // Every shipped workflow publishes a pull request, so a repository-free create names none.
    if (opts.rawWorkflow !== undefined && opts.rawWorkflow !== null) {
        bad(reply, ERROR_CODES.BAD_WORKFLOW, 'a workflow needs a repository: name repo, or omit workflow');
        return undefined;
    }
    return null;
}

/**
 * The create's shape-checked simple fields (title, repo, executor and its scope, the chosen model), each refused
 * with its own code; null once a 400 has landed on `reply`. The title and the model are null when none was given.
 */
function checkedFields(reply: FastifyReply, fields: Record<string, unknown>) {
    const title = validateTitleField(fields.title);
    if (!title.ok) return void bad(reply, ERROR_CODES.BAD_TITLE, title.message);
    const repo = validateRepoField(fields.repo);
    if (!repo.ok) return void bad(reply, ERROR_CODES.BAD_REPO, repo.message);
    const executor = validateExecutorField(fields.executor);
    if (!executor.ok) return void bad(reply, ERROR_CODES.BAD_EXECUTOR, executor.message);
    const scope = validateExecutorScopeField(fields.executorScope);
    if (!scope.ok) return void bad(reply, ERROR_CODES.BAD_EXECUTOR_SCOPE, scope.message);
    const model = validateModelField(fields.model);
    if (!model.ok) return void bad(reply, ERROR_CODES.BAD_BODY, model.message);
    return {
        title: title.value,
        repo: repo.value,
        executor: executor.value,
        executorScope: scope.value,
        model: model.value,
    };
}

/**
 * The repository a create runs on. A person or a coordinator: the one named, or none. A task with a repository (R26):
 * only its own, and it must be named, so the new task is never a coordinator that reaches any repository; the root's
 * spelling is the one stored. Undefined once a refusal (403, or the 503 of an unconfirmed read) is on `reply`.
 */
async function ownRepositoryOf(
    request: FastifyRequest,
    reply: FastifyReply,
    store: Pick<SubtaskStore, 'subtaskDefaultsOf'>,
    named: string | null
): Promise<string | null | undefined> {
    const task = callerOf(request)?.task;
    if (task?.kind !== 'task') return named;
    const own = await callerDefaultsOf(request, reply, store, task);
    if (own === null) return undefined;
    if (named === null || !sameRepo(named, own.repo!)) {
        await bad(reply, ERROR_CODES.FORBIDDEN, ownRepositoryMessage(own.repo!), HTTP_FORBIDDEN);
        return undefined;
    }
    return own.repo;
}

/** The create's checked fields, with the repository a task caller is held to; null once a refusal is on `reply`. */
async function createFields(
    request: FastifyRequest,
    reply: FastifyReply,
    store: Pick<SubtaskStore, 'subtaskDefaultsOf'>,
    fields: Record<string, unknown>
) {
    const simple = checkedFields(reply, fields);
    if (!simple) return null;
    const repo = await ownRepositoryOf(request, reply, store, simple.repo);
    return repo === undefined ? null : { ...simple, repo };
}

/**
 * Parameters are workflow-bound: sent beside an objective-mode task they are a client bug — refused, never silently
 * dropped. A named workflow already validated `workflowParams` against its own definition's declarations.
 */
function refuseOrphanParams(reply: FastifyReply, params: unknown, workflow: ResolvedWorkflow | null): boolean {
    if (workflow !== null || params === undefined || params === null) return false;
    bad(reply, ERROR_CODES.BAD_WORKFLOW_PARAMS, 'workflowParams requires a resolved workflow');
    return true;
}

export async function handleCreateJob(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    // A task caller is judged by the delegation setting (R51); a repository task also by its own repository below (R26).
    if (await refuseDelegationOff(request, reply)) return reply;
    const store = await storeFor<keyof JobActionStore | keyof SubtaskStore>(orgs, request);
    if (!store) return noBoard(reply);
    const fields = body(request.body);
    const commandResult = validateCommandField(fields.command);
    if (!commandResult.ok) return bad(reply, ERROR_CODES.BAD_COMMAND, commandResult.message);
    // The command the task runs: the member's line verbatim — or, when a workflow resolves, the
    // interpolated ENTRY prompt built below.
    let command = commandResult.value;

    const simple = await createFields(request, reply, store, fields);
    if (!simple) return reply;
    const { title, repo } = simple;
    const skillsField = validateSkillsField(fields.skills);
    if (!skillsField.ok) return bad(reply, ERROR_CODES.BAD_SKILLS, skillsField.message);
    const skills = skillsField.value;
    // What the create asks for, as the client spelled it: the key's fingerprint, so the same key
    // with a changed body is refused rather than replayed.
    const idempotency = createIdempotencyOf(request, reply, fields);
    if (!idempotency.ok) return reply;

    // Read off the authenticated request, never off the body: a client-supplied author is
    // impersonation. Null only when the app was built with no auth store at all, which is the
    // route tests' configuration rather than a deployment's.
    const createdBy = callerOf(request)?.user.id ?? null;
    const orchestratorRootJobId = orchestratorRootOf(callerOf(request));

    /*
     * The workflow the task walks (issue #543's launch contract): an explicit `workflow` name
     * resolves the caller's visible scopes and freezes its snapshot onto the root row; an omitted
     * one is objective mode — nothing resolves and the raw command is the job.
     */
    const workflowsStore = await workflowsFor(orgs, request);
    const baseBranch = targetShape(reply, { repo, rawBaseBranch: fields.baseBranch, rawWorkflow: fields.workflow });
    if (baseBranch === undefined) return reply;
    const selection = await launchableSelection(orgs, request, reply, {
        repos: repo === null ? [] : [repo],
        repo,
        baseBranch,
        executor: simple.executor,
        scope: simple.executorScope,
        skills,
        userId: createdBy,
    });
    if (!selection) return reply;
    const { executor, scope: executorScope } = selection;
    const resolved = await resolveLaunchWorkflow(request, reply, {
        workflowsStore,
        fields,
        repo,
        createdBy,
        command,
    });
    if (resolved.handled) return reply;
    const workflow: ResolvedWorkflow | null = resolved.workflow;
    command = resolved.command;
    if (refuseOrphanParams(reply, fields.workflowParams, workflow)) return reply;

    const launch = await launchTaskAsSubagent(orgs, request, reply, {
        value: fields.subagent,
        command,
        repo,
        branch: baseBranch,
        workflow: workflow !== null,
        keyed: { store, claim: callerClaimOf(request), idempotency: idempotency.value },
    });
    if (!launch) return reply;

    const refs = taskRefsOf(reply, fields);
    if (!refs) return reply;

    const created = await guardKeyed(
        reply,
        (e) => request.log.error({ err: e }, 'job create failed'),
        () =>
            store.create(launch.command, createdBy, {
                repo,
                executor,
                executorScope,
                // A chosen model overrides the profile's `config.model`.
                ...(simple.model !== null ? { agentModel: simple.model } : {}),
                skills,
                baseBranch,
                title,
                ...refs,
                subagent: launch.subagent ?? undefined,
                ...(workflow ? { workflow } : {}),
                idempotency: idempotency.value,
                ...(orchestratorRootJobId !== null ? { orchestratorRootJobId } : {}),
                callerClaim: callerClaimOf(request),
            })
    );
    if (!created.ok) return reply;
    return sendLaunched(reply, created.value, launch.subagent);
}

export async function handleClaimJob(
    claiming: {
        orgs: OrgRegistry;
        firstJobClaim: FairBoardScanner;
        claimPoll?: (outcome: ClaimPollOutcome) => void;
        gitIdentity?: () => Promise<GitIdentity>;
    },
    request: FastifyRequest,
    reply: FastifyReply
) {
    const { orgs, firstJobClaim, claimPoll, gitIdentity } = claiming;
    const claimRoute = await resolveClaimRoute<keyof (JobClaimStore & JobAdmissionStore)>(orgs, request, reply);
    if (!claimRoute) return reply;
    const { boards, worker, lease, readOnlyRuns, subtasks } = claimRoute;

    const claimFailed = (e: Error) => request.log.error({ err: e }, 'job claim failed');
    const claim = await guard(reply, claimFailed, () =>
        firstJobClaim(boards, claimFailed, (board, options) =>
            board.claim(worker, lease, { ...options, readOnlyRuns, subtasks })
        )
    );
    if (!claim.ok) {
        claimPoll?.('error');
        return reply;
    }
    // 204, not 200 with a null: an idle poll is the common case and it should not have to be
    // parsed to be recognised.
    if (claim.value === null) {
        claimPoll?.('idle');
        markIdlePoll();
        return reply.code(HTTP_NO_CONTENT).send();
    }
    claimPoll?.('claimed');
    markClaimed(claim.value);
    // The identity never rejects (it answers the fallback on any failure), so a claim is never held for GitHub.
    const routed = withoutModelRoute(claim.value);
    return reply.code(HTTP_OK).send(gitIdentity ? { ...routed, gitIdentity: await gitIdentity() } : routed);
}

/**
 * A full driver's claim (212): only the subtasks of the runs it holds, which use their asker's slot. A board that has
 * no such route answers 404 and the driver goes on; this one never offers an ordinary run. It skips the demand reads of
 * the fair scan, so a poll of an organization with nothing to offer is one statement.
 */
export async function handleClaimSubtask(
    claiming: {
        orgs: OrgRegistry;
        firstSubtaskClaim: BoardScanner;
        claimPoll?: (outcome: ClaimPollOutcome) => void;
        gitIdentity?: () => Promise<GitIdentity>;
    },
    request: FastifyRequest,
    reply: FastifyReply
) {
    const { orgs, firstSubtaskClaim, claimPoll, gitIdentity } = claiming;
    const claimRoute = await resolveClaimRoute<keyof JobClaimStore>(orgs, request, reply);
    if (!claimRoute) return reply;
    const { boards, worker, lease, readOnlyRuns, subtasks } = claimRoute;
    const { askers } = body(request.body);
    if (
        !Array.isArray(askers) ||
        askers.length < 1 ||
        askers.length > SUBTASK_ASKERS_MAX ||
        askers.some((id) => typeof id !== 'string' || !UUID.test(id))
    ) {
        return bad(reply, ERROR_CODES.BAD_ID, `askers must be 1..${SUBTASK_ASKERS_MAX} uuids`);
    }
    const claimFailed = (e: Error) => request.log.error({ err: e }, 'subtask claim failed');
    const claim = await guard(reply, claimFailed, () =>
        firstSubtaskClaim(boards, claimFailed, (board, options) =>
            board.claim(worker, lease, { ...options, readOnlyRuns, subtasks, askers: askers as string[] })
        )
    );
    if (!claim.ok) {
        claimPoll?.('error');
        return reply;
    }
    if (claim.value === null) {
        claimPoll?.('idle');
        markIdlePoll();
        return reply.code(HTTP_NO_CONTENT).send();
    }
    claimPoll?.('claimed');
    markClaimed(claim.value);
    // The identity every claim carries, never rejecting: a subtask publishes nothing, but its answer is the claim's shape.
    const routed = withoutModelRoute(claim.value);
    return reply.code(HTTP_OK).send(gitIdentity ? { ...routed, gitIdentity: await gitIdentity() } : routed);
}

export async function handleHeartbeat(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<keyof JobWorkerStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id } = route;

    const { leaseToken, leaseSeconds: requested } = body(request.body);
    if (typeof leaseToken !== 'string' || !UUID.test(leaseToken)) {
        return bad(reply, ERROR_CODES.BAD_TOKEN, 'leaseToken must be a uuid');
    }
    const lease = leaseSeconds(requested);
    if (lease === null) {
        return bad(reply, ERROR_CODES.BAD_LEASE, `leaseSeconds must be an integer 1..${LEASE_SECONDS_MAX}`);
    }

    const beat = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job heartbeat failed'),
        () => store.heartbeat(id, leaseToken, lease)
    );
    if (!beat.ok) return reply;
    if (beat.value.result === 'missing') return notFoundJob(reply);
    // The board cannot stop a worker, only refuse it. A 409 here means this container is running
    // a job that belongs to someone else now, and it must terminate itself.
    if (beat.value.result === 'lost') return leaseLost(reply);
    // `cancelRequested` is the stop channel: the user's /stop stamped the row, and this is the
    // worker reading that it must park. False on every ordinary beat. `answeredQuestions` is the
    // answer channel (050): always present, `[]` when nothing is answered.
    return reply.code(HTTP_OK).send({
        leaseExpiresAt: beat.value.leaseExpiresAt,
        cancelRequested: beat.value.cancelRequested,
        answeredQuestions: beat.value.answeredQuestions,
        requirementWait: beat.value.requirementWait,
        // Why the board asks the stop on its own (`wall-time`); null for a member's stop.
        stopCause: beat.value.stopCause,
        // `org-suspended`: hand the attempt back as a resumable interruption (`orgSuspended`); null otherwise.
        release: beat.value.release,
    });
}

// Reported separately from the completion, and not folded into the claim: the driver mints the
// session id at spawn time, and a run that is still going is exactly when a reader wants to open
// it.
export async function handleSession(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<keyof JobWorkerStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id } = route;

    const { leaseToken, sessionId, agent, observed, environment: reported } = body(request.body);
    if (typeof leaseToken !== 'string' || !UUID.test(leaseToken)) {
        return bad(reply, ERROR_CODES.BAD_TOKEN, 'leaseToken must be a uuid');
    }
    // An explicit null clears the session: a refused start's minted id never ran.
    if (sessionId !== null && (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId))) {
        return bad(reply, ERROR_CODES.BAD_SESSION_ID, 'sessionId must be a short opaque token');
    }

    const evidence = sessionEvidenceOf(agent, observed, reported);
    if (typeof evidence === 'string') return bad(reply, ERROR_CODES.BAD_BODY, evidence);

    const result = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job session failed'),
        () => store.session(id, leaseToken, sessionId, evidence)
    );
    if (!result.ok) return reply;
    if (result.value === 'missing') return notFoundJob(reply);
    if (result.value === 'lost') return leaseLost(reply);
    return reply.code(HTTP_OK).send({ id, sessionId });
}

// A rolling tail of the running attempt's output, so the dashboard shows the work while it
// happens. Separate from complete because the run has not ended — there is no verdict here, and
// the final complete report overwrites whatever this last stored. The driver owns the window:
// this stores the tail it is sent, replacing the previous one, truncated by the same rule
// complete applies. An optional `runtime` object rides beside the tail — the driver's latest
// sample of the runner container's CPU/memory plus the agent's current activity line, the
// dashboard's "is it stuck or working" answer. Absent (or null) means no fresh sample: the last
// stored one stays. Replaced, never appended, like the tail.
export async function handleOutput(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<keyof JobWorkerStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id } = route;

    const { leaseToken, output, runtime } = body(request.body);
    if (typeof leaseToken !== 'string' || !UUID.test(leaseToken)) {
        return bad(reply, ERROR_CODES.BAD_TOKEN, 'leaseToken must be a uuid');
    }
    if (typeof output !== 'string') {
        return bad(reply, ERROR_CODES.BAD_OUTPUT, 'output must be a string');
    }
    const vitals = runtimeVitals(runtime);
    if (typeof vitals === 'string') return bad(reply, ERROR_CODES.BAD_RUNTIME, vitals);

    const result = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job output failed'),
        () => store.progress(id, leaseToken, output.slice(0, OUTPUT_LIMIT), vitals)
    );
    if (!result.ok) return reply;
    if (result.value === 'missing') return notFoundJob(reply);
    if (result.value === 'lost') return leaseLost(reply);
    return reply.code(HTTP_OK).send({ id });
}

// The verification gates a job's checkout declares, executed by the driver in the declared
// environment image. Separate from /output because the run has not ended and there is no verdict
// here; the report REPLACES the stored list, which is what makes the UI's "current/last ran only"
// honest rather than a truncation somebody has to remember.
export async function handleGates(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<keyof JobWorkerStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id } = route;

    const { leaseToken, gates } = body(request.body);
    if (typeof leaseToken !== 'string' || !UUID.test(leaseToken)) {
        return bad(reply, ERROR_CODES.BAD_TOKEN, 'leaseToken must be a uuid');
    }
    const parsed = validateGates(gates);
    if (!parsed.ok) return bad(reply, ERROR_CODES.BAD_GATES, parsed.message);

    const result = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job gates failed'),
        () => store.gates(id, leaseToken, parsed.value)
    );
    if (!result.ok) return reply;
    if (result.value === 'missing') return notFoundJob(reply);
    if (result.value === 'lost') return leaseLost(reply);
    return reply.code(HTTP_OK).send({ id });
}

// Ending a running job's attempt. Separate from complete because there is no worker outcome
// here: an exit code would have to be invented, and inventing one makes a user's stop
// indistinguishable from a run that ended on its own. The row lands `stopped` — the park is the
// user's stop landing — and the answer carries the status.
export async function handleSuspend(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<keyof JobActionStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id } = route;

    const { leaseToken } = body(request.body);
    if (typeof leaseToken !== 'string' || !UUID.test(leaseToken)) {
        return bad(reply, ERROR_CODES.BAD_TOKEN, 'leaseToken must be a uuid');
    }

    const result = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job suspend failed'),
        () => store.suspend(id, leaseToken)
    );
    if (!result.ok) return reply;
    if (result.value.result === 'missing') return notFoundJob(reply);
    if (result.value.result === 'lost') return leaseLost(reply);
    if (result.value.result === 'conflict') return conclusionConflict(reply);
    return reply.code(HTTP_OK).send({ id, status: result.value.status });
}

// The attempt's final envelope, staged under its lease before its verdict and its teardown (issue
// #821): the very body complete takes, parsed by the same validation so the staged fingerprint is
// the receipt's, with the lease renewed by `leaseSeconds`. The board commits it should the lease
// expire before the complete lands; a different one under the lease is a 409 of its own.
export async function handleConclusion(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveLeasedRoute<keyof JobConclusionStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id, fields, leaseToken } = route;
    const lease = leaseSeconds(fields.leaseSeconds);
    if (lease === null) {
        return bad(reply, ERROR_CODES.BAD_LEASE, `leaseSeconds must be an integer 1..${LEASE_SECONDS_MAX}`);
    }
    const parsed = validateVerdict(fields);
    if (!parsed.ok) return bad(reply, parsed.code, parsed.message);

    const result = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job conclusion failed'),
        () => store.stageConclusion(id, leaseToken, parsed.value, lease)
    );
    if (!result.ok) return reply;
    if (result.value.result === 'missing') return notFoundJob(reply);
    if (result.value.result === 'lost') return leaseLost(reply);
    if (result.value.result === 'conflict') return conclusionConflict(reply);
    return reply.code(HTTP_OK).send({ id, status: parsed.value.status });
}

// An attempt the infrastructure interrupted: handed back claimable at once with its
// attempt refunded (`release`), or recorded by the claim that adopted it. Lease-guarded; a spent
// interruption budget is a 409 of its own, and the driver then treats the attempt as before.
export async function handleInterrupt(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveLeasedRoute<keyof JobActionStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id, fields, leaseToken } = route;
    const interruption = interruptionOf(fields);
    if (typeof interruption === 'string') return bad(reply, ERROR_CODES.BAD_BODY, interruption);

    const result = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job interrupt failed'),
        () => store.interrupt(id, leaseToken, interruption)
    );
    if (!result.ok) return reply;
    if (result.value.result === 'missing') return notFoundJob(reply);
    if (result.value.result === 'lost') return leaseLost(reply);
    if (result.value.result === 'conflict') return conclusionConflict(reply);
    if (result.value.result === 'exhausted') {
        return bad(
            reply,
            ERROR_CODES.INTERRUPTIONS_EXHAUSTED,
            'this job has spent its interruption budget',
            HTTP_CONFLICT
        );
    }
    return reply.code(HTTP_OK).send({ id, status: result.value.status });
}

/*
 * The orphan reaper's one board route: a batched "what does the board think of these
 * job ids" — each known id's status and CURRENT lease, absent for the ids it does not know. The
 * shared secret authenticates the driver, not an org, so like the claim this is offered every
 * org's board and the answers merge by id; uuids cannot collide across orgs. Unlike every other
 * worker route there is NO lease guard — the reaper holds no lease, and that is the whole point —
 * and it is read-only: it answers facts a terminal row's reader could already see.
 *
 * The strictness is the driver's safety: ANY board failing ⇒ 503, so a sweep is never decided by
 * a partial answer — "absent means unknown" is only true when every board that could know the id
 * actually answered.
 *
 * A credential scoped to some organizations is asked across EVERY org's board too, and refused 403
 * when a named id belongs to an org it does not serve: such an id is not absent, only not this
 * credential's, and answering it as absent would hand the reaper a sweep verdict over another
 * org's runner. The driver reads the 403 as "the board cannot answer" and leaves the batch alone.
 */
export async function handleLeases(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const worker = request.auth?.kind === 'worker' && request.auth.orgId === null ? request.auth : null;
    let boards: { orgId: string | null; board: Pick<JobReadStore, 'leases'> }[];
    if (worker) {
        const every = await everyBoard<keyof JobReadStore>(orgs);
        if (!every.boards.length) return noBoard(reply);
        // Fail closed on the every-org worker path: everyBoard DROPS an org whose runtime failed to
        // build, and every id of a dropped board would read as "unknown to the board" — a reap
        // verdict. Answering from a partial registry is the one thing this route must never do, so a
        // registry that cannot fully answer is a 503, exactly like a board that throws. The org-less
        // shape is the worker-credential path only; `none` mode falls through to the caller's own org —
        // one board IS the whole registry there, whatever foreign org rows a shared database holds.
        if (every.listed !== every.boards.length) {
            return bad(reply, ERROR_CODES.UNAVAILABLE, 'Not every organization board answered', HTTP_UNAVAILABLE);
        }
        boards = every.boards;
    } else {
        boards = (await boardsFor<keyof JobReadStore>(orgs, request)).map((board) => ({ orgId: null, board }));
        if (!boards.length) return noBoard(reply);
    }

    const { ids, threads } = body(request.body);
    if (
        !Array.isArray(ids) ||
        ids.length < 1 ||
        ids.length > LEASE_BATCH_MAX ||
        ids.some((id) => typeof id !== 'string' || !UUID.test(id))
    ) {
        return bad(reply, ERROR_CODES.BAD_ID, `ids must be 1..${LEASE_BATCH_MAX} uuids`);
    }

    const answered = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job lease lookup failed'),
        () => Promise.all(boards.map(({ board }) => board.leases(ids as string[], threads === true)))
    );
    if (!answered.ok) return reply;
    const reach = worker?.orgs;
    if (reach && boards.some(({ orgId }, i) => orgId && !reach.includes(orgId) && answered.value[i]!.length)) {
        return bad(
            reply,
            ERROR_CODES.FORBIDDEN,
            'Some of these jobs belong to an organization this driver credential does not serve',
            HTTP_FORBIDDEN
        );
    }
    const jobs = [...new Map(answered.value.flat().map((row) => [row.id, row])).values()];
    return reply.code(HTTP_OK).send({ jobs });
}
