import type { BoardJob } from '../board/board.js';
import type { DriverConfig } from '../config.js';
import {
    BASE_BRANCH_ENV,
    npmQuietEnv,
    opencodeDataDir,
    RESUME_MAY_BE_UNWRITTEN_ENV,
    REVIEWER_HOME,
    reviewerAttachmentsName,
    reviewerDataName,
    reviewerTranscriptName,
    repoCacheEnv,
    SESSION_ID,
    transcriptDir,
} from '../claim.js';
import { agentPrompt } from '../continuation.js';
import { OPENCODE } from '../executors.js';
import {
    BELLOWS_MCP_URL,
    boardToolsOf,
    CLAUDE_RELAY_KEY_REF,
    RELAY_KEY_HEADER,
    claudeSystemPromptArgs,
    claudeTurnContextEnv,
    opencodeAgentArgs,
    opencodeTurnPrompt,
} from '../master-prompt.js';
import { baseBranchOf, checkoutDir } from '../publish/publish.js';
import { heartbeatPeriodMs, takeoverBoundMs } from '../supervisor/supervisor-plan.js';
import { SKILLS_DIR } from '../task-volume.js';
import { randomUUID } from 'node:crypto';
import type { RunSession } from '../runner.js';

/**
 * The one decision about WHAT a runner is asked to do, for both executors and both platforms.
 *
 * docker and kubernetes used to compose this twice — `pushClaudeCodeArgs`/`pushOpencodeArgs` over
 * there, `claudeRunnerPlan`/`opencodeRunnerPlan` here — with each copy's comment claiming to be
 * the other's "identical twin". They were not: the k8s copy suppressed the claude prompt on a
 * resume that was not a follow-up, and the two refused an opencode session on different
 * predicates. AGENTS.md makes kubernetes the primary executor, so a parity gap of that shape is a
 * live bug, not a style problem. It exists once now, and the transports only RENDER it: docker as
 * `-e NAME=value` + argv after the image name, kubernetes as `EnvVar[]` + the container's `args`.
 * The ENTRYPOINT of either executor image receives exactly `cliArgs`, so the platform below the
 * container is the only remaining difference.
 */
export interface RunnerPlan {
    /** Executor-specific environment, in order. Paths, ids and the board's turn context — never a credential. */
    envPairs: [string, string][];
    /** What the executor image's ENTRYPOINT is handed, in order. */
    cliArgs: string[];
}

/**
 * The run's checkout, asserted: a repo job runs in its task worktree — one per task
 * thread, branched off the remote default — and a command-only job at the member root, where it
 * always started. A repo label this driver cannot resolve a worktree for is refused before any
 * container or pod spec exists, on both platforms, from this one line.
 */
export function assertWorktreeResolvable(job: BoardJob): void {
    if (job.repo && !checkoutDir(job)) {
        throw new Error(
            `refusing to run job ${job.id}: the board reported a repo label this driver cannot resolve a task worktree for (${job.repo})`
        );
    }
}

/**
 * A session id that is about to become argv or a pod spec value. Safe by construction when this
 * process minted it; the assertion is for the ones that arrive on a claim.
 */
function assertSessionId(job: BoardJob, session: RunSession): void {
    if (!SESSION_ID.test(session.id)) {
        throw new Error(`refusing to run job ${job.id}: a session id that is not a safe token: ${session.id}`);
    }
}

/**
 * The branch a task bases on, for the agent's side of the run: what to merge or rebase onto
 * instead of origin/HEAD. Under the name a gate gets (`gateEnv`), never `BASE_BRANCH`: that is the task
 * scripts' own parameter, and a repo's scripts may read it for something else.
 */
const baseBranchEnv = (job: BoardJob): [string, string][] => {
    const base = baseBranchOf(job);
    return base ? [[BASE_BRANCH_ENV, base]] : [];
};

/**
 * where the pinned org and workspace skills were installed (`deliverSkills`), when the claim pins any. The
 * runner is told by one env name the opencode entrypoint merges into `skills.paths` (and its `external_directory`
 * allow); claude reads it through the entrypoint's managed skill view (`skill-view.cjs`). Never a path under `/etc/claude-code`.
 */
