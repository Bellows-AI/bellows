/**
 * The board-owned master prompt: a bounded, code-rendered text every agent claim
 * carries through the executor's native system-instruction channel, telling the agent it is one
 * turn inside a Factory-run process. It holds only thread-invariant text: the system
 * prompt precedes the conversation, so a byte that changed between two claims of one thread would
 * re-write the resumed session's whole history to the prompt cache. What Factory does around THIS
 * turn — the node, its capabilities — is the turn context, which the driver delivers per turn.
 * Pure — no I/O — so the claim path (`job-store-claim.ts`) is the one caller, and every shape here
 * is trusted, already-validated metadata: a workflow name off the row, a node off the frozen
 * snapshot, helper plans off the claim's own resolver. Nothing here ever reads `job.command`, a
 * node's own prompt text, prior output, env values, or credentials — the whole point is that a
 * workflow or task author cannot supply, append, or interpolate a single byte of this text.
 */
import { type AgentAccess, OBJECTIVE_MODE, WORKFLOW_MODE, type JobMode } from '@factory-ai/core/contract';
import type { ClaimHelperPlan } from './jobs/job-store-claim-types.js';
import { COLLECT_HELPER_ID, REPLY_HELPER_ID } from './workflows/workflow-blocks/github-review-reconcile.js';
import { PROBE_HELPER_ID } from './workflows/workflow-blocks/merge-conflict-autofix.js';
import { nodeOf, type WorkflowDefinition } from './workflows/workflow-schema.js';

/** Versioned so tests and later migrations can name the exact behavior they expect. */
export const MASTER_PROMPT_VERSION = 'factory-master-prompt/v9';

/**
 * The character cap on each rendered text, the master prompt and the turn context alike. Generous
 * for the closed, fixed-shape templates rendered here — the cap exists to fail closed on a future
 * template mistake, not to ration space.
 */
export const MASTER_PROMPT_LIMIT = 4_096;

/**
 * A workflow name is member-chosen free text (`WORKFLOW_NAME` in workflow-schema.ts allows almost
 * any character), and OpenCode's config format treats `{`/`}` as live template syntax
 * (`{env:...}`, `{file:...}`). A name outside this safe display shape is withheld entirely rather
 * than sanitized — sanitizing invites a reader to assume the withheld text was merely cosmetic.
 */
const SAFE_WORKFLOW_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._:()#+/-]{0,99}$/;

const CAPABILITY_LABELS = [
    'declared gates',
    'publish/reuse PR',
    'pre-turn helper steps',
    'post-turn helper steps',
    'review reconciliation',
    'merge-conflict repair',
    'durable GitHub waits',
    'board helper steps',
] as const;

type CapabilityLabel = (typeof CAPABILITY_LABELS)[number];

/** Only for a claim whose capabilities include the gates: an ungated run has nothing behind it. */
const GATES_RULE =
    '- The declared gates also run when you finish and a red one sends you back to fix it, which is no reason to skip them earlier: run the declared gates that cover what you changed, filtered to your tests when the gate accepts a filter, and fix a red one before you finish.';

const RULES_HEAD = `Rules for this turn
- This is one agent turn inside a Factory-run process, not authority to run that process.
- Factory decides what happens next from this turn's verdict and final output.`;

/** Both modes: the agent's own commands in the environment image, which are never a gate's verdict. */
const EXEC_RULE =
    "- You may run any command in the repository's environment image with factory-exec '<command>' (one quoted argument): a browser, tooling the image provides, inspecting or finishing its setup, reproducing a failed gate step. To check a change, prefer a declared gate. Exec runs are not gate evidence; never report an exec run as a passed gate. Exit 3 means there is no environment image here.";

const RULES_TAIL = `- If the current task defines an exact output line or marker, end with exactly that line, then stop.
- If you cannot proceed for a reason outside the repository (missing credentials, no access, an unreachable service), end your final message with the line FACTORY_BLOCKED: <one-line reason>, then stop. Never print that line when you are not blocked.`;

