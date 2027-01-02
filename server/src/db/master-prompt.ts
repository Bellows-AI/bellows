/**
 * The board-owned master prompt: a bounded, code-rendered text every agent claim
 * carries through the executor's native system-instruction channel, telling the agent it is one
 * turn inside a Factory-run process. It holds only thread-invariant text: the system
 * prompt precedes the conversation, so a byte that changed between two claims of one thread would
 * re-write the resumed session's whole history to the prompt cache. What Factory does around THIS
 * turn — its capabilities — is the turn context, which the driver delivers per turn.
 * Pure — no I/O — so the claim path (`job-store-claim.ts`) is the one caller, and every shape here
 * is trusted, already-validated metadata off the claimed row. Nothing here ever reads `job.command`
 * beyond a `/name` skill token, prior output, env values, or credentials — the whole point is that a
 * task author cannot supply, append, or interpolate a single byte of this text.
 */
import type { AgentAccess } from '@factory-ai/core/contract';

/** Versioned so tests and later migrations can name the exact behavior they expect. */
export const MASTER_PROMPT_VERSION = 'factory-master-prompt/v11';

/**
 * The character cap on each rendered text, the master prompt and the turn context alike. Generous
 * for the closed, fixed-shape templates rendered here — the cap exists to fail closed on a future
 * template mistake, not to ration space.
 */
export const MASTER_PROMPT_LIMIT = 4_096;

const CAPABILITY_LABELS = ['declared gates', 'publish/reuse PR'] as const;

type CapabilityLabel = (typeof CAPABILITY_LABELS)[number];

/** Only for a claim whose capabilities include the gates: an ungated run has nothing behind it. */
const GATES_RULE =
    '- The declared gates also run when you finish and a red one sends you back to fix it, which is no reason to skip them earlier: run the declared gates that cover what you changed, filtered to your tests when the gate accepts a filter, and fix a red one before you finish.';

const RULES_HEAD = `Rules for this turn
- This is one agent turn inside a Factory-run process, not authority to run that process.
- Factory decides what happens next from this turn's verdict and final output.`;

/** The agent's own commands in the environment image, which are never a gate's verdict. */
const EXEC_RULE =
    "- You may run any command in the repository's environment image with factory-exec '<command>' (one quoted argument): a browser, tooling the image provides, inspecting or finishing its setup, reproducing a failed gate step. To check a change, prefer a declared gate. Exec runs are not gate evidence; never report an exec run as a passed gate. Exit 3 means there is no environment image here.";

const RULES_TAIL = `- If the current task defines an exact output line or marker, end with exactly that line, then stop.
- If you cannot proceed for a reason outside the repository (missing credentials, no access, an unreachable service), end your final message with the line FACTORY_BLOCKED: <one-line reason>, then stop. Never print that line when you are not blocked.`;

/**
 * An ordinary turn: the agent directs publication. Gates run before every push but are never a
 * permission check; the board's own end-of-run publish reuses the agent's pull request. The agent
 * may wait on its own pull request's CI and reviews, through the factory-pr-land runner skill.
 */
const TASK_RULES = `${RULES_HEAD}
- Factory runs the declared gates and a publish after your turn, and reuses any pull request you opened; do not emulate the other capabilities this turn's Factory turn context lists.
- You may push the task branch and open or update a pull request. Before every push, run the declared gates that cover your change, filtered to your tests when the gate accepts a filter, and fix a red one before you push. An unavailable gate (factory-gate reports no gates, or an environment failure) is reported, not a blocker. Never say a gate passed that did not.
- When this task has the publish_pull_request tool, open or update the pull request with it first, after git push: pass your title and body. After one classifier denial of a \`gh\` publish command, do not run it again: use the tool, or end the turn and leave the pull request to the end-of-run publish.
- Do not merge or close a pull request, or enable auto-merge.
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
    /** The thread's access is not `write`: no publish, gates or connection. */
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

/** The prompt input of one claimed row: the row's snake_case columns. */
export function claimPromptInput(row: {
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
}): MasterPromptClaimInput {
    return {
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
    skills: readonly string[];
    slashSkill: boolean;
    capabilities: readonly CapabilityLabel[];
    isReplay: boolean;
    readOnly: boolean;
    repoless: boolean;
    subtask: SubtaskKind | null;
    askedByTask: boolean;
}

function renderContextBlock(ctx: RenderContext): string {
    const lines = ['Factory execution context', '- Your boundary: complete only the current task and return control.'];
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

/**
 * The full capability set for one claim: the declared gates and the publish path are always on,
 * except on a repository-free turn (none), a replay (gates only) and a read-only turn (none).
 */
function claimCapabilities(input: MasterPromptClaimInput): CapabilityLabel[] {
    if (input.repoless === true) return [];
    if (input.isReplay === true) return ['declared gates'];
    return ['declared gates', 'publish/reuse PR'];
}

/** What both renderers need: the claim's trusted metadata, resolved once. */
function renderContext(input: MasterPromptClaimInput): RenderContext {
    return {
        skills: input.skills ?? [],
        slashSkill: SLASH_SKILL_TOKEN.test(input.command),
        capabilities: input.readOnly === true ? [] : claimCapabilities(input),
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
    return TASK_RULES;
}

/** claim()'s thread-invariant system prompt text, or null when it outgrows `MASTER_PROMPT_LIMIT`. */
export function resolveMasterPrompt(input: MasterPromptClaimInput): string | null {
    const ctx = renderContext(input);
    return bounded(
        `Factory execution contract (${MASTER_PROMPT_VERSION})\n\n${renderContextBlock(ctx)}\n\n${rulesOf(ctx)}`
    );
}

/** claim()'s per-turn context — this claim's capabilities — or null when it outgrows `MASTER_PROMPT_LIMIT`. */
export function resolveTurnContext(input: MasterPromptClaimInput): string | null {
    return bounded(renderTurnContext(renderContext(input)));
}