export const SKILLS_PATH_ENV = 'FACTORY_SKILLS_PATH';
const hasPinnedSkills = (job: BoardJob): boolean => (job.skillPin?.length ?? 0) > 0;
const skillsEnv = (job: BoardJob): [string, string][] => (hasPinnedSkills(job) ? [[SKILLS_PATH_ENV, SKILLS_DIR]] : []);
/**
 * The pinned workspace skills, as one comma list in pin order, set only when non-empty. A workspace skill must beat a
 * same-name checkout skill, which neither CLI's own search order guarantees, so the entrypoints promote exactly these
 * names. Both executors read `envPairs`, so a replacement pod or a takeover sets it again from the same pin.
 */
export const WORKSPACE_SKILLS_ENV = 'FACTORY_WORKSPACE_SKILLS';
const workspaceSkillsEnv = (job: BoardJob): [string, string][] => {
    const names = (job.skillPin ?? []).filter((e) => e.source === 'workspace').map((e) => e.name);
    return names.length === 0 ? [] : [[WORKSPACE_SKILLS_ENV, names.join(',')]];
};

/**
 * What a repository declares for claude-code to run is not applied, whatever the checkout holds: the CLI reads user
 * settings only (the baked hooks, the member's executor config and the managed tier), skips every project settings file,
 * and starts no MCP server a repository names. `--setting-sources user` also drops the repository's CLAUDE.md, skills,
 * agents and commands, so CLAUDE.md comes back through `--add-dir .` (the CLI's cwd is the checkout) with its env switch,
 * and the other three as a sanitized copy the entrypoint makes (`docker/claude-executor/repo-skills.cjs`). A pinned
 * skill reaches the CLI through the entrypoint's managed view, not `--add-dir`: project folders are not read.
 */
export const CLAUDE_ISOLATION_ARGS: readonly string[] = [
    '--setting-sources',
    'user',
    '--strict-mcp-config',
    '--add-dir',
    '.',
];
export const CLAUDE_ADDITIONAL_CLAUDE_MD_ENV = 'CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD';

/**
 * the built-in skills this task does not list, as one comma list the runner entrypoints read. Both executors,
 * main agent and reviewer (`reviewerPlan` builds on this plan), always carry the variable: empty means nothing is hidden.
 * A claim whose `skillHidden` this client could not read throws here, so no container starts on a guess.
 */
export const HIDDEN_SKILLS_ENV = 'FACTORY_HIDDEN_SKILLS';
const hiddenSkills = (job: BoardJob): string[] => {
    if (job.skillHiddenUnreadable !== undefined) {
        throw new Error(`refusing to run job ${job.id}: ${job.skillHiddenUnreadable}`);
    }
    return job.skillHidden ?? [];
};
const hiddenSkillsEnv = (job: BoardJob): [string, string][] => [[HIDDEN_SKILLS_ENV, hiddenSkills(job).join(',')]];
/** claude-code's second guard beside the entrypoint's filtered listing: a `Skill(<name>)` deny refuses the call. */
const claudeHiddenArgs = (job: BoardJob): string[] => {
    const names = hiddenSkills(job);
    return names.length === 0
        ? []
        : ['--settings', JSON.stringify({ permissions: { deny: names.map((name) => `Skill(${name})`) } })];
};

/**
 * How long the agent's finish helper re-asks a finish pass the control channel cannot answer yet
 * (a takeover's window: the new holder binds within `takeoverBoundMs`, learned within one heartbeat).
 * Both executors, every runner.
 */
export const FINISH_RETRY_ENV = 'BELLOWS_FINISH_RETRY_MS';
const finishRetryEnv = (config: DriverConfig): [string, string][] => [
    [FINISH_RETRY_ENV, String(takeoverBoundMs(config) + heartbeatPeriodMs(config))],
];

/**
 * Issue #822: a takeover or handover of a session the row minted itself (`ownSession` — a root's,
 * a sessionless follow-up's) may have nothing behind it, its driver lost before the CLI's first
 * write — the runner may start that one anew (the claude bridge's `startUnwrittenResume`, the
 * opencode entrypoint). A session inherited from an earlier row, a follow-up's parent's, was
 * written by that row, and its missing transcript stays the CLI's refusal.
 */