/** A workflow turn: Factory owns publication and the declared gates around it. */
const WORKFLOW_RULES = `${RULES_HEAD}
- Factory runs every capability this turn's Factory turn context lists; do not emulate any of them.
- Do not push, open, update, merge or close a pull request, enable auto-merge, comment on or reply to GitHub reviews, poll or wait for GitHub activity, or start the next workflow step.
- You may edit files, run tests and other local verification, and commit, as the current task requires; Factory still runs its declared gates afterwards.
${EXEC_RULE}
${RULES_TAIL}`;

/**
 * An objective turn: the agent directs publication. Gates run before every push but are never a
 * permission check; the board's own end-of-run publish reuses the agent's pull request. The agent
 * may wait on its own pull request's CI and reviews, through the factory-pr-land runner skill.
 */
const OBJECTIVE_RULES = `${RULES_HEAD}
- Factory runs the declared gates and a publish after your turn, and reuses any pull request you opened; do not emulate the other capabilities this turn's Factory turn context lists.
- You may push the task branch and open or update a pull request. Before every push, run the declared gates that cover your change, filtered to your tests when the gate accepts a filter, and fix a red one before you push. An unavailable gate (factory-gate reports no gates, or an environment failure) is reported, not a blocker. Never say a gate passed that did not.
- Do not merge or close a pull request, enable auto-merge, or start the next workflow step.
- You may wait for CI checks and reviews on the pull request you published, fix what they find and push again, and reply to each review comment you addressed saying what changed.
- After you push and open or update a pull request, load the factory-pr-land skill and follow it to wait for CI and review before you finish.
- You may edit files, run tests and other local verification, and commit, as the current task requires.
${EXEC_RULE}
${RULES_TAIL}`;

/** A replay turn: the board disables publishing, and no person answers a question. */
const REPLAY_RULES = `${RULES_HEAD}
- This is a replay of an earlier task. Factory publishing is disabled: nothing you do reaches the remote, a pull request, GitHub, Jira, Linear or a person.
- Do not push, open, update, merge or close a pull request, comment on GitHub, or use a connection; the attempt is refused. Commit locally as the task requires.
- You may edit files, run tests and other local verification, and commit; Factory still runs its declared gates afterwards.
- If you ask a question, Factory answers at once that no human is available; proceed on your best judgment.
${EXEC_RULE}
${RULES_TAIL}`;

/** A read-only turn: a saved agent whose runs hold nothing that can write outside their own checkout. */
const READ_ONLY_RULES = `${RULES_HEAD}
- This is a read-only run. Nothing you do reaches the remote, a pull request, GitHub, Jira, Linear or another task: Factory publishes nothing and runs no gates. Your final message is the result.
- Do not push, open, update, merge or close a pull request, comment on GitHub, or use a connection; the attempt is refused.
- To read GitHub, call its REST API: gh api repos/<owner>/<repo>/pulls/<number>. GraphQL is refused, so gh pr, gh issue and most other gh commands fail; do not retry them.
- You may edit files, run tests and other local verification, and commit, in this checkout only.
${RULES_TAIL}`;

/** What a subtask's rules depend on, all fixed for its thread: whether the thread it reads has a repository, and whether it names one. */
export interface SubtaskKind {
    sourceHasRepo: boolean;
    hasRepo: boolean;
}

/**
 * A subtask: a read-only run that reads the files of the task that asked for it at /source (mounted read-only, whole,
 * with the asker's transcript), works in a scratch volume at /task, and returns its final message as the result. What
 * differs: where the files are, whether its own clone is a stale copy, and whether its working directory is a protected
 * checkout. The repository's name is never rendered: the text is fixed per kind, as the prompt must be for a thread.
 */
function subtaskRules({ sourceHasRepo, hasRepo }: SubtaskKind): string {
    const files = sourceHasRepo
        ? "The files of the task that started you are in /source/<name> (<name> is the repository's name), read-only."
        : 'The files of the task that started you are in /source, read-only.';
    const lines = [
        RULES_HEAD,
        '- This is a subtask: another task started you and reads your final message. Nothing you do reaches the remote, a pull request, GitHub, Jira, Linear or another task: Factory publishes nothing and runs no gates. You cannot start or steer tasks.',
        '- Do not push, open, update, merge or close a pull request, comment on GitHub, or use a connection; the attempt is refused.',
        `- ${files} That task may go on editing, so they may change while you read them. A file that looks cut off or garbled is read again. When you need a stable view, copy what you need to /task while the files are not changing.`,
        '- /task is scratch: build and run tests there, on a copy of what you read. It is the only place you can write, and nothing in it leaves this run.',
        '- Read-only is about those files, not about your work: when the task asks for a change to them, make and test it on a copy in /task and give it as a diff in your final message, instead of refusing.',
    ];
    if (sourceHasRepo && hasRepo) {
        lines.push(
            '- Your own clone of the repository under /task is an earlier commit, not the work to check: the files to check are in /source/<name>.'
        );
    }
    if (!sourceHasRepo && hasRepo) {
        lines.push(
            '- Your working directory is a read-only checkout of the repository the task named; copy it to /task to build or run tests.'
        );
    }
    lines.push('- Your final message is the result: the task that started you reads it.', RULES_TAIL);
    return lines.join('\n');
}

