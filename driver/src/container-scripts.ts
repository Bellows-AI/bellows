/**
 * The container scripts the driver ships: real files under `driver/src/scripts/`, read at load
 * time and passed to the container by content (`node -e`, `sh -c`, a git credential helper) —
 * never inline template strings in TS, and never by mounting a path (the driver talks to a remote
 * daemon or API server and has no host path into the volumes it names). Under tsx and vitest this
 * resolves into `src/scripts/`; in the built driver into `dist/scripts/`, where the build copies
 * the directory — forgetting THAT copy fails only in the container, the server/migrations trap.
 *
 * Executor-neutral: the docker and kubernetes runners hand the same bytes to their containers.
 * The run-time scripts live here; publish.ts, review.ts and services.ts load their own through
 * `containerScript`.
 */

import { readFileSync } from 'node:fs';
import { SERVICE_GENERATIONS, SUPERVISOR_BINDING } from './supervisor-contract.js';

export const containerScript = (name: string): string =>
    readFileSync(new URL(`./scripts/${name}`, import.meta.url), 'utf8');
const script = containerScript;

/** The Linux per-string argv/env cap, NUL included: exec fails with E2BIG at or past it. */
export const MAX_ARG_STRLEN = 131_072;

/** Half of the cap: the most any one string the driver passes to a container may hold, NUL included. */
export const ARG_SAFE_BYTES = MAX_ARG_STRLEN / 2;

const CONTINUATION_MASK = 0xc0;
const CONTINUATION_BITS = 0x80;
const NUL_BYTES = 1;

/** Runs the chunks after it, joined: see scripts/node-eval-bootstrap.cjs. */
export const nodeEvalBootstrapScript = script('node-eval-bootstrap.cjs');

/** The text cut into pieces of at most ARG_SAFE_BYTES - 1 UTF-8 bytes (room for the NUL), on code-point boundaries. */
const argChunks = (text: string): string[] => {
    const buf = Buffer.from(text, 'utf8');
    const chunks: string[] = [];
    for (let start = 0; start < buf.length; ) {
        let end = Math.min(start + ARG_SAFE_BYTES - NUL_BYTES, buf.length);
        while (end < buf.length && (buf[end]! & CONTINUATION_MASK) === CONTINUATION_BITS) end -= 1;
        chunks.push(buf.toString('utf8', start, end));
        start = end;
    }
    return chunks;
};

/**
 * `node -e <script>` for a script that cannot travel as one argv string (the kernel refuses a
 * string of MAX_ARG_STRLEN): the bootstrap, then the script in chunks after `--`. Docker callers
 * drop element 0 after `--entrypoint node <image>`.
 */
export const nodeEvalArgv = (text: string): string[] => [
    'node',
    '-e',
    nodeEvalBootstrapScript,
    '--',
    ...argChunks(text),
];

/** The close-time opencode readout: see scripts/opencode-readout.cjs. */
export const opencodeReadoutScript = script('opencode-readout.cjs');

/** The close-time claude-code turn count: see scripts/claude-turns.cjs. */
export const claudeTurnsScript = script('claude-turns.cjs');

/** The continuous claude-code transcript exporter: see scripts/claude-export.cjs. */
export const claudeExportScript = script('claude-export.cjs');

/** The task supervisor, the trusted container of a run's pod: see scripts/supervisor.cjs. */
export const supervisorScript = script('supervisor.cjs');

/** The `git` every supervised step runs, execution-capable checkout config neutralized: see scripts/git-harden.cjs. */
export const gitHardenScript = script('git-harden.cjs');

/** The attempt's checkpoint at finalize: see scripts/checkpoint.cjs. */
export const checkpointScript = script('checkpoint.cjs');

/** What a replay run changed in the task tree against its start commit, at finalize: see the replay-diff script. */
export const replayDiffScript = script('replay-diff.cjs');

/** The task tree rebuilt from the thread's checkpoint on a replacement volume: see scripts/checkpoint-restore.cjs. */
export const checkpointRestoreScript = script('checkpoint-restore.cjs');

/** The live cache probe: see scripts/opencode-cache-probe.cjs. */
export const opencodeCacheProbeScript = script('opencode-cache-probe.cjs');