const unwrittenResumeEnv = (job: BoardJob, session: RunSession): [string, string][] =>
    session.resume && job.ownSession ? [[RESUME_MAY_BE_UNWRITTEN_ENV, '1']] : [];

/**
 * opencode: headless only, and opencode mints its own session ids — a fresh run is `run <command>`
 * with no session at all, and a follow-up is `run --session <id> <command>` with the session
 * opencode ITSELF created on the earlier run, persisted via XDG_DATA_HOME. It cannot ADOPT an id
 * minted in advance, which is exactly what `resume: false` beside a session means, so that is the
 * refusal — the loop refuses the state first, and this is the runner asserting it too.
 *
 * The session database has to outlive the container or there is nothing to resume into: a fresh
 * one starts empty. XDG_DATA_HOME points at the task's own directory on the task volume,
 * persisting it per task (thread root) inside the member's tree — a dot-directory the workspace
 * reconcile never mistakes for a checkout.
 */
function opencodePlan(
    config: DriverConfig,
    job: BoardJob,
    session: RunSession | null,
    attachmentsPath?: string
): RunnerPlan {
    if (session && !session.resume) {
        throw new Error(`refusing to run job ${job.id}: the opencode runner cannot adopt a minted session`);
    }
    const envPairs: [string, string][] = [
        ['XDG_DATA_HOME', opencodeDataDir(job)],
        ...npmQuietEnv(job),
        ...repoCacheEnv(job),
        ...baseBranchEnv(job),
        ...skillsEnv(job),
        ...workspaceSkillsEnv(job),
        ...hiddenSkillsEnv(job),
        ...finishRetryEnv(config),
    ];
    const cliArgs = ['run', ...opencodeAgentArgs()];
    if (session) {
        assertSessionId(job, session);
        cliArgs.push('--session', session.id);
        // Only a resumed run has a session here, and the reporter must name it — its tokens
        // belong to the SAME conversation the parent ran. A fresh run is discovered live by the
        // reporter from the session database XDG_DATA_HOME keeps.
        envPairs.push(['BELLOWS_SESSION_ID', session.id], ...unwrittenResumeEnv(job, session));
    }
    cliArgs.push(opencodeTurnPrompt(job, attachmentsPath));
    return { envPairs, cliArgs };
}

/**
 * claude-code: every job runs as a session. `--resume` keeps the original id — forking it is a
 * separate flag — which is what keeps a follow-up in its parent's conversation, and `--session-id`
 * starts one on an id this process minted.
 *
 * The command is the prompt, and it is delivered UNCONDITIONALLY, resume or not. That is docker's
 * rule and now both platforms': a claim that arrives with a command is a claim asking for that
 * command to run, and a restored conversation that receives nothing idles to the deadline. It goes
 * LAST, so a command that looks like a flag is still read as a prompt.
 *
 * FACTORY_TRANSCRIPT_DIR is the transcript store — fresh runs and resumes alike, because the
 * resume is the run that needs the thread's earlier transcripts sitting in its config dir. The
 * entrypoint redirects CLAUDE_CONFIG_DIR onto it (headless only), so transcript persistence does
 * not depend on which executor ran the job. A path literal like WORKDIR, never a credential.
 */