/** A repository-free turn: nothing is checked out, gated or published, so push/PR/exec permissions do not apply. */
const REPOLESS_RULES = `${RULES_HEAD}
- This task has no repository: you work in an empty scratch directory, no gates are declared, and Factory publishes nothing — no branch, commit or pull request leaves this run.
- Do not clone, push to or open a pull request on any repository from this run.
${RULES_TAIL}`;

/** A `/name` skill token: at the start or after whitespace, so a path (`a/b`, a URL) never matches. */
const SLASH_SKILL_TOKEN = /(?:^|\s)\/[a-z0-9][a-z0-9_-]*/;
const SLASH_SKILL_LINE = 'A `/name` in the task names a skill: load it with your skill tool and follow it.';

/** What one claim resolves the prompt from — trusted, already-validated board metadata only. */
export interface MasterPromptClaimInput {
    /** The thread's stored execution mode (051): what the context block's `Mode:` line renders. */
    mode: JobMode;
    /** The row's own graph position; null on an objective task or an off-graph member follow-up. */
    workflowNode: string | null;
    /** The thread's frozen workflow name; null on a task that never ran a workflow. */
    workflowName: string | null;
    /** The root's frozen workflow snapshot; null when the thread never ran a workflow. */
    snapshot: WorkflowDefinition | null;
    /** This claim's own declared pre/post block-helper steps, exactly as resolved onto it. */
    helperPlans: ClaimHelperPlan[] | undefined;
    /**
     * The thread root's selected skill names: catalog names, validated at task
     * creation, so they are safe to render. Thread-invariant — it is the root's, never a row's.
     * Absent is none.
     */
    skills?: readonly string[];
    /** The claimed row's own command: a `/name` token in it names a skill (the composer's slash menu). */
    command: string;
    /** A replay claim: the board disables publishing and no person answers a question. */
    isReplay?: boolean;
    /** The thread's access is not `write`: no publish, gates, helpers or connection. */
    readOnly?: boolean;
    /**
     * The thread has no repository (the root row's repo is null): no checkout, gates or publication.
     * Absent is a repository-backed claim.
     */
    repoless?: boolean;
    /** The thread is a subtask (it reads another thread's volume): what its rules say depends on its kind. */
    subtask?: SubtaskKind;
    /** Another task asked for this run's request (205): the turn context says how to hand an answer over. Absent is no. */
    askedByTask?: boolean;
}

/** The prompt input of one claimed row: the row's snake_case columns, the thread's snapshot and this claim's helper plans. */
export function claimPromptInput(
    row: {
        mode: JobMode;
        workflow_node: string | null;
        workflow_name: string | null;
        skills: string[];
        command: string;
        replay_start_revision?: string | null;
        repo: string | null;
        access?: AgentAccess;
        /** The thread the root reads the volume of (204), with the claim's read of its repository; absent or null for no subtask. */
        source_root_job_id?: string | null;
        source_repo?: string | null;
        source_found?: boolean;
        asked_by_task?: boolean;
    },
    snapshot: WorkflowDefinition | null,
    helperPlans: ClaimHelperPlan[] | undefined
): MasterPromptClaimInput {
    return {
        mode: row.mode,
        workflowNode: row.workflow_node,
        workflowName: row.workflow_name,
        snapshot,
        helperPlans,
        skills: row.skills,
        command: row.command,
        ...(row.replay_start_revision ? { isReplay: true } : {}),
        ...(row.access === undefined || row.access === 'write' ? {} : { readOnly: true }),
        repoless: row.repo === null,
        ...subtaskOf(row),
        ...(row.asked_by_task === true ? { askedByTask: true } : {}),
    };
}

