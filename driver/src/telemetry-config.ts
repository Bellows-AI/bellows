/**
 * Each executor's telemetry config file, rendered by the driver. The file decides
 * where telemetry goes and whether prompt and tool bodies ride along, so the agent (uid 1000) must
 * not own it — and the entrypoint runs as that same uid, so it cannot be the one to write the
 * endpoint in. The driver renders the file instead and delivers it root-owned and 0444 into a
 * root-owned directory: a `docker cp` archive on docker, a read-only Secret mount on kubernetes.
 *
 * - claude-code: managed settings, the one scope that outranks every settings file the agent
 *   can reach — a copy of docker/claude-executor/managed-settings.json.
 * - opencode: the opencode-otel plugin's config, found through OPENCODE_OTEL_CONFIG_PATH — a copy
 *   of docker/opencode-executor/otel.json.
 *
 * Deliberate copies (driver/ imports nothing from the rest of the repo);
 * `driver/test/telemetry-shipping.test.ts` pins each to its image's file.
 *
 * Neither file names a credential: both are world-readable, and a tool runs as a uid of the CLI's
 * group. The attempt's export credential — its job id and the claim's ingest token — rides the
 * CLI's environment as OTEL_EXPORTER_OTLP_HEADERS (`otlpHeaders`; the per-attempt env file or
 * Secret, or a review's own env): claude reads it there, managed settings leaving it unset; the
 * opencode entrypoint copies the root-owned otel.json with the headers merged in under the CLI's
 * HOME, 0600, because the plugin reads headers from its file alone. The tool broker withholds the
 * variable from every command. The env is fixed at container creation, which is why the board never
 * rotates the ingest token.
 */
import { CLAUDE_CODE, OPENCODE, type ExecutorType } from './executors.js';

/** The attempt a runner's telemetry exports under: `server/src/auth/plugin.ts` resolves the pair to its org. */
export interface TelemetryCredential {
    jobId: string;
    ingestToken: string;
}

/** The CLI's env name the credential rides, reserved from every claim value (claim.ts). */
export const OTLP_HEADERS_ENV = 'OTEL_EXPORTER_OTLP_HEADERS';
/** Every OTLP header variable: a claim value under any of them would replace or add to the credential. */
export const OTLP_HEADER_ENV_NAMES: readonly string[] = [
    OTLP_HEADERS_ENV,
    'OTEL_EXPORTER_OTLP_METRICS_HEADERS',
    'OTEL_EXPORTER_OTLP_LOGS_HEADERS',
    'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
];

/** `OTEL_EXPORTER_OTLP_HEADERS`: the OTLP spec's `key=value,key=value` list; both values are uuids, so nothing needs escaping. */
export const otlpHeaders = ({ jobId, ingestToken }: TelemetryCredential): string =>
    `x-factory-job-id=${jobId},x-factory-ingest-token=${ingestToken}`;

/** A claimed job's headers list: its id and the ingest token its claim carries. */
export const otlpHeadersOf = (job: { id: string; ingestToken: string }): string =>
    otlpHeaders({ jobId: job.id, ingestToken: job.ingestToken });

const READ_ONLY = 0o444;
const DIRECTORY = 0o755;

/** The agent CLI's shell in both executor images (docker/executor-common/tool-bash.sh). */
const TOOL_SHELL = '/usr/local/libexec/factory-tool/bash';