/** A gate's shell, umask 002 for the tool uid's shared tree: see scripts/gate-shell.sh. */
export const gateShellScript = script('gate-shell.sh');

/** A gate's argv on both executors: the declared command is one element after the gate shell. */
export const gateShellArgv = (command: string): string[] => ['sh', '-c', gateShellScript, 'gate', command];

/** The gate container's loop over the gate mailbox: see scripts/gate-loop.sh. */
export const gateLoopScript = script('gate-loop.sh');

/** The gate's GitHub helper (git credential helper and `gh` shim) the loop installs: see scripts/gate-github.sh. */
export const gateGithubScript = script('gate-github.sh');

/** The gate container's command on both executors: the loop, with the gate shell and GitHub helper it serves them with. */
export const gateLoopArgv = (): string[] => [
    'sh',
    '-c',
    gateLoopScript,
    'gate-loop',
    gateShellScript,
    gateGithubScript,
];

/** The reviewer container's loop over the review mailbox: see scripts/review-loop.sh. */
export const reviewLoopScript = script('review-loop.sh');

/** The reviewer container's command on both executors: the loop, running each request's executor entrypoint argv. */
export const reviewLoopArgv = (): string[] => ['sh', '-c', reviewLoopScript, 'review-loop'];

/** A docker class's daemon, its sandbox prepared first (kubernetes): see scripts/dockerd-start.sh. */
export const dockerdStartScript = script('dockerd-start.sh');

/** The `dockerd` sidecar's command. */
export const dockerdStartArgv = (): string[] => ['sh', '-c', dockerdStartScript, 'dockerd-start'];

/**
 * The reviewer container's start on both executors: the loop behind factory-launch --reviewer, which
 * starts the tool broker as root and drops to REVIEWER_UID, so a review's tool commands run as the
 * tool uid with no attempt lease and no telemetry credential (docker/executor-common/factory-launch.sh).
 */
export const reviewerLaunchArgv = (): string[] => ['/usr/local/bin/factory-launch', '--reviewer', ...reviewLoopArgv()];

/** A declared service sidecar's liveness probe (kubernetes): see scripts/service-generation-probe.sh. */
export const serviceGenerationProbeScript = script('service-generation-probe.sh');

/** The supervisor's acknowledgement read and generation bump of the services: see scripts/service-generation-bump.sh. */
export const serviceGenerationBumpScript = script('service-generation-bump.sh');

/** Writes the holder binding atomically into the supervisor's binding volume: see scripts/binding-write.sh. */
export const bindingWriteScript = script('binding-write.sh');

/** The binding write's `exec` command: the body arrives on stdin, `size` is its byte count. */
export const bindingWriteArgv = (size: number): string[] => [
    'sh',
    '-c',
    bindingWriteScript,
    'binding-write',
    SUPERVISOR_BINDING.dir,
    String(size),
];

/** The probe's `exec` command for one service's sidecar. */
export const serviceProbeArgv = (name: string): string[] => [
    'sh',
    '-c',
    serviceGenerationProbeScript,
    'service-probe',
    SERVICE_GENERATIONS.path,
    name,
    SERVICE_GENERATIONS.ackPath,
];

/**
 * A `restart` step's argv: which services have not acknowledged (`acked`), the bump of every one named,
 * or the re-arm that deletes their acks before it (`reset`).
 */
export const serviceRestartArgv = (mode: 'acked' | 'bump' | 'reset', names: readonly string[]): string[] => [
    'sh',
    '-c',
    serviceGenerationBumpScript,
    'service-generation',
    mode,
    SERVICE_GENERATIONS.path,
    SERVICE_GENERATIONS.ackRoot,
    ...names,
];

/** A task's input files delivered into a directory from the control endpoint: see scripts/attachment-fetch.cjs. */
export const attachmentFetchScript = script('attachment-fetch.cjs');

/** Text derived beside a delivered PDF or Word file, run by the fetch step over its directory: see scripts/attachment-extract.cjs. */
export const attachmentExtractScript = script('attachment-extract.cjs');

/** The pinned org and workspace skills fetched, verified, unpacked and installed from the control endpoint: see scripts/skill-install.cjs. */
export const skillInstallScript = script('skill-install.cjs');