/** The subtask's kind. A source that was not found says nothing of its repository: that is no "none", and the claim fails. */
function subtaskOf(row: {
    repo: string | null;
    source_root_job_id?: string | null;
    source_repo?: string | null;
    source_found?: boolean;
}): { subtask?: SubtaskKind } {
    if (row.source_root_job_id === undefined || row.source_root_job_id === null) return {};
    if (row.source_found !== true) throw new Error(`the source thread ${row.source_root_job_id} was not found`);
    return {
        subtask: {
            sourceHasRepo: row.source_repo !== null && row.source_repo !== undefined,
            hasRepo: row.repo !== null,
        },
    };
}

interface RenderContext {
    mode: JobMode;
    skills: readonly string[];
    slashSkill: boolean;
    workflowName: string | null;
    workflowNode: string | null;
    capabilities: readonly CapabilityLabel[];
    isReplay: boolean;
    readOnly: boolean;
    repoless: boolean;
    subtask: SubtaskKind | null;
    askedByTask: boolean;
}

function workflowNameLine(name: string): string {
    return SAFE_WORKFLOW_NAME.test(name) ? `- Workflow: ${name}` : '- Workflow: (custom workflow; name not shown)';
}

function renderContextBlock(ctx: RenderContext): string {
    const lines = ['Factory execution context', `- Mode: ${ctx.mode}`];
    if (ctx.mode === WORKFLOW_MODE && ctx.workflowName !== null) lines.push(workflowNameLine(ctx.workflowName));
    // "Current task", not "current node prompt": an objective claim has no node at all, and the
    // wording must read true in both modes.
    lines.push('- Your boundary: complete only the current task and return control.');
    if (ctx.skills.length > 0) {
        lines.push(
            `- Selected skills: ${ctx.skills.join(', ')}`,
            '- Load each selected skill with your skill tool before you start and follow its instructions; a skill grants no access beyond what this task already has.'
        );
    }
    if (ctx.slashSkill) lines.push(`- ${SLASH_SKILL_LINE}`);
    return lines.join('\n');
}

/** Another task asked for this request (205): how a run hands an answer over, whichever way it reaches the board. */
const RESULT_HINT =
    '- This request was asked for by another task. To hand it an answer, submit a JSON object with a "summary" and, if useful, "artifacts" (published version ids) and structured "data": write it to a file and run `factory-artifact submit-result <file>`, or call submit_result where you have that tool. The last submission before you end is what it reads.';

function renderTurnContext(ctx: RenderContext): string {
    const lines = ['Factory turn context'];
    if (ctx.workflowNode !== null) {
        lines.push(`- Current node: ${ctx.workflowNode}`);
    } else if (ctx.mode === WORKFLOW_MODE) {
        // An off-graph row of a workflow thread: a member's follow-up. Its completion re-fires
        // the halted node's edges (docs/workflows.md), so it is still Factory-managed, just not
        // itself a graph position.
        lines.push('- Turn: member follow-up');
    }
    lines.push(
        `- Factory-managed capabilities: ${ctx.capabilities.length ? ctx.capabilities.join(', ') : '(none declared for this run)'}`
    );
    if (ctx.capabilities.includes('declared gates')) lines.push(GATES_RULE);
    if (ctx.askedByTask) lines.push(RESULT_HINT);
    return lines.join('\n');
}

/** Bounds a final text. */
function bounded(text: string): string | null {
    return text.length > MASTER_PROMPT_LIMIT ? null : text;
}

function snapshotCapabilities(snapshot: WorkflowDefinition): CapabilityLabel[] {
    const found = new Set<CapabilityLabel>();
    if (snapshot.nodes.some((n) => n.publish === true)) found.add('publish/reuse PR');
    for (const node of snapshot.nodes) {
        if (node.runtime !== undefined) found.add('durable GitHub waits');
        for (const plan of node.helperPlans ?? []) {
            if (plan.helperId === COLLECT_HELPER_ID || plan.helperId === REPLY_HELPER_ID) {
                found.add('review reconciliation');
            } else if (plan.helperId === PROBE_HELPER_ID) {
                found.add('merge-conflict repair');
            } else {
                found.add('board helper steps');
            }
        }
    }
    return CAPABILITY_LABELS.filter((label) => found.has(label));
}