function claudePlan(
    config: DriverConfig,
    job: BoardJob,
    session: RunSession | null,
    attachmentsPath?: string
): RunnerPlan {
    if (!session) {
        throw new Error(`refusing to run job ${job.id}: the claude-code runner runs every job as a session`);
    }
    // No `assertSessionId` here, deliberately: a claude session id is safe by construction —
    // minted by this driver as a uuid, or arriving on the claim only after the board's own token
    // check. The opencode path asserts because the id it carries was minted by the CLI itself.
    const envPairs: [string, string][] = [
        ['FACTORY_TRANSCRIPT_DIR', transcriptDir(job)],
        ['BELLOWS_SESSION_ID', session.id],
        [CLAUDE_ADDITIONAL_CLAUDE_MD_ENV, '1'],
        ...unwrittenResumeEnv(job, session),
        ...claudeTurnContextEnv(job),
        ...npmQuietEnv(job),
        ...repoCacheEnv(job),
        ...baseBranchEnv(job),
        ...skillsEnv(job),
        ...workspaceSkillsEnv(job),
        ...hiddenSkillsEnv(job),
        ...finishRetryEnv(config),
    ];
    const cliArgs = [
        session.resume ? '--resume' : '--session-id',
        session.id,
        ...CLAUDE_ISOLATION_ARGS,
        ...claudeHiddenArgs(job),
        ...(!boardToolsOf(job)
            ? []
            : [
                  '--mcp-config',
                  JSON.stringify({
                      mcpServers: {
                          bellows: {
                              type: 'http',
                              url: BELLOWS_MCP_URL,
                              headers: { [RELAY_KEY_HEADER]: CLAUDE_RELAY_KEY_REF },
                          },
                      },
                  }),
              ]),
    ];
    // Auto mode is pinned on the command line as well as in managed settings: a resumed session
    // otherwise restores the mode it recorded, and default mode denies every unlisted command.
    cliArgs.push(...(config.skipPermissions ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'auto']));
    // The board-owned Factory execution context, through Claude Code's own
    // system-instruction channel — additive to its built-in system prompt, never a replacement.
    // It is the same text on every claim of a thread; the per-node turn context rides the env above.
    cliArgs.push(...claudeSystemPromptArgs(job));
    // Framed as a continuation when the claim continues an interrupted attempt.
    cliArgs.push('-p', agentPrompt(job, attachmentsPath));
    return { envPairs, cliArgs };
}

/** The plan for whichever executor the task's profile selected. */
export function runnerPlan(
    config: DriverConfig,
    job: BoardJob,
    session: RunSession | null,
    attachmentsPath?: string
): RunnerPlan {
    return job.executorType === OPENCODE
        ? opencodePlan(config, job, session, attachmentsPath)
        : claudePlan(config, job, session, attachmentsPath);
}

/** The executor image's ENTRYPOINT as argv, which a reviewer container runs as a command. */
const entrypointArgv = (job: BoardJob): string[] => [
    '/usr/local/bin/factory-launch',
    job.executorType === OPENCODE ? '/usr/local/bin/opencode-executor' : '/usr/local/bin/claude-executor',
];

/**
 * What the reviewer container runs for one review: the executor entrypoint's argv, and
 * the plan's env with the two places a run keeps session state moved into the reviewer's own home
 * (`REVIEWER_HOME`, mounted from the task volume read-write) — the transcript store and opencode's
 * database would otherwise sit in the member tree, which the reviewer mounts read-only.
 */
export function reviewerPlan(
    config: DriverConfig,
    review: BoardJob,
    session: RunSession | null
): { argv: string[]; env: [string, string][] } {
    // A reviewer shares the task's loopback and is no caller of the board: whatever the claim says, it gets no tools.
    const plan = runnerPlan(
        config,
        { ...review, boardTools: false },
        session,
        `${REVIEWER_HOME}/${reviewerAttachmentsName(review)}`
    );
    const home: Record<string, string> = {
        FACTORY_TRANSCRIPT_DIR: `${REVIEWER_HOME}/${reviewerTranscriptName(review)}`,
        XDG_DATA_HOME: `${REVIEWER_HOME}/${reviewerDataName(review)}`,
    };
    return {
        argv: [...entrypointArgv(review), ...plan.cliArgs],
        env: plan.envPairs.map(([name, value]) => [name, home[name] ?? value]),
    };
}

/** The session a claim's run uses: the one it resumes, or a fresh one the driver mints (claude-code only). */
export function pickSession(job: BoardJob, executorType: BoardJob['executorType']): RunSession | null {
    // opencode mints its own session ids (`ses_…`) and cannot adopt one, so a fresh run gets
    // none — the runner scrapes the id the run used and reports it when the outcome lands. A
    // follow-up claim carries the session opencode itself created, restored via `--session` on
    // the runner.
    if (executorType === OPENCODE) return job.resumeSessionId ? { id: job.resumeSessionId, resume: true } : null;
    return job.resumeSessionId ? { id: job.resumeSessionId, resume: true } : { id: randomUUID(), resume: false };
}