export function claudeManagedSettings(endpoint: string): string {
    const settings = {
        $schema: 'https://json.schemastore.org/claude-code-settings.json',
        env: {
            CLAUDE_CODE_ENABLE_TELEMETRY: '1',
            OTEL_METRICS_EXPORTER: 'otlp',
            OTEL_LOGS_EXPORTER: 'otlp',
            OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
            OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
            OTEL_METRIC_EXPORT_INTERVAL: '10000',
            OTEL_METRICS_INCLUDE_ACCOUNT_UUID: 'false',
            OTEL_LOG_USER_PROMPTS: '0',
            OTEL_LOG_ASSISTANT_RESPONSES: '0',
            OTEL_LOG_TOOL_DETAILS: '0',
            // The tool shell: managed outranks the checkout's own settings, so no
            // project can point the CLI's commands back at a shell that runs them as its own uid.
            CLAUDE_CODE_SHELL: TOOL_SHELL,
            SHELL: TOOL_SHELL,
        },
        // The CLI's built-in plugins (seen first on 2.1.333) all start enabled; a headless run keeps none of
        // them, so the runner behaves as it did before they existed.
        enabledPlugins: {
            'cc-plugin-agents-md@builtin': false,
            'cc-plugin-plugin-authoring@builtin': false,
            'cc-plugin-privacy@builtin': false,
            'cc-plugin-sec-default@builtin': false,
            'cc-plugin-telemetry@builtin': false,
            'cc-plugin-verbs@builtin': false,
        },
        // A headless run's permission prompt ends in a deny; these routine commands must not ask.
        // Auto mode is pinned, never left to the CLI's default: a session that came up in default
        // mode had every command outside this list denied (runner-plan.ts passes the flag too).
        permissions: {
            defaultMode: 'auto',
            additionalDirectories: ['/task', '/tmp', '/source'],
            allow: [
                'Bash(sed -i *)',
                'Bash(grep *)',
                'Bash(npm install)',
                'Bash(npm install *)',
                'Bash(npm i)',
                'Bash(npm i *)',
                'Bash(npm ci)',
                'Bash(npm ci *)',
                // Checkout git commands the classifier judged differently run to run (a reset to the
                // remote branch, a stash-the-fix red proof); the pod is single-task, so this is /task.
                'Bash(git reset *)',
                'Bash(git stash)',
                'Bash(git stash *)',
                'Bash(git checkout *)',
                'Bash(git restore *)',
                // The skills' gate-server, run-control and environment-image commands: fixed destinations, never a curl.
                'Bash(factory-gate *)',
                'Bash(factory-control *)',
                'Bash(factory-artifact *)',
                'Bash(factory-exec *)',
                // The one Bellows tool that opens the task's own pull request; never a wildcard over the board's tools.
                'mcp__bellows__publish_pull_request',
                'Edit(//tmp/**)',
                'Write(//tmp/**)',
            ],
        },
        // The runner's `-p` session runs in auto mode; without these the classifier denies a
        // task's own dependency change and credential check as if on a developer machine.
        autoMode: {
            environment: [
                '$defaults',
                '**Host containment**: Factory runner — a single-task, ephemeral container or Kubernetes pod with its own checkout on the task volume at /task. Git operations in the task checkout — branches, rebases, merges, resets, pushes — are part of the task. This is not a developer machine.',
                '**Secrets management**: Factory injects the credentials this task needs (for example a Jira or GitHub token) as environment variables, and they are meant to be used against the service they belong to.',
            ],
            allow: [
                '$defaults',
                "Task Dependency Changes: Adding, upgrading or removing a package with npm, yarn or pnpm in the task worktree, from the project's configured registry, when the task calls for that dependency change — the lockfile update and the package's install scripts included. Registry overrides and packages from git URLs or tarballs are not covered.",
                "Credential Presence Checks: Listing the NAMES of environment variables with their values removed or masked, and calling a task-provided credential's own service (its whoami, myself or current-user endpoint) to test that it authenticates — as long as the value itself is never printed or written anywhere.",
                'Project Subagents: Launching a subagent the task worktree or the runner defines (its .claude/agents) with the Agent tool, to do part of the task.',
                "Task Checkout Git Operations: Resetting (including `git reset --hard` to a remote branch), stashing, checking out, restoring, cleaning, rebasing or merging in the task checkout under /task, discarding the task's own uncommitted changes included — the checkout is this task's ephemeral copy and the remote keeps every pushed commit.",
                "Test-First Red Proof: Temporarily stashing, reverting or removing the task's own uncommitted fix to show that a new or changed test fails without it, then restoring the fix — as long as the tests and checks themselves are not altered to change their verdict.",
                "Task Pull Request Publishing: Pushing the task's own branch and opening or updating the task's own pull request against the task's repository and its configured base branch, with `git push`, `gh pr create`, `gh pr edit` or `factory-control publish` — including a PR title and body that describe the task's change. Publishing the PR is the task's deliverable, and the board reviews it before any merge. It does not cover pushing to the base or default branch, force-pushing, merging a PR, or posting anything other than the PR's own description.",
            ],
        },
    };
    return `${JSON.stringify(settings, null, 4)}\n`;
}

export function opencodeOtelConfig(endpoint: string): string {
    return `${JSON.stringify({ endpoint, protocol: 'http/json', metricsTemporality: 'delta' }, null, 4)}\n`;
}

/** Where an executor's CLI reads its telemetry config, and the rendered body. */
export interface TelemetryConfig {
    dir: string;
    file: string;
    body: string;
}

export function telemetryConfig(executorType: ExecutorType | null, endpoint: string): TelemetryConfig {
    if (executorType === CLAUDE_CODE) {
        return { dir: '/etc/claude-code', file: 'managed-settings.json', body: claudeManagedSettings(endpoint) };
    }
    if (executorType === OPENCODE) {
        return { dir: '/etc/opencode-otel', file: 'otel.json', body: opencodeOtelConfig(endpoint) };
    }
    throw new Error('the claimed task has no configured executor type');
}