/**
 * The full capability set for one claim: this node's own gates/helper policy, plus the graph-wide
 * facts (a publish path, the two builtin blocks, a durable wait) `snapshotCapabilities` finds. A
 * objective or off-graph claim has no node to opt out of gates/publish — both are always on,
 * matching resolveClaimGates/resolveClaimPublish's own "absent means publish" contract.
 */
function claimCapabilities(input: MasterPromptClaimInput, node: { gates?: boolean } | undefined): CapabilityLabel[] {
    const { workflowNode, snapshot, helperPlans } = input;
    if (input.repoless === true && workflowNode === null) return [];
    const capabilities = new Set<CapabilityLabel>();
    if (workflowNode === null || node?.gates !== false) capabilities.add('declared gates');
    if (input.isReplay === true) return capabilities.has('declared gates') ? ['declared gates'] : [];
    if (workflowNode === null || (snapshot && snapshot.nodes.some((n) => n.publish === true))) {
        capabilities.add('publish/reuse PR');
    }
    if (helperPlans?.some((plan) => plan.phase === 'pre')) capabilities.add('pre-turn helper steps');
    if (helperPlans?.some((plan) => plan.phase === 'post')) capabilities.add('post-turn helper steps');
    if (snapshot) for (const label of snapshotCapabilities(snapshot)) capabilities.add(label);
    return CAPABILITY_LABELS.filter((label) => capabilities.has(label));
}

/**
 * Everything both renderers need, or null, which the claim treats as a contract violation and
 * refuses the agent launch explicitly (never a silent run with no master prompt). Null happens
 * only when a node claim's own snapshot is missing or does not contain the claimed node: neither
 * can happen on a live thread (the same fail-closed posture `resolveClaimPublish` already takes for
 * a node with no snapshot), but a future bug here must never surface as an agent quietly running
 * unbounded.
 */
function renderContext(input: MasterPromptClaimInput): RenderContext | null {
    const { mode, workflowNode, workflowName, snapshot } = input;
    if (workflowNode !== null && (snapshot === null || nodeOf(snapshot, workflowNode) === undefined)) {
        return null;
    }
    const node = workflowNode !== null && snapshot !== null ? nodeOf(snapshot, workflowNode) : undefined;
    return {
        mode,
        skills: input.skills ?? [],
        slashSkill: SLASH_SKILL_TOKEN.test(input.command),
        workflowName,
        workflowNode,
        capabilities: input.readOnly === true ? [] : claimCapabilities(input, node),
        isReplay: input.isReplay === true,
        readOnly: input.readOnly === true,
        repoless: input.repoless === true,
        subtask: input.subtask ?? null,
        // A replay is sealed: it submits nothing, so it is not told how to hand an answer over.
        askedByTask: input.isReplay !== true && input.askedByTask === true,
    };
}

function rulesOf(ctx: RenderContext): string {
    // Before the read-only rules, which a subtask is a kind of.
    if (ctx.subtask !== null) return subtaskRules(ctx.subtask);
    // Before the replay's: a replay of a read-only run has no gates either.
    if (ctx.readOnly) return READ_ONLY_RULES;
    if (ctx.isReplay) return REPLAY_RULES;
    if (ctx.repoless) return REPOLESS_RULES;
    return ctx.mode === OBJECTIVE_MODE ? OBJECTIVE_RULES : WORKFLOW_RULES;
}

/** claim()'s thread-invariant system prompt text, or null (see `renderContext`). */
export function resolveMasterPrompt(input: MasterPromptClaimInput): string | null {
    const ctx = renderContext(input);
    if (ctx === null) return null;
    return bounded(
        `Factory execution contract (${MASTER_PROMPT_VERSION})\n\n${renderContextBlock(ctx)}\n\n${rulesOf(ctx)}`
    );
}

/** claim()'s per-turn context — this claim's node and capabilities — or null (see `renderContext`). */
export function resolveTurnContext(input: MasterPromptClaimInput): string | null {
    const ctx = renderContext(input);
    return ctx === null ? null : bounded(renderTurnContext(ctx));
}