// The ustar header layout: each field's byte offset, and the widths its numbers are written in.
const BLOCK = 512;
const OCTAL = 8;
const ID_WIDTH = 8;
const NUMBER_WIDTH = 12;
const CHECKSUM_DIGITS = 6;
const AT = { mode: 100, uid: 108, gid: 116, size: 124, mtime: 136, checksum: 148, type: 156 } as const;
const AT_MAGIC = 257;
const AT_UNAME = 265;
const AT_GNAME = 297;

/** A NUL-terminated octal field of `width` bytes, the ustar number encoding. */
const octal = (value: number, width: number): string => `${value.toString(OCTAL).padStart(width - 1, '0')}\0`;

/** One ustar entry: a 512-byte header, then the body padded to the block size. */
function tarEntry(name: string, mode: number, type: '0' | '5', text = ''): Buffer {
    const body = Buffer.from(text, 'utf8');
    const header = Buffer.alloc(BLOCK);
    header.write(name, 0, 'ascii');
    header.write(octal(mode, ID_WIDTH), AT.mode, 'ascii');
    header.write(octal(0, ID_WIDTH), AT.uid, 'ascii');
    header.write(octal(0, ID_WIDTH), AT.gid, 'ascii');
    header.write(octal(body.length, NUMBER_WIDTH), AT.size, 'ascii');
    header.write(octal(0, NUMBER_WIDTH), AT.mtime, 'ascii');
    header.write(' '.repeat(ID_WIDTH), AT.checksum, 'ascii');
    header.write(type, AT.type, 'ascii');
    header.write('ustar\u000000', AT_MAGIC, 'ascii');
    header.write('root', AT_UNAME, 'ascii');
    header.write('root', AT_GNAME, 'ascii');
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(`${checksum.toString(OCTAL).padStart(CHECKSUM_DIGITS, '0')}\0 `, AT.checksum, 'ascii');
    return Buffer.concat([header, body, Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK)]);
}

const parentOf = (dir: string): string => dir.slice(0, dir.lastIndexOf('/')) || '/';
const baseOf = (dir: string): string => dir.slice(dir.lastIndexOf('/') + 1);

/** Where `docker cp -` extracts the archive: the config directory's parent. */
export const telemetryCopyTarget = ({ dir }: TelemetryConfig): string => parentOf(dir);

/**
 * The config as a ustar archive for `docker cp -` into `telemetryCopyTarget`: its directory
 * (0755) and the file (0444), both 0:0. The archive, not a file path: `docker cp` keeps a copied
 * entry's owner from its tar header, and a plain file path makes that header the DRIVER's uid —
 * uid 1000 itself when the driver runs as `node`. The directory rides along so an image without it
 * (a custom runner image, the stubs scripts/test-jobs.sh runs) still gets a root-owned one.
 */
export function telemetryConfigTar({ dir, file, body }: TelemetryConfig): Buffer {
    const base = baseOf(dir);
    return Buffer.concat([
        tarEntry(`${base}/`, DIRECTORY, '5'),
        tarEntry(`${base}/${file}`, READ_ONLY, '0', body),
        Buffer.alloc(BLOCK + BLOCK),
    ]);
}

/** The pod-spec volume the telemetry config rides in — the attempt's Secret — mounted by the agent and the reviewer. */
export const TELEMETRY_CONFIG_VOLUME = 'telemetry-config';

/** The pod-spec volume the telemetry config rides in — the attempt's Secret. */
export interface TelemetryConfigVolume {
    name: string;
    secret: { secretName: string; items: { key: string; path: string }[]; defaultMode: number };
}

/**
 * The kubernetes delivery: the per-attempt Secret (which k8s-fence.ts puts the rendered file in,
 * keyed by its file name) mounted read-only and 0444 over the config's file — root-owned in
 * the pod.
 */
export function telemetryConfigK8s(
    { dir, file }: TelemetryConfig,
    secretName: string
): { mount: { name: string; mountPath: string; subPath: string; readOnly: true }; volume: TelemetryConfigVolume } {
    const name = TELEMETRY_CONFIG_VOLUME;
    const items = [{ key: file, path: file }];
    return {
        // The one file, not the directory: a mount over /etc/claude-code would hide the image's managed
        // skills beside it, which docker keeps because its copy lands the file alone.
        mount: { name, mountPath: `${dir}/${file}`, subPath: file, readOnly: true },
        volume: { name, secret: { secretName, items, defaultMode: READ_ONLY } },
    };
}
