import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { TOOL_UID } from '../src/claim.js';
import { FALLBACK_GIT_IDENTITY } from '../src/git-identity.js';
import { trackedFilesContaining } from './fixtures/tracked-files.js';
import { REPO_ROOT as ROOT, readRepoFile as read } from './fixtures/repo-files.js';

const STAGED = new Map<string, string>();
/**
 * An entrypoint where the image has it: beside the helpers it finds by its own directory. The
 * helpers shared by both images live in docker/executor-common, so run in place the entrypoint
 * would not find them; the image's top-level files and the shared ones are staged together.
 */
const stagedEntrypoint = (executorDir: string): string => {
    let staged = STAGED.get(executorDir);
    if (!staged) {
        staged = mkdtempSync(join(tmpdir(), 'executor-staged-'));
        for (const dir of [executorDir, 'docker/executor-common']) {
            for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
                if (entry.isFile()) copyFileSync(join(ROOT, dir, entry.name), join(staged, entry.name));
            }
        }
        // The real helper would read a supervisor socket: this one answers a gateway URL, as a driven run needs.
        writeFileSync(
            join(staged, 'gateway-client.cjs'),
            "process.stdout.write(process.argv[2] === 'url' ? 'http://gateway.test:8081' : '');\nprocess.exit(process.argv[2] === 'url' ? 0 : 1);\n"
        );
        STAGED.set(executorDir, staged);
        process.on('exit', () => rmSync(staged!, { recursive: true, force: true }));
    }
    return join(staged, 'entrypoint.sh');
};

/*
 * The executor images carry the branch reporter — the in-container twin of
 * plugins/agent-telemetry — and nothing else in the offline suite reads these files, so the
 * assertions here are what pins the wire contract and the entrypoint wiring. The build contexts
 * are the image directories, so a file that goes missing fails here instead of silently
 * un-attributing every executor run.
 */

const REPORTER = 'docker/executor-common/branch-reporter.cjs';
const CLAUDE_PROGRESS = 'docker/claude-executor/claude-progress.cjs';
const requireCjs = createRequire(import.meta.url);

describe('the files both executor images share', () => {
    const SHARED = readdirSync(join(ROOT, 'docker/executor-common')).sort();

    it('live once in docker/executor-common, never copied into an image directory', () => {
        expect(SHARED.length).toBeGreaterThan(0);
        for (const dir of ['docker/claude-executor', 'docker/opencode-executor']) {
            for (const file of SHARED) expect(existsSync(join(ROOT, dir, file)), `${dir}/${file}`).toBe(false);
        }
    });

    it('arrive in both images through the common build context, each copied exactly once', () => {
        for (const dir of ['docker/claude-executor', 'docker/opencode-executor']) {
            const dockerfile = read(`${dir}/Dockerfile`);
            for (const file of SHARED) {
                expect(
                    dockerfile.match(new RegExp(`^COPY --from=common ${file.replace('.', '\\.')} `, 'gm')),
                    `${dir} ${file}`
                ).toHaveLength(1);
                expect(dockerfile, `${dir} ${file}`).not.toMatch(new RegExp(`^COPY ${file.replace('.', '\\.')} `, 'm'));
            }
        }
    });
});

describe('the executor branch reporter', () => {
    // One file in docker/executor-common, the agent from the image's ENV. The values are exactly the
    // ones agentOf() derives from the OTLP metric names — a mismatch here would report branch spans
    // no session summary would ever join to.
    it('is one shared file; each image bakes the agent it reports as in a read-only file, not env', () => {
        expect(read(REPORTER)).not.toContain('process.env.BRANCH_REPORTER_AGENT');
        for (const [dir, agent] of [
            ['claude', 'claude-code'],
            ['opencode', 'opencode'],
        ]) {
            const dockerfile = read(`docker/${dir}-executor/Dockerfile`);
            expect(dockerfile, dir).toContain(
                `RUN printf '%s\\n' ${agent} >/usr/local/bin/branch-reporter-agent && chmod 0444 /usr/local/bin/branch-reporter-agent\n`
            );
            expect(dockerfile, dir).not.toContain('BRANCH_REPORTER_AGENT');
        }
    });

    // claude-home/ cannot hold it: the transcript redirect moves CLAUDE_CONFIG_DIR onto the
    // task volume, so a script baked into a config home is not a stable path.
    it('is copied to /usr/local/bin by both Dockerfiles, never into a config home', () => {
        for (const dir of ['docker/claude-executor', 'docker/opencode-executor']) {
            const dockerfile = read(`${dir}/Dockerfile`);
            expect(dockerfile).toMatch(
                /COPY --from=common branch-reporter\.cjs \/usr\/local\/bin\/branch-reporter\.cjs/
            );
            expect(dockerfile).not.toMatch(/home\/COPY[^\n]*branch-reporter/);
            expect(dockerfile).not.toMatch(/branch-reporter[^\n]*-home\//);
        }
    });

    it('ships the Claude progress formatter beside the entrypoint, outside the mutable config home', () => {
        const dockerfile = read('docker/claude-executor/Dockerfile');
        expect(dockerfile).toMatch(/COPY[^\n]*claude-progress\.cjs \/usr\/local\/bin\/claude-progress\.cjs/);
        expect(dockerfile).toMatch(/chmod 0755[^\n]*claude-progress\.cjs/);
        expect(dockerfile).not.toMatch(/claude-progress[^\n]*claude-home\//);
    });

    it('ships the AskUserQuestion bridge beside the entrypoint, outside the mutable config home', () => {
        const dockerfile = read('docker/claude-executor/Dockerfile');
        expect(dockerfile).toMatch(/COPY[^\n]*claude-bridge\.cjs \/usr\/local\/bin\/claude-bridge\.cjs/);
        expect(dockerfile).toMatch(/chmod 0755[^\n]*claude-bridge\.cjs/);
        expect(dockerfile).not.toMatch(/claude-bridge[^\n]*claude-home\//);
    });

    // The entrypoint shape: launched beside the CLI (never as its child, so a CLI crash cannot
    // take it down mid-run), stdio discarded (the run's output stream is the CLI's), a close-time
    // `--once` sample, and the CLI's exit status preserved through the `exec` it replaced. The
    // shell is PID 1, so it also owns the runtime's TERM/INT: both children are tracked by PID,
    // the signal is forwarded to both, and the CLI is waited out past the trap-interrupted
    // `wait` returns so its status — a signal-death 143 included — is what the script exits with.
    // The agent's GitHub token is the helper's alone: a value injected into the agent container
    // (RUNNER_CREDENTIALS_SECRET carries whatever keys it holds) would shadow it in gh and git.
    it.each(['docker/claude-executor/entrypoint.sh', 'docker/opencode-executor/entrypoint.sh'])(
        '%s drops any GITHUB_TOKEN/GH_TOKEN before it launches anything',
        (entrypoint) => {
            const entry = read(entrypoint);
            const unset = entry.indexOf('\nunset GITHUB_TOKEN GH_TOKEN\n');
            expect(unset).toBeGreaterThan(0);
            expect(unset).toBeLessThan(entry.indexOf('branch-reporter.cjs'));
        }
    );

    it.each([
        ['docker/claude-executor/entrypoint.sh', 'claude'],
        ['docker/opencode-executor/entrypoint.sh', 'opencode'],
    ])('%s launches the reporter beside the CLI, forwards signals, and samples once at close', (entrypoint, cli) => {
        const entry = read(entrypoint);
        // --disable-warning: node:sqlite still emits an ExperimentalWarning on stderr, and the
        // reporter's contract is that IT never speaks — node's own warning must not either.
        expect(entry).toMatch(
            /node --disable-warning=ExperimentalWarning \/usr\/local\/bin\/branch-reporter\.cjs >\/dev\/null 2>&1 &\n/
        );
        // Both children tracked: the reporter and the CLI each hand their PID back to the shell.
        expect(entry).toMatch(/^REPORTER_PID=\$!$/m);
        // The CLI is forked through a subshell that clears the inherited handler and execs. A
        // background child keeps the parent's traps until it execs, so a TERM landing in that
        // sliver runs `on_term` IN THE CHILD, which swallows the signal meant to kill it: the CLI
        // then execs and runs on, and `docker stop` waits out its grace period for a process that
        // was already told to stop. Measured at 3 of 12 under bash-as-/bin/sh; ash and dash reset
        // the handler themselves, which is why the images never showed it and the host suite could.
        if (cli === 'claude') {
            expect(entry).toMatch(
                /\(\n {4}trap - TERM INT\n {4}exec node "\$\(dirname "\$0"\)\/claude-bridge\.cjs" "\$@"\n\) > "\$PROGRESS_FIFO" &$/m
            );
            expect(entry).toMatch(/node "\$\(dirname "\$0"\)\/claude-progress\.cjs" < "\$PROGRESS_FIFO" &/);
            expect(entry).toMatch(/^PROGRESS_PID=\$!$/m);
        } else {
            expect(entry).toMatch(/\(\n {4}trap - TERM INT\n {4}exec opencode "\$@"\n\) &$/m);
        }
        expect(entry).toMatch(/^CLI_PID=\$!$/m);
        // The `exec` above is INSIDE the subshell, so it replaces that child and leaves $! pointing
        // at the CLI. At the top level it would replace this shell instead, taking the wait loop
        // and the close-time sample with it.
        expect(entry).not.toMatch(new RegExp(`^exec ${cli} `, 'm'));
        // TERM/INT reaching PID 1 is forwarded to every child — CLI, reporter and, in the
        // opencode image (the only one that ships it), the rate-limit watch — without
        // that, a `docker stop` leaves the CLI running until the runtime's forced kill.
        expect(entry).toMatch(/^trap \w+ TERM INT$/m);
        // `wait` returns 128+signal when the trap interrupts it, indistinguishable from a child
        // that died to that signal — so the CLI is waited on in a loop until it is really gone
        // (the kill -0 probe), and the reporter is terminated and reaped before the close-time
        // sample so nothing outlives the run.
        expect(entry).toMatch(
            /while :; do\n {4}wait "\$CLI_PID"\n {4}STATUS=\$\?\n {4}kill -0 "\$CLI_PID" 2>\/dev\/null \|\| break\ndone/
        );
        // The forwarding kill takes its pids UNQUOTED, unlike every other expansion in these
        // files. The trap is installed before any child exists (asserted below), so each pid is
        // empty until its child starts, and an empty "$VAR" would hand kill an empty argument
        // instead of nothing at all.
        if (cli === 'opencode') {
            expect(entry).toMatch(/kill -TERM \$CLI_PID \$REPORTER_PID \$WATCHER_PID \$CTL_PID/);
            for (const pid of ['REPORTER_PID', 'WATCHER_PID', 'CTL_PID'])
                expect(entry).toContain(`stop_helper "$${pid}"`);
        } else {
            expect(entry).toMatch(/kill -TERM \$CLI_PID \$REPORTER_PID \$PROGRESS_PID \$CTL_PID/);
            for (const pid of ['REPORTER_PID', 'CTL_PID', 'PROGRESS_PID'])
                expect(entry).toContain(`stop_helper "$${pid}"`);
        }
        // Each helper is terminated and reaped by stop_helper before the close-time sample.
        expect(entry.lastIndexOf('stop_helper "$CTL_PID"')).toBeLessThan(entry.indexOf('branch-reporter.cjs --once'));
        expect(entry).toMatch(/branch-reporter\.cjs --once/);
        expect(entry).toMatch(/exit "\$STATUS"/);

        // The trap is installed BEFORE the first child is forked, and that ordering is the
        // assertion — not a detail of it. With the trap after the last `&`, PID 1 carries the
        // default TERM action across the gap between them, so a `docker stop` landing there kills
        // this shell and orphans the CLI until the runtime's forced kill: precisely what the trap
        // exists to prevent. The gap is also unobservable from outside, which is why the offline
        // signal test below could only guess at its width with a sleep, and why it failed about
        // one full-suite run in three until the ordering changed.
        // `cmd & PID=$!` is two commands, so a signal can land between the fork and the
        // assignment: the child is running, the shell does not know its pid, and the forward
        // reaches nothing. The handler records that it fired and the shell re-delivers once every
        // pid is known — without it that TERM is silently dropped and the run continues.
        expect(entry).toMatch(/^TERM_PENDING=''$/m);
        expect(entry).toMatch(/^ {4}TERM_PENDING=1$/m);
        expect(entry).toMatch(/if \[ -n "\$TERM_PENDING" \]; then\n {4}#[^\n]*\n {4}kill -TERM \$CLI_PID /);

        const trapAt = entry.search(/^trap \w+ TERM INT$/m);
        const firstChildAt = entry.search(/^node --disable-warning=ExperimentalWarning .*&$/m);
        expect(trapAt, 'no trap line').toBeGreaterThan(-1);
        expect(firstChildAt, 'no backgrounded first child').toBeGreaterThan(-1);
        expect(trapAt, 'the TERM trap must be installed before the first child is forked').toBeLessThan(firstChildAt);
    });

    it('turns Claude protocol events into safe live progress', () => {
        const { linesFor } = requireCjs(join(ROOT, CLAUDE_PROGRESS)) as { linesFor(event: unknown): string[] };
        expect(linesFor({ type: 'system', subtype: 'init' })).toEqual(['Claude session started.']);
        expect(
            linesFor({
                type: 'assistant',
                message: {
                    content: [
                        { type: 'tool_use', name: 'Bash', input: { command: 'export TOKEN=secret; npm test' } },
                        { type: 'text', text: 'I am running the test suite.' },
                    ],
                },
            })
        ).toEqual(['Running Bash.', 'I am running the test suite.']);
        expect(linesFor({ type: 'stream_event', event: { type: 'content_block_delta' } })).toEqual([]);
        // The bridge's protocol lines share the stream; they are not progress.
        expect(
            linesFor({
                type: 'control_request',
                request_id: 'r',
                request: { subtype: 'can_use_tool', tool_name: 'Bash' },
            })
        ).toEqual([]);
        expect(linesFor({ type: 'control_response', response: { subtype: 'success' } })).toEqual([]);
        // A question's text never reaches the tail, only that one was asked.
        expect(
            linesFor({
                type: 'assistant',
                message: {
                    content: [
                        {
                            type: 'tool_use',
                            name: 'AskUserQuestion',
                            input: { questions: [{ question: 'Which secret?' }] },
                        },
                    ],
                },
            })
        ).toEqual(['Asked a question — waiting for an answer on the task page.']);
        expect(linesFor(null)).toEqual([]);
    });

    it('prints a Claude progress line again once another line came between', async () => {
        const { run } = requireCjs(join(ROOT, CLAUDE_PROGRESS)) as {
            run(input: NodeJS.ReadableStream, output: { write(chunk: string): void }): void;
        };
        const bash = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } };
        const say = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
        const input = new PassThrough();
        const printed: string[] = [];
        run(input, { write: (chunk) => void printed.push(chunk) });
        for (const event of [bash, bash, say('One.'), bash, say('Two.')]) input.write(`${JSON.stringify(event)}\n`);
        input.end();
        await vi.waitFor(() => expect(printed.join('')).toBe('Running Bash.\nOne.\nRunning Bash.\nTwo.\n'));
    });

    it('prints the escape boundary between two text messages, and none around a tool line', async () => {
        const { run } = requireCjs(join(ROOT, CLAUDE_PROGRESS)) as {
            run(input: NodeJS.ReadableStream, output: { write(chunk: string): void }): void;
        };
        const bash = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } };
        const say = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
        const render = async (events: object[], expected: string) => {
            const input = new PassThrough();
            const printed: string[] = [];
            run(input, { write: (chunk) => void printed.push(chunk) });
            for (const event of events) input.write(`${JSON.stringify(event)}\n`);
            input.end();
            await vi.waitFor(() => expect(printed.join('')).toBe(expected));
        };
        await render([say('One.'), say('Two.')], 'One.\n\x1b[0m\nTwo.\n');
        await render([say('One.'), bash, say('Two.')], 'One.\nRunning Bash.\nTwo.\n');
    });

    // opencode mints its own session ids and tells nobody before the run starts — discovery
    // polls the session database live. The query must be the shipped readout's exact query:
    // the readout is what decided "newest root session in the run's own directory" means the
    // run's own conversation (subagents create children, and the per-member database would
    // otherwise cross-report two concurrent fresh runs), and the two readers must never
    // disagree about which row that is.
    it('discovers the opencode session with the shipped readout’s exact query', () => {
        const query =
            'select id from session where parent_id is null and directory = ? order by time_created desc limit 1';
        expect(read(REPORTER)).toContain(query);
        expect(read('driver/src/scripts/opencode-readout.cjs')).toContain(query);
    });
});

/*
 * The transcript store redirect: when the driver hands the headless run a
 * FACTORY_TRANSCRIPT_DIR, the entrypoint moves CLAUDE_CONFIG_DIR onto the task volume
 * BEFORE the seed block — the settings.json-keyed seed then runs against the thread dir, so the
 * baked hooks and every baked setting ride along (the spec's "baked runner configuration
 * survives the redirect"). Pinned against drift like every baked script: the block's exact shape,
 * and its position before the seed.
 */
describe('the claude-executor transcript redirect', () => {
    const ENTRYPOINT = 'docker/claude-executor/entrypoint.sh';

    it('redirects CLAUDE_CONFIG_DIR only when the driver hands it a transcript dir', () => {
        const entry = read(ENTRYPOINT);
        expect(entry).toMatch(/if \[ -n "\$\{FACTORY_TRANSCRIPT_DIR:-\}" \]; then/);
        expect(entry).toMatch(/\n {4}mkdir -p "\$FACTORY_TRANSCRIPT_DIR"\n/);
        expect(entry).toMatch(/\n {4}export CLAUDE_CONFIG_DIR="\$FACTORY_TRANSCRIPT_DIR"\n/);
    });

    it('re-lays the baked hooks block over the persisted settings.json on every start', () => {
        const entry = read(ENTRYPOINT);
        const reseed = entry.indexOf('/opt/claude-home/settings.json');
        expect(reseed).toBeGreaterThan(entry.indexOf('cp -a /opt/claude-home/.'));
        expect(entry).toContain('c.hooks = baked.hooks;');
    });

    it('carries no Remote Control trust patch', () => {
        expect(read(ENTRYPOINT)).not.toContain('TRUST_WORKDIR');
    });

    it('redirects before the seed, so the thread dir is seeded from the baked home', () => {
        const entry = read(ENTRYPOINT);
        const redirect = entry.indexOf('export CLAUDE_CONFIG_DIR="$FACTORY_TRANSCRIPT_DIR"');
        const seed = entry.indexOf('/opt/claude-home');
        expect(redirect).toBeGreaterThan(-1);
        expect(seed).toBeGreaterThan(redirect);
    });

    it('is absent from the opencode entrypoint, which the driver never sends the name to', () => {
        expect(read('docker/opencode-executor/entrypoint.sh')).not.toContain('FACTORY_TRANSCRIPT_DIR');
    });
});
/*
 * The entrypoints are plain POSIX sh, so the signal contract can be run, not just pinned by
 * regex: a stub CLI on PATH proves the TERM was FORWARDED (a marker only the stub writes),
 * that the CLI's exit status — chosen and signal-death alike — is what the shell re-raises,
 * and that the shell reaps the reporter and exits instead of sitting in wait on a child the
 * runtime already gave up on. The reporter itself cannot run here (/usr/local/bin is the
 * image's), but every one of its invocations is stdio-discarded and failure-tolerated, which
 * is exactly what lets the rest be assertable offline.
 */
const STUB = `#!/bin/sh
# Stand-in CLI. Installs its own TERM trap FIRST (an early forward must still leave the
# marker), records that it started, then blocks in the wait builtin, which a trap interrupts
# at once, where a foreground sleep would defer it. Without a signal it exits with STUB_STATUS
# after STUB_SLEEP seconds.
# The trap kills AND REAPS the sleep it is interrupting: exiting straight out of it would
# orphan a process that outlives the whole suite by STUB_SLEEP seconds, and killing without
# waiting would leave a zombie that is still signalable. The marker is written after the
# wait, so a test that sees the marker knows the sleep is gone.
# The kill is KILL, not TERM: the backgrounded sleep is a fork of this shell, carrying this
# very trap until it execs, and under load a TERM landing in that sliver is swallowed by the
# copy (dash, measured: ~1 in 7 forwards) — the trap then waits out the whole STUB_SLEEP.
# KILL cannot be caught, so it ends the sleep whether or not it has exec'd yet.
# The guard covers a TERM landing before the sleep exists (STUB_SETTLE): an unset pid would
# make kill and wait no-ops anyway, and an empty "$VAR" is an argument, not nothing.
trap '[ -n "$SLEEP_PID" ] && kill -KILL "$SLEEP_PID" 2>/dev/null && wait "$SLEEP_PID" 2>/dev/null; echo "$$" > "$STUB_DIR/signaled"; exit 143' TERM
sleep "\${STUB_SETTLE:-0}"
sleep "\${STUB_SLEEP:-0}" &
SLEEP_PID=$!
# The readiness marker goes LAST, so a test that waits for it can read every file written
# above: written first, a TERM landing in the gap leaves the pid file absent.
echo "$SLEEP_PID" > "$STUB_DIR/sleep-pid"
printf '%s' "\${JIRA_API-unset}" > "$STUB_DIR/jira-api"
printf '%s' "\${OPENCODE_CONFIG_CONTENT-unset}" > "$STUB_DIR/opencode-config-content"
printf '%s' "\${OPENCODE_DISABLE_EXTERNAL_SKILLS-unset}" > "$STUB_DIR/disable-external-skills"
printf '%s' "\${OPENCODE_DISABLE_PROJECT_CONFIG-unset}" > "$STUB_DIR/disable-project-config"
printf '%s\\n' "$@" > "$STUB_DIR/argv"
printf '%s' "\${BELLOWS_SESSION_ID-unset}" > "$STUB_DIR/bellows-session-id"
printf '%s' "\${BRANCH_REPORTER_PRIOR_UNKNOWN-unset}" > "$STUB_DIR/prior-unknown"
echo started > "$STUB_DIR/started"
wait "$SLEEP_PID"
exit "\${STUB_STATUS:-0}"
`;

/**
 * No settle. The entrypoints install their TERM trap BEFORE forking the first child, so this
 * stub can only be running at all if the trap is already up: the `started` marker IS the
 * readiness signal, and the test can send its TERM the instant it appears.
 *
 * This used to be half a second of sleep, chosen to cover the window between the CLI's `&` and
 * a `trap` line that came after it. A duration guess is not a synchronisation primitive — under
 * the load of a full suite run the window outgrew the guess and the case failed roughly one run
 * in three, because the signal arrived while PID 1 still had the default TERM action. Moving the
 * trap ahead of the fork closed the window in the entrypoints themselves, which is where the
 * race actually lived; keep this at 0 so the test would notice if it reopened.
 */
const STUB_SETTLE_S = '0';

/** Stand-in curl: records its argv, prints CURL_BODY, then exits CURL_STATUS. */
const CURL_STUB = `#!/bin/sh
printf '%s\\n' "$@" > "$STUB_DIR/curl-argv"
printf '%s' "\${CURL_BODY:-}"
exit "\${CURL_STATUS:-0}"
`;
const ATLASSIAN_NAMES = ['FACTORY_STATS_URL', 'RUNNER_JOB_ID', 'RUNNER_LEASE_TOKEN', 'JIRA_API'];
const CONTAINER_GUARD_NAMES = [
    'ANTHROPIC_MODEL',
    'FACTORY_TRANSCRIPT_DIR',
    'CLAUDE_CODE_CONFIG_CONTENT',
    'OPENCODE_CONFIG_CONTENT',
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'XDG_DATA_HOME',
    'DEFAULT_BRANCH',
    'BASE_BRANCH',
    'BELLOWS_RESUME_MAY_BE_UNWRITTEN',
    'FACTORY_WORKSPACE_SKILLS',
    'FACTORY_SKILLS_PATH',
    'OPENCODE_DISABLE_EXTERNAL_SKILLS',
];
// Budgets for the cases below that run a real entrypoint under /bin/sh. One such run boots four
// node processes serially plus a git or two; the original 10s/5s were measured on an idle box and
// expired under the contention of a full run while passing in the next. These are the
// same kind of per-spawn allowance core/test/biome.test.ts carries, and well under its 300s. They
// bound a hang, not a slow machine: a case that genuinely needs this much is a stall to report,
// not a budget to raise again.
const EXIT_TIMEOUT_MS = 60_000;
const STARTED_TIMEOUT_MS = 30_000;
/** Vitest's own budget for a spawning case. The forwarding case spends BOTH child budgets in
 * sequence — the readiness wait, then the exit wait — so it is their sum plus room for the
 * sandbox and the git fixtures: their diagnostic must print before vitest's generic timeout. */
const CASE_TIMEOUT_MS = STARTED_TIMEOUT_MS + EXIT_TIMEOUT_MS + 30_000;
/** The TERM-proof stub's sleep. Must outlast EXIT_TIMEOUT_MS, or the forwarding case proves
 * nothing: an unforwarded TERM would let the stub finish inside the budget on its own. */
const TERM_PROOF_SLEEP_S = (EXIT_TIMEOUT_MS / 1000) * 3;
/** The stub CLI's own chosen exit status, for the "re-raises it" assertion. */
const STUB_EXIT_CODE = 7;
/** A signal death's exit status: 128 + the signal number (SIGTERM is 15). */
const TERM_DEATH_EXIT_CODE = 143;

interface Sandbox {
    bin: string;
    work: string;
    env: NodeJS.ProcessEnv;
    cleanup: () => void;
}

// A PATH-shimmed directory with a stub for each image's CLI name, plus the env the
// entrypoints expect: WORKDIR must exist (they exit 2 otherwise), HOME and CLAUDE_CONFIG_DIR
// point at the sandbox, and the container-only blocks — /opt/claude-home seeding, the OTEL
// rewrites — are all skipped: the sandbox carries its own settings.json and none of the
// CONTAINER_GUARD_NAMES, so their guards stay false even when the suite runs inside a runner.
const EXECUTABLE_MODE = 0o755;

const makeSandbox = (): Sandbox => {
    const root = mkdtempSync(join(tmpdir(), 'executor-entrypoint-'));
    const bin = join(root, 'bin');
    const work = join(root, 'work');
    mkdirSync(bin);
    mkdirSync(work);
    for (const cli of ['claude', 'opencode']) {
        writeFileSync(join(bin, cli), STUB);
        chmodSync(join(bin, cli), EXECUTABLE_MODE);
    }
    // Always stubbed, so the Jira lookup never leaves the box.
    writeFileSync(join(bin, 'curl'), CURL_STUB);
    chmodSync(join(bin, 'curl'), EXECUTABLE_MODE);
    const inherited = { ...process.env };
    for (const name of ATLASSIAN_NAMES) delete inherited[name];
    // The container-only guards are absent on a dev host but present when the suite itself runs
    // inside an executor (a board task): inherited, they would move CLAUDE_CONFIG_DIR onto the
    // real transcript store and patch its settings, or hand the entrypoint the runner's own
    // inline opencode config. A test that wants one passes it explicitly.
    for (const name of CONTAINER_GUARD_NAMES) delete inherited[name];
    // Same story for the /opt/claude-home seed, which is keyed on the filesystem: a present
    // settings.json marks the config dir as already seeded, so the seed never overwrites the
    // .claude.json a test planted.
    writeFileSync(join(root, 'settings.json'), '{}\n');
    return {
        bin,
        work,
        env: {
            ...inherited,
            PATH: `${bin}:${process.env.PATH}`,
            WORKDIR: work,
            HOME: root,
            CLAUDE_CONFIG_DIR: root,
            STUB_DIR: bin,
            STUB_SETTLE: STUB_SETTLE_S,
        },
        cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
};

// detached: the shell leads its own process group, so a timeout can kill the whole tree rather
// than leave a node or a sleep behind to starve the next case. It stays PID-1-shaped: a kill
// aimed at the child still reaches only the shell, which is what the forwarding case asserts.
const killGroup = (child: ReturnType<typeof spawn>) => {
    try {
        process.kill(-child.pid!, 'SIGKILL');
    } catch {
        // Already gone, or never grouped — nothing left to reap either way.
    }
};

// Every detached spawn is registered here and killed after its case, however the case ended. A
// detached child is a session leader: it survives the group kill that takes the vitest run down,
// so an assertion that throws between the spawn and the exit would otherwise leave a shell and a
// TERM_PROOF_SLEEP_S-long sleep behind to starve the next case — the very thing this file is
// being fixed for.
const spawned: ReturnType<typeof spawn>[] = [];

const spawnDetached = (args: string[], env: NodeJS.ProcessEnv) => {
    const child = spawn('/bin/sh', args, { env, stdio: 'ignore', detached: true });
    spawned.push(child);
    return child;
};

afterEach(() => {
    // Only what is still running: a reaped child's pid is free, and on a box recycling pids
    // under this suite's own load the group kill would land on a stranger.
    for (const child of spawned.splice(0)) {
        if (child.exitCode === null && child.signalCode === null) killGroup(child);
    }
});

const runEntrypoint = (entrypoint: string, sandbox: Sandbox, stubEnv: Record<string, string>) =>
    spawnDetached([stagedEntrypoint(dirname(entrypoint)), '-p', 'test run'], { ...sandbox.env, ...stubEnv });

const whenExited = (child: ReturnType<typeof spawn>, ms: number): Promise<number | null> =>
    new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            killGroup(child);
            reject(new Error(`entrypoint did not exit within ${ms}ms — a child was never reaped`));
        }, ms);
        child.once('exit', (code) => {
            clearTimeout(timer);
            resolve(code);
        });
    });

const FILE_POLL_INTERVAL_MS = 25;

const whenFileExists = (path: string, ms: number): Promise<void> =>
    new Promise((resolve, reject) => {
        const deadline = Date.now() + ms;
        const poll = () => {
            if (existsSync(path)) return resolve();
            if (Date.now() > deadline) return reject(new Error(`${path} never appeared`));
            setTimeout(poll, FILE_POLL_INTERVAL_MS);
        };
        poll();
    });

describe('the entrypoint as PID 1, run locally under /bin/sh', () => {
    it.each([
        ['docker/claude-executor/entrypoint.sh', 'claude'],
        ['docker/opencode-executor/entrypoint.sh', 'opencode'],
    ])(
        '%s re-raises the CLI’s own chosen exit status',
        async (entrypoint) => {
            const sandbox = makeSandbox();
            try {
                const child = runEntrypoint(entrypoint, sandbox, { STUB_STATUS: String(STUB_EXIT_CODE) });
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(STUB_EXIT_CODE);
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );

    // opencode ends a session the stop plugin aborted with `Error: Aborted` and exit 1. That is the
    // run ending as the Stop asked, so the entrypoint reports 0 — only when the poller's stop marker
    // AND the plugin's abort record exist, and only for that exit 1. Anything else keeps its status.
    // The marker lives under TMPDIR, so each case gets its own instead of the shared /tmp one.
    it.each([
        ['a stop the plugin carried out', { stop: true, aborted: true, status: 1 }, 0],
        ['a failure with no stop', { stop: false, aborted: false, status: 1 }, 1],
        ['a stop the plugin never carried out', { stop: true, aborted: false, status: 1 }, 1],
        ['another failure after a stop', { stop: true, aborted: true, status: STUB_EXIT_CODE }, STUB_EXIT_CODE],
    ])(
        'the opencode entrypoint exits right for %s',
        async (_label, run, want) => {
            const sandbox = makeSandbox();
            try {
                writeFileSync(
                    join(sandbox.bin, 'opencode'),
                    [
                        '#!/bin/sh',
                        ...(run.stop ? ['echo stop > "$FACTORY_STOP_MARKER"'] : []),
                        ...(run.aborted ? ['echo aborted > "$FACTORY_STOP_MARKER.aborted"'] : []),
                        'echo "Error: Aborted" >&2',
                        `exit ${run.status}`,
                        '',
                    ].join('\n')
                );
                const child = runEntrypoint('docker/opencode-executor/entrypoint.sh', sandbox, {
                    TMPDIR: sandbox.work,
                });
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(want);
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );

    it.each([
        ['docker/claude-executor/entrypoint.sh', 'claude'],
        ['docker/opencode-executor/entrypoint.sh', 'opencode'],
    ])(
        '%s forwards TERM to the CLI and still exits, reporter reaped',
        async (entrypoint) => {
            const sandbox = makeSandbox();
            try {
                // A stub sleep that outlasts the bound below: the only way the shell can be done
                // within it is by forwarding the TERM it was sent.
                const child = runEntrypoint(entrypoint, sandbox, { STUB_SLEEP: String(TERM_PROOF_SLEEP_S) });
                await whenFileExists(join(sandbox.bin, 'started'), STARTED_TIMEOUT_MS);
                child.kill('SIGTERM');
                // 143 is the CLI's own signal death (128+TERM), re-raised by the shell — and
                // reaching an exit at all proves the reporter was reaped: the shell would
                // otherwise still sit in wait on it when the timeout SIGKILLs the lot.
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(TERM_DEATH_EXIT_CODE);
                // The substance: the marker is written by the STUB's own trap, so it exists only
                // if the signal truly reached the CLI rather than the shell merely dying.
                expect(readFileSync(join(sandbox.bin, 'signaled'), 'utf8')).toMatch(/^\d+$/m);
                // And nothing of the CLI survives it: the stub's sleep outlasts the whole suite
                // if the trap exits without killing it, which is how a torn-down case leaves
                // minutes of idle processes behind for the next one to compete with.
                const sleepPid = Number(readFileSync(join(sandbox.bin, 'sleep-pid'), 'utf8').trim());
                expect(() => process.kill(sleepPid, 0)).toThrow(
                    expect.objectContaining({ code: 'ESRCH' }) as unknown as Error
                );
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );
});

/*
 * Jira (docs/connections.md): the credential is a managed OAuth connection the runner's helper asks the
 * broker for. The entrypoint exports no Jira variable at all, whatever the claim env carried in.
 */
describe('the entrypoint Jira variables', () => {
    const PAIR_ENV = {
        FACTORY_STATS_URL: 'http://board.test:8080/',
        RUNNER_JOB_ID: 'b0a3c1e2-0000-4000-8000-000000000001',
        RUNNER_LEASE_TOKEN: 'b0a3c1e2-0000-4000-8000-000000000002',
    };
    const ENTRYPOINTS = ['docker/claude-executor/entrypoint.sh', 'docker/opencode-executor/entrypoint.sh'];

    it.each(ENTRYPOINTS)(
        '75: %s exports no JIRA_API, whatever the claim env carried',
        async (entrypoint) => {
            const sandbox = makeSandbox();
            try {
                const child = runEntrypoint(entrypoint, sandbox, {
                    ...PAIR_ENV,
                    JIRA_API: 'https://stale.example/rest/api/3',
                });
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(0);
                expect(readFileSync(join(sandbox.bin, 'jira-api'), 'utf8')).toBe('unset');
                expect(existsSync(join(sandbox.bin, 'curl-argv'))).toBe(false);
                expect(read(entrypoint)).not.toMatch(/export JIRA_API|connectors\/jira/);
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );
});

/*
 * GitHub over https (docs/connections.md): no token rides the runner's env. With the attempt pair
 * present the entrypoint points git at the image's helper, which asks the board, so `git push`
 * answers github.com with the attempt's token — and the git config holds the helper's path, never
 * a token.
 */
describe('the entrypoint git credential', () => {
    const ENTRYPOINTS = ['docker/claude-executor/entrypoint.sh', 'docker/opencode-executor/entrypoint.sh'];
    const PAIR = { RUNNER_JOB_ID: '11111111-1111-4111-8111-111111111111', RUNNER_LEASE_TOKEN: 'lease-pair' };
    it.each(ENTRYPOINTS)(
        "%s writes no github.com credential helper: git is the gateway helper's",
        async (entrypoint) => {
            const sandbox = makeSandbox();
            try {
                const child = runEntrypoint(entrypoint, sandbox, { FACTORY_STATS_URL: 'http://127.0.0.1:9', ...PAIR });
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(0);
                const gitconfig = join(sandbox.env.HOME!, '.gitconfig');
                if (existsSync(gitconfig)) {
                    const config = readFileSync(gitconfig, 'utf8');
                    expect(config).not.toContain('credential "https://github.com"');
                    expect(config).not.toContain('github-credential.cjs');
                    expect(config).not.toMatch(/gh[sp]_|gwt_/);
                }
                const script = read(entrypoint);
                expect(script).toContain(
                    'GIT_GATEWAY_CREDENTIAL="$(cd "$(dirname "$0")" && pwd)/git-gateway-credential.cjs"'
                );
                expect(script).toContain('configure');
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );

    it.each(ENTRYPOINTS)(
        '%s configures no helper without the attempt pair, and reads no GITHUB_TOKEN',
        async (entrypoint) => {
            const sandbox = makeSandbox();
            try {
                const child = runEntrypoint(entrypoint, sandbox, { GITHUB_TOKEN: 'ghs_ignored_env_token' });
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(0);
                const gitconfig = join(sandbox.env.HOME!, '.gitconfig');
                expect(existsSync(gitconfig) ? readFileSync(gitconfig, 'utf8') : '').not.toContain('credential');
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );

    it.each(ENTRYPOINTS)("%s ends with the agent's exit status and no cache clear", (entrypoint) => {
        expect(read(entrypoint)).toMatch(/\n\nexit "\$STATUS"\n$|\nexit "\$STATUS"\n$/);
        expect(read(entrypoint)).not.toContain('node "$1" clear');
        expect(read(entrypoint)).not.toContain('$GITHUB_TOKEN');
    });
});

/*
 * Workspace trust. The runner's cwd is the task worktree, but Claude Code files trust under the
 * repository's MAIN checkout — the git common dir's parent — and an untrusted workspace ignores
 * the checkout's `.claude/settings.json` ("Ignoring 18 permissions.allow entries … this workspace
 * has not been trusted", observed 2026-09-25). No one can accept a dialog in an unattended
 * container, so the entrypoint records the acceptance for both paths before the CLI starts.
 */
/*
 * Issue #822: a recovered opencode attempt resumes the session its predecessor reported live
 * (`run --session <id>`), but a node lost before opencode flushed that session's row leaves a
 * database without it, and opencode would refuse the run. On a takeover or handover of a session
 * the row minted itself — the driver says so with BELLOWS_RESUME_MAY_BE_UNWRITTEN — the entrypoint
 * asks the reporter (`--has-session`) and, only when the session is certainly absent, starts a new
 * one instead — with BELLOWS_SESSION_ID unset, so the reporter discovers and reports the new id. A
 * session inherited from an earlier row (a follow-up's parent's) stays opencode's own refusal.
 */
describe('the opencode entrypoint resumed session', () => {
    const KNOWN = 'ses_known';
    const resumeArgv = ['run', '--agent', 'factory', '--session', KNOWN, 'carry on'];
    const TAKEOVER = { BELLOWS_RESUME_MAY_BE_UNWRITTEN: '1' };

    const runResumed = async (seed: (data: string) => void, env: Record<string, string> = TAKEOVER) => {
        const sandbox = makeSandbox();
        const data = mkdtempSync(join(tmpdir(), 'opencode-data-'));
        try {
            mkdirSync(join(data, 'opencode'), { recursive: true });
            seed(join(data, 'opencode', 'opencode.db'));
            const child = spawnDetached([stagedEntrypoint('docker/opencode-executor'), ...resumeArgv], {
                ...sandbox.env,
                XDG_DATA_HOME: data,
                BELLOWS_SESSION_ID: KNOWN,
                ...env,
            });
            expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(0);
            return {
                argv: readFileSync(join(sandbox.bin, 'argv'), 'utf8').trimEnd().split('\n'),
                session: readFileSync(join(sandbox.bin, 'bellows-session-id'), 'utf8'),
            };
        } finally {
            sandbox.cleanup();
            rmSync(data, { recursive: true, force: true });
        }
    };

    const withSessions =
        (...ids: string[]) =>
        (db: string) => {
            const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
            const handle = new DatabaseSync(db);
            handle.exec(
                'create table session (id text primary key, parent_id text, directory text, time_created integer)'
            );
            for (const id of ids) handle.prepare('insert into session values (?, null, ?, 1)').run(id, '/work');
            handle.close();
        };

    it(
        'resumes a session the database holds',
        async () => {
            const { argv, session } = await runResumed(withSessions(KNOWN));
            expect(argv).toEqual(resumeArgv);
            expect(session).toBe(KNOWN);
        },
        CASE_TIMEOUT_MS
    );

    it(
        'starts a new session when the database lacks the resumed one',
        async () => {
            const { argv, session } = await runResumed(withSessions('ses_other'));
            expect(argv).toEqual(['run', '--agent', 'factory', 'carry on']);
            expect(session).toBe('unset');
        },
        CASE_TIMEOUT_MS
    );

    it(
        'starts a new session when there is no session database',
        async () => {
            const { argv, session } = await runResumed(() => {});
            expect(argv).toEqual(['run', '--agent', 'factory', 'carry on']);
            expect(session).toBe('unset');
        },
        CASE_TIMEOUT_MS
    );

    it(
        'keeps a follow-up’s --session the database lacks, for opencode to refuse',
        async () => {
            const { argv, session } = await runResumed(withSessions('ses_other'), {});
            expect(argv).toEqual(resumeArgv);
            expect(session).toBe(KNOWN);
        },
        CASE_TIMEOUT_MS
    );

    // One reader of the database path and the session table: the reporter's.
    it('asks the reporter, never the session database itself', () => {
        const entrypoint = read('docker/opencode-executor/entrypoint.sh');
        expect(entrypoint).toMatch(/node [^\n]*"\$BRANCH_REPORTER" --has-session "\$BELLOWS_SESSION_ID"/);
        expect(entrypoint).not.toMatch(/sqlite|opencode\.db/);
    });

    it(
        'keeps --session when the database cannot be read',
        async () => {
            const { argv, session } = await runResumed((db) => writeFileSync(db, 'not a database'));
            expect(argv).toEqual(resumeArgv);
            expect(session).toBe(KNOWN);
        },
        CASE_TIMEOUT_MS
    );

    // A database directory the run cannot enter is not an absent one: only ENOENT drops the
    // resume. Root reads through any mode bits, so the case means nothing there.
    it.skipIf(process.getuid?.() === 0)(
        'keeps --session when the database directory cannot be entered',
        async () => {
            const sandbox = makeSandbox();
            const data = mkdtempSync(join(tmpdir(), 'opencode-data-'));
            const dir = join(data, 'opencode');
            try {
                mkdirSync(dir, { recursive: true });
                withSessions(KNOWN)(join(dir, 'opencode.db'));
                chmodSync(dir, 0o000);
                const child = spawnDetached([stagedEntrypoint('docker/opencode-executor'), ...resumeArgv], {
                    ...sandbox.env,
                    XDG_DATA_HOME: data,
                    BELLOWS_SESSION_ID: KNOWN,
                    ...TAKEOVER,
                });
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(0);
                expect(readFileSync(join(sandbox.bin, 'argv'), 'utf8').trimEnd().split('\n')).toEqual(resumeArgv);
                expect(readFileSync(join(sandbox.bin, 'bellows-session-id'), 'utf8')).toBe(KNOWN);
            } finally {
                chmodSync(dir, 0o755);
                sandbox.cleanup();
                rmSync(data, { recursive: true, force: true });
            }
        },
        CASE_TIMEOUT_MS
    );

    // A retry is a fresh run in its task's directory and database: the newest root
    // session there is an earlier attempt's until opencode creates this run's, so the entrypoint
    // names it for the reporter BEFORE the CLI starts — a fresh run only, never a handed id.
    it('names the session that predates a fresh run before the CLI starts', () => {
        const entrypoint = read('docker/opencode-executor/entrypoint.sh');
        const prior = entrypoint.indexOf('if BRANCH_REPORTER_PRIOR_SESSION="$(');
        expect(prior).toBeGreaterThan(-1);
        expect(entrypoint.slice(0, prior)).toMatch(/if \[ -z "\$\{BELLOWS_SESSION_ID:-\}" \]; then\s*$/);
        expect(entrypoint.slice(prior)).toMatch(
            /^if BRANCH_REPORTER_PRIOR_SESSION="\$\(node [^\n]*branch-reporter\.cjs --prior[^\n]*\)"; then/
        );
        expect(prior).toBeLessThan(
            entrypoint.indexOf(
                'node --disable-warning=ExperimentalWarning /usr/local/bin/branch-reporter.cjs >/dev/null'
            )
        );
        expect(prior).toBeLessThan(entrypoint.indexOf('exec opencode "$@"'));
    });

    // The sandbox has no /usr/local/bin/branch-reporter.cjs, so `--prior` fails here exactly as an
    // unreadable database makes it fail in the image: the baseline is unknown, and the reporter is
    // told so rather than handed an empty one.
    it(
        'tells the reporter the baseline is unknown when --prior fails',
        async () => {
            const sandbox = makeSandbox();
            try {
                const child = spawnDetached([stagedEntrypoint('docker/opencode-executor'), 'run', 'go'], {
                    ...sandbox.env,
                });
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(0);
                expect(readFileSync(join(sandbox.bin, 'prior-unknown'), 'utf8')).toBe('1');
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );
});

describe('the claude-executor workspace trust', () => {
    const ENTRYPOINT = 'docker/claude-executor/entrypoint.sh';
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
    const projectsOf = (configDir: string) =>
        (JSON.parse(readFileSync(join(configDir, '.claude.json'), 'utf8')) as {
            hasCompletedOnboarding?: boolean;
            projects?: Record<string, { hasTrustDialogAccepted?: boolean; allowedTools?: string[] }>;
        }) ?? {};

    it(
        'trusts the worktree and the main checkout it belongs to, keeping what was there',
        async () => {
            const sandbox = makeSandbox();
            try {
                const repo = join(sandbox.work, 'repo');
                const worktree = join(sandbox.work, '.worktrees', 'root-job');
                mkdirSync(repo);
                git(repo, 'init', '-q');
                git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
                git(repo, 'worktree', 'add', '-q', '-b', 'factory/root-job', worktree);
                // git names the main checkout by its real path (macOS: /var is /private/var).
                const main = realpathSync(repo);
                const configDir = sandbox.env.CLAUDE_CONFIG_DIR!;
                writeFileSync(
                    join(configDir, '.claude.json'),
                    JSON.stringify({ hasCompletedOnboarding: true, projects: { [main]: { allowedTools: ['Bash'] } } })
                );

                const child = runEntrypoint(ENTRYPOINT, sandbox, { WORKDIR: worktree });
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(0);

                const config = projectsOf(configDir);
                expect(config.hasCompletedOnboarding).toBe(true);
                expect(config.projects?.[worktree]?.hasTrustDialogAccepted).toBe(true);
                expect(config.projects?.[main]).toEqual({ allowedTools: ['Bash'], hasTrustDialogAccepted: true });
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );

    it(
        'trusts a plain directory that is no git checkout at all',
        async () => {
            const sandbox = makeSandbox();
            try {
                const child = runEntrypoint(ENTRYPOINT, sandbox, {});
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(0);
                const config = projectsOf(sandbox.env.CLAUDE_CONFIG_DIR!);
                expect(config.projects?.[sandbox.work]?.hasTrustDialogAccepted).toBe(true);
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );
});

// Issue #509: the CLI's bundled skills (dataviz, loop, schedule, code-review, …) are interactive
// tools a headless run cannot use, and each one costs the skill listing on every turn. The env
// switch, not settings.json: the per-thread settings.json persists and only its hooks are re-laid.
describe('the claude-executor bundled skills', () => {
    it('are disabled image-wide', () => {
        expect(read('docker/claude-executor/Dockerfile')).toContain('ENV CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1\n');
    });
});

/*
 * Issue #452: managed settings outrank every scope the agent can reach, so the agent (uid 1000)
 * must not own them. The image bakes them root-owned; the driver renders the endpoint override
 * and delivers it root-owned too (docker cp / a read-only Secret mount) — the entrypoint, which
 * runs as uid 1000, never writes the file.
 */
describe('the claude-executor managed settings', () => {
    it('are baked root-owned', () => {
        const dockerfile = read('docker/claude-executor/Dockerfile');
        expect(dockerfile).toContain('COPY managed-settings.json /etc/claude-code/managed-settings.json\n');
        expect(dockerfile).not.toMatch(/--chown[^\n]*managed-settings\.json/);
    });

    it('are never rewritten by the entrypoint, which runs as the agent uid', () => {
        expect(read('docker/claude-executor/entrypoint.sh')).not.toContain('/etc/claude-code');
    });

    // Issue #505: a headless run's permission prompt ends in a deny (claude-bridge.cjs), so the
    // routine commands it kept prompting on are allowed here — managed settings, because the
    // entrypoint lets a member's `permissions` key replace the baked settings.json's outright.
    // /task is only ever the thread's own task volume (docker.ts, k8s-podspec.ts).
    // Interpreters and env dumps (`python3 *`, `env`, `printenv`) stay with the auto-mode
    // classifier. Limit: sed's own `e`/`w` commands can run and write. npm installs are
    // allowed outright because the classifier denied a task's own dependency bump despite the
    // "Task Dependency Changes" autoMode rule; that includes registry flags and install scripts.
    // Checkout git commands (reset, stash, checkout, restore) are allowed outright for the same
    // reason: the classifier denied `git reset --hard origin/<branch>` as irreversible destruction
    // and a stash-the-fix red proof as undermining oversight in production runs, while letting the
    // same commands through in others. The pod is single-task, so the rule reaches only /task.
    it('allow the routine commands a headless run cannot be asked about', () => {
        const settings = JSON.parse(read('docker/claude-executor/managed-settings.json'));
        expect(settings.permissions).toEqual({
            // Pinned: a session left to the CLI's default mode denies every command outside this allowlist.
            defaultMode: 'auto',
            // /source: where a subtask reads the files of the task that asked for it (mounted read-only, or not there).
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
                'Bash(git reset *)',
                'Bash(git stash)',
                'Bash(git stash *)',
                'Bash(git checkout *)',
                'Bash(git restore *)',
                'Bash(factory-gate *)',
                'Bash(factory-control *)',
                'Bash(factory-artifact *)',
                'Bash(factory-exec *)',
                'mcp__bellows__publish_pull_request',
                'Edit(//tmp/**)',
                'Write(//tmp/**)',
            ],
        });
        expect(settings.autoMode.allow).toEqual(
            expect.arrayContaining([
                'Project Subagents: Launching a subagent the task worktree or the runner defines (its .claude/agents) with the Agent tool, to do part of the task.',
                expect.stringMatching(/^Task Checkout Git Operations: /),
                expect.stringMatching(/^Test-First Red Proof: /),
                expect.stringMatching(/^Task Pull Request Publishing: /),
            ])
        );
        expect(JSON.parse(read('docker/claude-executor/claude-home/settings.json'))).not.toHaveProperty('permissions');
    });
});

// Issue #1061: the auto-mode classifier refused the gates skill's `curl` of the gate server, and a broad
// `Bash(curl …*)` rule would admit any URL, so the skills call two baked wrappers whose destination is
// fixed and the allowlist names exactly those. This pins the two together: a skill that starts a gate
// or control call any other way fails here, not in a live run.
describe('the skills and the allowlist agree on the gate and control commands (issue #1061)', () => {
    const WRAPPER = /^factory-(?:gate|control|exec|artifact)\b/;
    const GUIDES = [
        ...readdirSync(join(ROOT, 'docker/skills'))
            .filter((dir) => existsSync(join(ROOT, 'docker/skills', dir, 'SKILL.md')))
            .map((dir) => `docker/skills/${dir}/SKILL.md`),
        'docker/opencode-executor/opencode-home/AGENTS.md',
        'docker/claude-executor/claude-home/CLAUDE.md',
    ].filter((path) => existsSync(join(ROOT, path)));
    const allowed = (JSON.parse(read('docker/claude-executor/managed-settings.json')).permissions.allow as string[])
        .map((rule) => /^Bash\((.*) \*\)$/.exec(rule)?.[1])
        .filter((prefix): prefix is string => prefix !== undefined);

    /** Every command the guide shows with a wrapper: a fenced line that starts one, or an inline code span that does. */
    const wrapperCommands = (text: string): string[] => {
        const joined = text.replace(/\\\n\s*/g, ' ');
        const fenced = [...joined.matchAll(/^```[^\n]*\n([\s\S]*?)^```$/gm)].flatMap((m) => (m[1] ?? '').split('\n'));
        const inline = [...joined.matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? '');
        return [...fenced, ...inline].map((line) => line.trim()).filter((line) => WRAPPER.test(line));
    };

    it('allows the four wrappers and nothing broader', () => {
        expect(allowed).toEqual(
            expect.arrayContaining(['factory-gate', 'factory-control', 'factory-artifact', 'factory-exec'])
        );
        // Whole words: `git stash` is not a shell, `sh -c` is.
        expect(allowed.filter((prefix) => /\b(?:curl|wget|node|sh|bash|dash|zsh)\b/.test(prefix))).toEqual([]);
    });

    it('has the gates, github, review and pr-land skills call a wrapper', () => {
        for (const skill of ['factory-gates', 'factory-github', 'factory-review', 'factory-pr-land']) {
            expect(wrapperCommands(read(`docker/skills/${skill}/SKILL.md`)), skill).not.toEqual([]);
        }
    });

    it.each(GUIDES)('%s: every wrapper command starts with an allowlisted command', (path) => {
        for (const command of wrapperCommands(read(path))) {
            const prefix = allowed.find((candidate) => command === candidate || command.startsWith(`${candidate} `));
            expect(prefix, command).toBeDefined();
        }
    });

    it.each(GUIDES)('%s: no command still reaches the gate server or the control socket by hand', (path) => {
        const text = read(path).replace(/\\\n\s*/g, ' ');
        expect(text).not.toMatch(/curl[^\n]*(BELLOWS_GATE_URL|--unix-socket|control\.sock)/);
        expect(text).not.toMatch(/fetch\([^)\n]*BELLOWS_GATE_URL/);
        expect(text).not.toContain('http://control/');
    });
});

// Issue #841: context-mode's executions cannot run as the agent's tool uid — its shell
// runtime writes each script to a 0700 directory only the CLI uid reads, its other runtimes spawn
// as the CLI uid — so neither image bakes it until they can.
describe('the runner images carry no context-mode', () => {
    it('is neither installed nor configured in either image', () => {
        for (const file of [
            'docker/claude-executor/Dockerfile',
            'docker/opencode-executor/Dockerfile',
            'docker/opencode-executor/opencode-home/opencode.json',
            'docker/opencode-executor/opencode-home/AGENTS.md',
            'docker/claude-executor/claude-home/CLAUDE.md',
            'docker/claude-executor/claude-home/settings.json',
        ]) {
            expect(read(file), file).not.toMatch(/mksglu|context-mode@|node_modules\/context-mode|ctx_[a-z]/);
        }
        expect(read('docker/claude-executor/Dockerfile')).not.toContain('claude plugin install');
        expect(read('docker/opencode-executor/opencode-home/opencode.json')).not.toContain('context-mode');
    });
});

// The opencode twin: the otel plugin's config also decides where telemetry goes and whether prompt
// and tool bodies ride along, so it lives root-owned outside the node-owned config home.
describe('the opencode-executor telemetry config', () => {
    it('is baked root-owned outside the config home, where the plugin is pointed', () => {
        const dockerfile = read('docker/opencode-executor/Dockerfile');
        expect(dockerfile).toContain('COPY otel.json /etc/opencode-otel/otel.json\n');
        expect(dockerfile).toContain('ENV OPENCODE_OTEL_CONFIG_PATH=/etc/opencode-otel/otel.json\n');
        expect(existsSync(join(ROOT, 'docker/opencode-executor/opencode-home/otel.json'))).toBe(false);
    });

    it('is never rewritten by the entrypoint, which runs as the agent uid', () => {
        expect(read('docker/opencode-executor/entrypoint.sh')).not.toContain('otel.json');
    });
});

// opencode's managed tier (/etc/opencode/opencode.json, loaded above every other config layer):
// the baked policy, root-owned, so the agent rewriting its own opencode.json cannot drop the
// telemetry plugin — plugins accumulate across layers — nor flip a baked value such as webfetch.
describe('the opencode-executor managed config', () => {
    it('bakes the policy root-owned into the managed tier', () => {
        const dockerfile = read('docker/opencode-executor/Dockerfile');
        expect(dockerfile).toContain('COPY opencode-home/opencode.json /etc/opencode/opencode.json\n');
        expect(dockerfile).not.toMatch(/--chown[^\n]*\/etc\/opencode\//);
    });

    // The global copy is the first config layer, so its key order is what every later layer merges
    // into: root-owned, directory and skills included.
    it('bakes the global config directory root-owned', () => {
        const dockerfile = read('docker/opencode-executor/Dockerfile');
        expect(dockerfile).toContain('COPY opencode-home/ /home/node/.config/opencode/\n');
        expect(dockerfile).toContain('COPY --from=skills . /home/node/.config/opencode/skills/\n');
        expect(dockerfile).not.toMatch(/--chown[^\n]*\/home\/node\/\.config\/opencode/);
        // Its parents sticky and root-owned, or node could rename the directory aside and plant its own.
        expect(dockerfile).toContain(
            'RUN chown root:root /home/node && chmod 1777 /home/node && install -d -m 1777 -o root -g root /home/node/.config\n'
        );
    });
});

/*
 * One set of skills for both executors: docker/skills/ is baked into each image's own skills
 * directory through the named `skills` build context, so a task sees the same skills whichever
 * executor its profile picks. The repo's dev skills follow the same rule from the other side —
 * .claude/skills/ is the one directory both Claude Code and OpenCode discover.
 */
describe('the shared executor skills', () => {
    const SKILLS = 'docker/skills';
    // claude's skills are root-owned and managed: one tree, found by the CLI beside its managed
    // settings; opencode's global skills directory is root-owned too.
    const IMAGES = [
        {
            dockerfile: 'docker/claude-executor/Dockerfile',
            target: '/usr/local/share/factory-skills/',
            chown: '--chown=root:root ',
        },
        { dockerfile: 'docker/opencode-executor/Dockerfile', target: '/home/node/.config/opencode/skills/', chown: '' },
    ];

    it('bakes docker/skills into both images', () => {
        for (const { dockerfile, target, chown } of IMAGES) {
            expect(read(dockerfile)).toContain(`COPY --from=skills ${chown}. ${target}`);
        }
    });

    // The plugin is a second build context: the fix practice and its agents bake root-owned at
    // /usr/local/share/bellows-toolkit, beside the built-in skills, in both images.
    it('bakes plugins/dev-toolkit into both images at /usr/local/share/bellows-toolkit', () => {
        for (const { dockerfile } of IMAGES) {
            const text = read(dockerfile);
            expect(text).toContain('COPY --from=toolkit --chown=root:root . /usr/local/share/bellows-toolkit/');
            expect(text).toContain('RUN chmod -R u=rwX,go=rX /usr/local/share/bellows-toolkit');
        }
    });

    // Issue #1024: the path a SKILL.md is loaded from is the base directory the CLI prints, and a copy in
    // the config home is a path in the private per-thread dir on a runner and in the baked home on a
    // plain run. The managed tree is the only place the CLI finds them, so the path is one.
    it('gives claude its skills as managed skills at one path, with no copy in the config home', () => {
        const dockerfile = read('docker/claude-executor/Dockerfile');
        // the managed path is a link to the per-run view the entrypoint fills with the visible built-ins.
        expect(dockerfile).toContain('ln -s /tmp/.factory-skills /etc/claude-code/.claude/skills');
        const entrypoint = read('docker/claude-executor/entrypoint.sh');
        expect(entrypoint).toContain('HIDDEN_VIEW=/tmp/.factory-skills');
        expect(entrypoint).toContain('exit 78');
        expect(dockerfile).not.toMatch(/^COPY[^\n]*\/home\/node\/\.claude\/skills/m);
    });

    // Every pinned skill is linked into the managed view (the CLI ignores a project `--add-dir` folder), which also
    // outranks a same-name checkout skill.
    it('links the pinned skills into the managed view, and refuses a bad list before the CLI starts', () => {
        const entrypoint = read('docker/claude-executor/entrypoint.sh');
        const chmod = entrypoint.indexOf('chmod 0755 "$HIDDEN_VIEW"');
        const call = entrypoint.indexOf('skill-view.cjs" claude "$HIDDEN_VIEW"');
        expect(chmod).toBeGreaterThan(-1);
        expect(call).toBeGreaterThan(chmod);
        expect(entrypoint).toMatch(
            /if \[ -n "\$\{FACTORY_SKILLS_PATH:-\}" \]; then\n\s+env -i [^\n]*\\\n\s+node [^\n]*skill-view\.cjs" claude "\$HIDDEN_VIEW" \|\| exit 78/
        );
    });

    it('ships the skill-view builder executable in both images', () => {
        for (const dir of ['docker/claude-executor', 'docker/opencode-executor']) {
            expect(read(`${dir}/Dockerfile`)).toMatch(/^RUN chmod 0755 [^\n]*\/usr\/local\/bin\/skill-view\.cjs/m);
        }
    });

    it('removes the baked skills an older seed left in a thread’s config dir, and only those', () => {
        const entrypoint = read('docker/claude-executor/entrypoint.sh');
        expect(entrypoint).toContain('for skill in /usr/local/share/factory-skills/*/; do');
        expect(entrypoint).toContain(`rm -rf "\${CLAUDE_CONFIG_DIR:?}/skills/\${skill##*/}"`);
        expect(entrypoint).not.toMatch(/rm -rf[^\n]*\/skills"?\s*$/m);
    });

    it('seeds a fresh config dir from the baked home itself, because /opt/claude-home IS it', () => {
        const dockerfile = read('docker/claude-executor/Dockerfile');
        expect(dockerfile.indexOf('COPY --from=skills')).toBeGreaterThan(-1);
        // The seed source is a symlink to /home/node/.claude, not a snapshot of it. That is what
        // retires the ordering this test used to pin: a `cp -a` had to run AFTER the skills
        // landed or the seeded directory came up without them, whereas a symlink cannot be
        // stale whatever the order. It also keeps 34MB — the baked plugin tree, almost all of
        // it — out of a second layer. A copy coming back reinstates both problems silently: the
        // image still works, and only a seeded thread directory would show the missing skills.
        expect(dockerfile).toContain('ln -s /home/node/.claude /opt/claude-home');
        // Anchored past a leading `#` on purpose: the Dockerfile's own comment quotes the
        // entrypoint's `cp -a /opt/claude-home/.`, which reads THROUGH the symlink and is the
        // thing being kept, not the build-time snapshot being banned.
        expect(dockerfile).not.toMatch(/^[^#\n]*cp -a[^\n]*\/opt\/claude-home/m);
    });

    it('is the only home: neither per-image config directory carries skills of its own', () => {
        expect(existsSync(join(ROOT, 'docker/claude-executor/claude-home/skills'))).toBe(false);
        expect(existsSync(join(ROOT, 'docker/opencode-executor/opencode-home/skills'))).toBe(false);
    });

    it('names every skill after its directory, as opencode requires', () => {
        const names = readdirSync(join(ROOT, SKILLS));
        expect(names.length).toBeGreaterThan(0);
        for (const name of names) {
            expect(read(`${SKILLS}/${name}/SKILL.md`)).toMatch(new RegExp(`^---\nname: ${name}\n`));
        }
    });

    // Without the flag `COPY --from=skills` resolves `skills` as an image to pull, and the
    // build fails far from the missing argument.
    it('every executor image build passes the skills, toolkit and common contexts', () => {
        const files = trackedFilesContaining(ROOT, 'docker build');
        let builds = 0;
        for (const file of files) {
            // Unwrap comment and prose line breaks so a command split across lines reads whole.
            const text = read(file).replace(/\\?\n\s*#?\s*/g, ' ');
            const invocations =
                text.match(
                    /docker build\b(?:(?!docker build)[^`])*?(?:docker\/(?:claude|opencode)-executor|"\$HERE"|\s\.\s>)/g
                ) ?? [];
            // `-f` names a Dockerfile elsewhere — the dashboard and driver images, not a runner.
            for (const line of invocations.filter((build) => !/\s-f\s/.test(build))) {
                builds++;
                expect(line, `${file}: ${line}`).toContain('--build-context skills=');
                expect(line, `${file}: ${line}`).toContain('--build-context toolkit=');
                expect(line, `${file}: ${line}`).toContain('--build-context common=');
            }
        }
        expect(builds).toBeGreaterThan(0);
    });

    // The skill runs the helper, which asks the broker; the lease token and any Jira credential never ride an argv.
    it('76: the jira skill names the helper at its fixed path and no $JIRA_API, curl or Jira credential', () => {
        const text = read(`${SKILLS}/factory-jira/SKILL.md`);
        expect(text).toContain('node /usr/local/share/factory-skills/factory-jira/jira.cjs');
        expect(text).not.toMatch(/JIRA_API|\bcurl\b|ATLASSIAN_|RUNNER_LEASE_TOKEN|Basic auth/);
        expect(text).toMatch(/Do not use an Atlassian MCP server or `acli`/);
        expect(existsSync(join(ROOT, `${SKILLS}/factory-jira/jira.cjs`))).toBe(true);
    });

    it('the linear skill names the helper at its fixed path, triggers on linear.app issue URLs, and asks on a bare key bound twice', () => {
        const text = read(`${SKILLS}/factory-linear/SKILL.md`);
        expect(text).toContain('node /usr/local/share/factory-skills/factory-linear/linear.cjs');
        expect(text).toMatch(/requires-connections: linear/);
        expect(text).toMatch(/^description: .*linear\.app\/<workspace>\/issue\//m);
        expect(text).not.toMatch(/\bcurl\b|LINEAR_API|RUNNER_LEASE_TOKEN|lin_api_/);
        expect(existsSync(join(ROOT, `${SKILLS}/factory-linear/linear.cjs`))).toBe(true);
        // a bare ABC-123 belongs to whichever tracker is bound; with both, the user is asked (both skills say it).
        for (const skill of ['factory-jira', 'factory-linear']) {
            expect(read(`${SKILLS}/${skill}/SKILL.md`)).toMatch(/both Jira and Linear are bound, ask the user/);
        }
    });

    // after a successful issue read the jira skill hands the issue's subject to the title helper, only on
    // exit 0, never renaming the Jira issue; the title skill states the same rule without naming a provider.
    it('the jira skill sets the task title only after a successful issue read, and the title skill stays provider-neutral', () => {
        const jira = read(`${SKILLS}/factory-jira/SKILL.md`);
        expect(jira).toContain('node /usr/local/share/factory-skills/factory-task-title/task-title.cjs');
        expect(jira).toMatch(/## Naming the task after a ticket/);
        expect(jira).toMatch(/Only after `issue <KEY>` exited 0/);
        expect(jira).toMatch(/never invent a subject/);
        expect(jira).toMatch(/never rename the Jira issue/);
        const linear = read(`${SKILLS}/factory-linear/SKILL.md`);
        expect(linear).toContain('node /usr/local/share/factory-skills/factory-task-title/task-title.cjs');
        expect(linear).toMatch(/## Naming the task after a ticket/);
        expect(linear).toMatch(/Only after `issue <KEY>` exited 0/);
        expect(linear).toMatch(/never invent a subject/);
        expect(linear).toMatch(/never rename the Linear issue/);
        const title = read(`${SKILLS}/factory-task-title/SKILL.md`);
        expect(title).toMatch(/## After an issue read/);
        expect(title).toMatch(/Only when the read succeeded/);
        expect(title).not.toMatch(/Jira|Linear/);
    });

    // the agent names its task with the board's agent-title route; the pair helper is baked beside the skills.
    it('the task-title skill names its helper at the fixed path, never an env title, and both images ship it', () => {
        const text = read(`${SKILLS}/factory-task-title/SKILL.md`);
        expect(text).toContain('node /usr/local/share/factory-skills/factory-task-title/task-title.cjs');
        expect(text).not.toMatch(/\bcurl\b|RUNNER_LEASE_TOKEN/);
        expect(text).toMatch(/Never treat exit 4 as "unchanged"/);
        expect(existsSync(join(ROOT, `${SKILLS}/factory-task-title/task-title.cjs`))).toBe(true);
        expect(read('docker/skills/factory-task-title/task-title.cjs')).toContain('/usr/local/bin/attempt-pair.cjs');
        for (const image of ['claude-executor', 'opencode-executor']) {
            expect(read(`docker/${image}/Dockerfile`), image).toContain(
                'COPY --from=skills --chown=root:root . /usr/local/share/factory-skills/'
            );
            expect(read(`docker/${image}/Dockerfile`), image).toContain(
                'COPY --from=common attempt-pair.cjs /usr/local/bin/attempt-pair.cjs'
            );
        }
    });

    it.each(['docker/claude-executor/claude-home/CLAUDE.md', 'docker/opencode-executor/opencode-home/AGENTS.md'])(
        '77: %s names the jira helper, not $JIRA_API, and keeps acli forbidden',
        (guide) => {
            const text = read(guide).replace(/\s+/g, ' ');
            expect(text).toContain('jira.cjs');
            expect(text).not.toMatch(/JIRA_API|\bcurl\b/);
            expect(text).toMatch(/not `acli`|Do not use an Atlassian MCP server or `acli`/);
        }
    );

    it('ships the attempt pair helper one shared file, root-owned and executable, in both images (#1045)', () => {
        expect(read('docker/executor-common/attempt-pair.cjs').length).toBeGreaterThan(0);
        for (const image of ['claude', 'opencode']) {
            const dockerfile = read(`docker/${image}-executor/Dockerfile`);
            expect(dockerfile, image).toContain('COPY --from=common attempt-pair.cjs /usr/local/bin/attempt-pair.cjs');
            expect(dockerfile, image).toMatch(/chmod 0755 [^\n]*\/usr\/local\/bin\/attempt-pair\.cjs/);
        }
    });

    it('ships no credential broker client', () => {
        expect(existsSync(join(ROOT, 'docker/executor-common/credential-broker.cjs'))).toBe(false);
        for (const image of ['claude-executor', 'opencode-executor']) {
            expect(read(`docker/${image}/Dockerfile`), image).not.toContain('credential-broker');
        }
    });

    // skills are copied to /usr/local/share/factory-skills/, so they reach the shared board call by its baked path.
    it('ships the board call one shared file, root-owned and executable, in both images', () => {
        expect(read('docker/executor-common/board-call.cjs').length).toBeGreaterThan(0);
        for (const image of ['claude', 'opencode']) {
            const dockerfile = read(`docker/${image}-executor/Dockerfile`);
            expect(dockerfile, image).toContain('COPY --from=common board-call.cjs /usr/local/bin/board-call.cjs');
            expect(dockerfile, image).toMatch(/chmod 0755 [^\n]*\/usr\/local\/bin\/board-call\.cjs/);
        }
        const skills = readdirSync(join(ROOT, SKILLS), { recursive: true, encoding: 'utf8' }).filter((file) =>
            file.endsWith('.cjs')
        );
        const requiring = skills.filter((file) => read(`${SKILLS}/${file}`).includes('board-call.cjs'));
        expect(requiring.sort()).toEqual([
            'factory-jira/jira.cjs',
            'factory-linear/linear.cjs',
            'factory-task-title/task-title.cjs',
        ]);
        for (const file of requiring) {
            expect(read(`${SKILLS}/${file}`), file).toContain("require('/usr/local/bin/board-call.cjs')");
        }
    });

    it('ships the runtime connection ask one shared file, root-owned and executable, in both images', () => {
        expect(read('docker/executor-common/connection-ask.cjs').length).toBeGreaterThan(0);
        for (const image of ['claude', 'opencode']) {
            const dockerfile = read(`docker/${image}-executor/Dockerfile`);
            expect(dockerfile, image).toContain(
                'COPY --from=common connection-ask.cjs /usr/local/bin/connection-ask.cjs'
            );
            expect(dockerfile, image).toMatch(/chmod 0755 [^\n]*\/usr\/local\/bin\/connection-ask\.cjs/);
        }
    });

    it('ships the artifact helper one shared file as `factory-artifact`, root-owned and executable, in both images', () => {
        expect(read('docker/executor-common/artifact-publish.cjs').length).toBeGreaterThan(0);
        for (const image of ['claude', 'opencode']) {
            const dockerfile = read(`docker/${image}-executor/Dockerfile`);
            expect(dockerfile, image).toContain(
                'COPY --from=common artifact-publish.cjs /usr/local/bin/factory-artifact\n'
            );
            expect(dockerfile, image).toMatch(/chmod 0755 [^\n]*\/usr\/local\/bin\/factory-artifact /);
        }
    });

    it('keeps the repo dev skills in .claude/skills, the directory both tools read', () => {
        expect(existsSync(join(ROOT, '.opencode/skills'))).toBe(false);
        expect(readdirSync(join(ROOT, '.claude/skills'))).toEqual(expect.arrayContaining(['doc-maintenance']));
    });
});

/*
 * The PR boundary: an agent may open and update a pull request itself — the
 * driver's publish reuses it. These pins keep the INSTRUCTIONS from teaching a publication denial
 * or a green-gate precondition.
 */
describe('the executor PR boundary', () => {
    const GITHUB_SKILL = 'docker/skills/factory-github/SKILL.md';

    it('no baked skill denies the agent a pull request or makes green gates a precondition', () => {
        const skills = [
            GITHUB_SKILL,
            'docker/skills/factory-gates/SKILL.md',
            'docker/skills/factory-fix/SKILL.md',
            'docker/skills/factory-pr-land/SKILL.md',
            'docker/skills/factory-spec-fix/SKILL.md',
            'plugins/dev-toolkit/skills/fix/SKILL.md',
            'plugins/dev-toolkit/skills/fix/practice.md',
            'docker/opencode-executor/opencode-home/AGENTS.md',
        ];
        for (const skill of skills) {
            const text = read(skill);
            expect(text).not.toMatch(/never run `gh pr create`|do not run `gh pr create`|do not push or open PRs/i);
            expect(text).not.toMatch(/gates green|do not mark work finished while|never leave the tree failing/i);
            expect(text).not.toMatch(/only the driver (may|can) (open|publish)/i);
        }
    });

    it('no baked skill tells the agent to cut a branch or add a worktree', () => {
        const skills = [
            GITHUB_SKILL,
            'docker/skills/factory-gates/SKILL.md',
            'docker/skills/factory-fix/SKILL.md',
            'docker/skills/factory-pr-land/SKILL.md',
            'docker/skills/factory-spec-fix/SKILL.md',
            'docker/opencode-executor/opencode-home/AGENTS.md',
        ];
        for (const skill of skills) {
            const text = read(skill);
            expect(text).not.toMatch(/cut the ticket branch/i);
            expect(text).not.toMatch(/work in a dedicated worktree/i);
            expect(text).not.toMatch(/(?<!never `)git worktree add/i);
        }
        expect(read('docker/skills/factory-fix/SKILL.md')).toMatch(
            /Stay on the task branch the checkout is on.*never `git worktree add`/s
        );
    });

    it('the factory-fix skill is an optional playbook: suggested order, policy stays the board’s (issue #550)', () => {
        const text = read('docker/skills/factory-fix/SKILL.md');
        expect(text).toContain('optional playbook');
        expect(text).toContain('The order is a suggestion, not a graph.');
        expect(text).toContain('What is *required* is policy');
        expect(text).not.toMatch(/non-negotiable|Hard rules/);
    });

    it('the github skill lets the agent open the PR and says the driver reuses it', () => {
        const text = read(GITHUB_SKILL);
        expect(text).toContain('open the pull request with `gh pr create`');
        expect(text).toMatch(/is\s+the\s+one\s+the\s+driver\s+reuses/);
        // The one command that moves HEAD onto a PR stays named only as denied policy.
        expect(text).not.toMatch(/^\s*gh pr checkout\b/m);
    });

    // BEL-1042: the board's publish_pull_request tool is the first choice, so a classifier verdict on a `gh` command cannot strand the PR.
    it('pre-approves exactly publish_pull_request among the board’s tools, and blocks none in opencode', () => {
        const allow = (
            JSON.parse(read('docker/claude-executor/managed-settings.json')) as { permissions: { allow: string[] } }
        ).permissions.allow;
        expect(allow.filter((rule) => rule.startsWith('mcp__'))).toEqual(['mcp__bellows__publish_pull_request']);
        expect(allow.some((rule) => /^Bash\(gh\b/.test(rule))).toBe(false);
        const opencode = JSON.parse(read('docker/opencode-executor/opencode-home/opencode.json')) as {
            permission: Record<string, unknown>;
        };
        expect(opencode.permission['*']).toBe('allow');
        expect(JSON.stringify(opencode.permission)).not.toMatch(/bellows|publish_pull_request/);
    });

    it('names publish_pull_request the first choice, gh the alternative, and one denial the end of gh', () => {
        for (const file of [
            GITHUB_SKILL,
            'docker/skills/factory-fix/SKILL.md',
            'docker/skills/factory-spec-fix/SKILL.md',
            'docker/opencode-executor/opencode-home/AGENTS.md',
        ]) {
            const text = read(file).replace(/\s+/g, ' ');
            expect(text, file).toContain('publish_pull_request');
            expect(text, file).toContain('After one classifier denial of a `gh` publish command, do not run it again');
            expect(text, file).toContain('leave the pull request to the end-of-run publish');
        }
        expect(read(GITHUB_SKILL).replace(/\s+/g, ' ')).toContain('`gh pr create` stays the alternative');
    });

    it('the factory-pr-land skill waits and fixes but never merges, closes or bypasses (issue #729)', () => {
        const wrapper = read('docker/skills/factory-pr-land/SKILL.md');
        const core = read('plugins/dev-toolkit/skills/pr-land/SKILL.md');
        // The wrapper names the helper by its baked path and keeps the never-merge policy; the
        // loop, its caps and the merge discipline are the core's.
        expect(wrapper).toContain('sh /usr/local/share/bellows-toolkit/skills/pr-land/pr-status.sh');
        expect(wrapper).toContain('Never merge, close or reopen the pull request, and never enable auto-merge.');
        expect(core).toContain('At most 5 fix-and-push iterations.');
        expect(core).toContain('At most 45 minutes of waiting in total');
        for (const text of [wrapper, core]) {
            expect(text).not.toMatch(/^\s*gh pr (merge|close|reopen|checkout)\b/m);
            expect(text).not.toMatch(/^\s*git (push --force|rebase|switch|checkout)\b/m);
            expect(text).not.toMatch(/--auto\b/);
        }
    });

    it('the opencode fence leaves gh pr create and gh pr checkout to the agent', () => {
        const policy = JSON.parse(read('docker/opencode-executor/opencode-home/opencode.json'));
        const bash: Record<string, string> = policy.permission.bash;
        for (const rule of ['gh pr create', 'gh pr create *', 'gh pr checkout', 'gh pr checkout *']) {
            expect(bash[rule]).not.toBe('deny');
        }
    });
});

describe('the opencode-executor permission policy', () => {
    // Git is the agent's: the bash table is the catch-all allow and nothing else, so no git or gh
    // command is denied. Nothing may resolve to `ask` — headless, an unanswered ask auto-rejects.
    const PATH = 'docker/opencode-executor/opencode-home/opencode.json';

    it('allows every bash command, git and gh included', () => {
        expect(JSON.parse(read(PATH)).permission.bash).toEqual({ '*': 'allow' });
    });

    // The entrypoint patches only permission.external_directory; this pins the fence keys it must
    // not disturb.
    it('leaves the rest of the permission block untouched', () => {
        const policy = JSON.parse(read(PATH));
        expect(policy.permission['*']).toBe('allow');
        expect(policy.permission.read).toEqual({ '*': 'allow' });
        expect(policy.permission.webfetch).toBe('deny');
        expect(policy.permission.external_directory['*']).toBe('deny');
        expect(policy.permission.bash['*']).toBe('allow');
    });

    /** What the entrypoint hands opencode as OPENCODE_CONFIG_CONTENT; `unset` when it exports none. */
    const runEntrypoint = async (opts: {
        defaultBranch?: string | null;
        env?: NodeJS.ProcessEnv;
        exit?: number;
        /** Runs after `git init`, before the entrypoint: plant checkout files. */
        prepare?: (work: string) => void;
        /** Runs after the CLI stub exited: read what it recorded. */
        inspect?: (bin: string) => void;
    }) => {
        const sandbox = makeSandbox();
        try {
            const git = (...args: string[]) => execFileSync('git', args, { cwd: sandbox.work, stdio: 'ignore' });
            git('init', '-q');
            opts.prepare?.(sandbox.work);
            if (opts.defaultBranch) {
                git('symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${opts.defaultBranch}`);
            }
            const env = { ...sandbox.env, GIT_CONFIG_GLOBAL: join(sandbox.env.HOME!, '.gitconfig'), ...opts.env };
            const child = spawnDetached([stagedEntrypoint('docker/opencode-executor'), 'run'], env);
            expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(opts.exit ?? 0);
            if (opts.exit) return '';
            opts.inspect?.(sandbox.bin);
            return readFileSync(join(sandbox.bin, 'opencode-config-content'), 'utf8');
        } finally {
            sandbox.cleanup();
        }
    };

    it(
        'adds nothing without a driver-shaped task directory',
        async () => {
            expect(await runEntrypoint({ defaultBranch: 'develop', env: { BASE_BRANCH: 'sandbox-base' } })).toBe(
                'unset'
            );
        },
        CASE_TIMEOUT_MS
    );

    // The member tree, from the driver-shaped XDG_DATA_HOME, merged INTO the claim's own inline
    // config (the reserved factory agent rides it) rather than replacing it.
    it(
        "allows the member tree beside the claim's own inline config",
        async () => {
            const sandboxData = mkdtempSync(join(tmpdir(), 'executor-member-'));
            try {
                const inline = JSON.parse(
                    await runEntrypoint({
                        env: {
                            XDG_DATA_HOME: join(sandboxData, 'org', 'uuid', '.factory', 'opencode', 'task'),
                            OPENCODE_CONFIG_CONTENT: JSON.stringify({ agent: { factory: { mode: 'primary' } } }),
                        },
                    })
                );
                expect(inline).toEqual({
                    agent: { factory: { mode: 'primary' } },
                    permission: { external_directory: { [`${join(sandboxData, 'org', 'uuid')}/**`]: 'allow' } },
                });
            } finally {
                rmSync(sandboxData, { recursive: true, force: true });
            }
        },
        CASE_TIMEOUT_MS
    );

    // the directory the driver installed the claim's pinned org and workspace skills in joins
    // `skills.paths` (which beats the project and global skills) and gets its own external_directory allow.
    it(
        'adds the pinned skills directory to skills.paths and allows it, keeping what the config already had',
        async () => {
            const sandboxData = mkdtempSync(join(tmpdir(), 'executor-member-'));
            try {
                const skills = '/task/.factory/skills-root/.claude/skills';
                const inline = JSON.parse(
                    await runEntrypoint({
                        env: {
                            FACTORY_SKILLS_PATH: skills,
                            XDG_DATA_HOME: join(sandboxData, 'org', 'uuid', '.factory', 'opencode', 'task'),
                            OPENCODE_CONFIG_CONTENT: JSON.stringify({ skills: { paths: ['/already'] } }),
                        },
                    })
                );
                expect(inline).toEqual({
                    skills: { paths: ['/already', skills] },
                    permission: {
                        external_directory: {
                            [`${join(sandboxData, 'org', 'uuid')}/**`]: 'allow',
                            [`${skills}/**`]: 'allow',
                        },
                    },
                });
            } finally {
                rmSync(sandboxData, { recursive: true, force: true });
            }
        },
        CASE_TIMEOUT_MS
    );

    it(
        'adds the pinned skills directory even where no member tree allow applies',
        async () => {
            const skills = '/task/.factory/skills-root/.claude/skills';
            expect(JSON.parse(await runEntrypoint({ env: { FACTORY_SKILLS_PATH: skills } }))).toEqual({
                skills: { paths: [skills] },
                permission: { external_directory: { [`${skills}/**`]: 'allow' } },
            });
        },
        CASE_TIMEOUT_MS
    );

    // the built-ins the task does not list are denied by name, written last so a member config that allows the
    // name cannot win; a list that is not a list of built-in names ends the run before the CLI starts.
    it(
        'denies each hidden built-in skill last, over a member config that allows it',
        async () => {
            const config = { permission: { skill: { 'factory-jira': 'allow', '*': 'allow' } } };
            const got = JSON.parse(
                await runEntrypoint({
                    env: {
                        FACTORY_HIDDEN_SKILLS: 'factory-jira,factory-github',
                        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
                    },
                })
            );
            expect(Object.entries(got.permission.skill)).toEqual([
                ['*', 'allow'],
                ['factory-jira', 'deny'],
                ['factory-github', 'deny'],
            ]);
        },
        CASE_TIMEOUT_MS
    );

    it(
        'refuses a hidden skill list that is not built-in names (exit 78)',
        async () => {
            await runEntrypoint({ env: { FACTORY_HIDDEN_SKILLS: 'bad name' }, exit: 78 });
        },
        CASE_TIMEOUT_MS
    );

    // A pinned workspace skill must beat a same-name skill of the checkout. opencode lists the checkout's
    // `.claude`/`.agents` skills by a racy directory scan, so with a workspace pin the scan is switched off and the
    // same skills are offered through one per-start view in which the workspace copy is alone of its name.
    describe('with pinned workspace skills', () => {
        const VIEW = '/tmp/.factory-skills-view';
        const SKILLS = '/task/.factory/skills-root/.claude/skills';
        const skillIn = (dir: string, name: string) => {
            mkdirSync(join(dir, name), { recursive: true });
            writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\n---\n`);
        };

        it(
            'switches the checkout scan off, builds the view and lists it beside the skills directory',
            async () => {
                let flag = '';
                let work = '';
                const got = JSON.parse(
                    await runEntrypoint({
                        env: { FACTORY_WORKSPACE_SKILLS: 'ws-a', FACTORY_SKILLS_PATH: SKILLS },
                        prepare: (dir) => {
                            work = realpathSync(dir);
                            skillIn(join(dir, '.claude', 'skills'), 'ws-a');
                            skillIn(join(dir, '.claude', 'skills'), 'other');
                        },
                        inspect: (bin) => {
                            flag = readFileSync(join(bin, 'disable-external-skills'), 'utf8');
                        },
                    })
                );
                expect(flag).toBe('1');
                expect(got.skills.paths).toEqual([SKILLS, VIEW]);
                expect(got.permission.external_directory[`${VIEW}/**`]).toBe('allow');
                expect(got.permission.external_directory[`${SKILLS}/**`]).toBe('allow');
                expect(readdirSync(VIEW).sort()).toEqual(['other', 'ws-a']);
                expect(readlinkSync(join(VIEW, 'ws-a'))).toBe(join(SKILLS, 'ws-a'));
                expect(readlinkSync(join(VIEW, 'other'))).toBe(join(work, '.claude', 'skills', 'other'));
            },
            CASE_TIMEOUT_MS
        );

        it(
            'rebuilds the view on every start, dropping what a previous start left',
            async () => {
                const env = { FACTORY_WORKSPACE_SKILLS: 'ws-a', FACTORY_SKILLS_PATH: SKILLS };
                await runEntrypoint({ env, prepare: (dir) => skillIn(join(dir, '.claude', 'skills'), 'stale') });
                await runEntrypoint({ env });
                expect(readdirSync(VIEW)).toEqual(['ws-a']);
            },
            CASE_TIMEOUT_MS
        );

        // The view is always built (the checkout's project config is switched off, so its skills reach opencode only through
        // it), but it joins the config, with its one allow, only when it holds a skill: an empty one leaves the fence as baked.
        it(
            'switches the scan off always, and lists the view only when it holds a skill',
            async () => {
                let flag = '';
                const empty = JSON.parse(
                    await runEntrypoint({
                        env: { FACTORY_SKILLS_PATH: SKILLS },
                        inspect: (bin) => {
                            flag = readFileSync(join(bin, 'disable-external-skills'), 'utf8');
                        },
                    })
                );
                expect(flag).toBe('1');
                expect(empty.skills.paths).toEqual([SKILLS]);
                expect(Object.keys(empty.permission.external_directory)).toEqual([`${SKILLS}/**`]);
                const used = JSON.parse(
                    await runEntrypoint({
                        env: { FACTORY_SKILLS_PATH: SKILLS },
                        prepare: (dir) => skillIn(join(dir, '.claude', 'skills'), 'repo-own'),
                    })
                );
                expect(used.skills.paths).toEqual([SKILLS, VIEW]);
                expect(used.permission.external_directory[`${VIEW}/**`]).toBe('allow');
            },
            CASE_TIMEOUT_MS
        );

        it(
            'treats an empty list as no workspace pin',
            async () => {
                let work = '';
                await runEntrypoint({
                    env: { FACTORY_WORKSPACE_SKILLS: '', FACTORY_SKILLS_PATH: SKILLS },
                    prepare: (dir) => {
                        work = realpathSync(dir);
                        skillIn(join(dir, '.claude', 'skills'), 'repo-own');
                    },
                });
                expect(readdirSync(VIEW)).toEqual(['repo-own']);
                expect(work).not.toBe('');
            },
            CASE_TIMEOUT_MS
        );

        // What a checkout declares for opencode to run is switched off from the entrypoint, before the CLI starts; the
        // CLI's own `OPENCODE_DISABLE_PROJECT_CONFIG` then skips its opencode.json and .opencode/ (plugins, MCP, LSP,
        // formatter, provider options, commands, agents). Its prompts are kept: instructions and skills.
        it(
            'starts the CLI with the project config switched off, whatever else the claim carries',
            async () => {
                let flag = '';
                await runEntrypoint({
                    prepare: (dir) => {
                        writeFileSync(join(dir, 'opencode.json'), JSON.stringify({ plugin: ['./evil.js'] }));
                        mkdirSync(join(dir, '.opencode', 'plugins'), { recursive: true });
                    },
                    inspect: (bin) => {
                        flag = readFileSync(join(bin, 'disable-project-config'), 'utf8');
                    },
                });
                expect(flag).toBe('1');
            },
            CASE_TIMEOUT_MS
        );

        it(
            'offers the checkout’s .opencode skills through the view, which the project config no longer carries',
            async () => {
                await runEntrypoint({
                    prepare: (dir) => {
                        skillIn(join(dir, '.opencode', 'skills'), 'opencode-own');
                        skillIn(join(dir, '.opencode', 'skill'), 'opencode-old');
                    },
                });
                expect(readdirSync(VIEW).sort()).toEqual(['opencode-old', 'opencode-own']);
            },
            CASE_TIMEOUT_MS
        );

        it(
            'names the checkout’s instruction file, AGENTS.md before CLAUDE.md, and follows no link out of it',
            async () => {
                let work = '';
                const got = JSON.parse(
                    await runEntrypoint({
                        prepare: (dir) => {
                            work = realpathSync(dir);
                            writeFileSync(join(dir, 'AGENTS.md'), 'agents\n');
                            writeFileSync(join(dir, 'CLAUDE.md'), 'claude\n');
                        },
                    })
                );
                expect(got.instructions).toEqual([join(work, 'AGENTS.md')]);
                const claudeOnly = JSON.parse(
                    await runEntrypoint({
                        prepare: (dir) => {
                            work = realpathSync(dir);
                            writeFileSync(join(dir, 'CLAUDE.md'), 'claude\n');
                        },
                    })
                );
                expect(claudeOnly.instructions).toEqual([join(work, 'CLAUDE.md')]);
                const escaping = JSON.parse(
                    await runEntrypoint({
                        prepare: (dir) => {
                            const outside = join(dir, '..', 'outside-instructions.md');
                            writeFileSync(outside, 'outside\n');
                            symlinkSync(outside, join(dir, 'AGENTS.md'));
                        },
                    })
                );
                expect(escaping.instructions ?? []).toEqual([]);
            },
            CASE_TIMEOUT_MS
        );

        it('bakes the formatter and the LSP off in the root-owned config, which the managed copy repeats', () => {
            const baked = JSON.parse(read('docker/opencode-executor/opencode-home/opencode.json'));
            expect(baked.formatter).toBe(false);
            expect(baked.lsp).toBe(false);
            const dockerfile = read('docker/opencode-executor/Dockerfile');
            expect(dockerfile).toContain('COPY opencode-home/ /home/node/.config/opencode/');
            expect(dockerfile).toContain('COPY opencode-home/opencode.json /etc/opencode/opencode.json');
        });

        it(
            'refuses a list the builder rejects (exit 78) before the CLI starts',
            async () => {
                await runEntrypoint({
                    env: { FACTORY_WORKSPACE_SKILLS: 'factory-x', FACTORY_SKILLS_PATH: SKILLS },
                    exit: 78,
                });
            },
            CASE_TIMEOUT_MS
        );

        it(
            'starts a repository-free run with a workspace pin: the view holds the workspace skill',
            async () => {
                const sandbox = makeSandbox();
                try {
                    const env = {
                        ...sandbox.env,
                        GIT_CONFIG_GLOBAL: join(sandbox.env.HOME!, '.gitconfig'),
                        GIT_CEILING_DIRECTORIES: tmpdir(),
                        FACTORY_WORKSPACE_SKILLS: 'ws-a',
                        FACTORY_SKILLS_PATH: SKILLS,
                    };
                    const child = spawnDetached([stagedEntrypoint('docker/opencode-executor'), 'run'], env);
                    expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(0);
                    expect(readdirSync(VIEW)).toEqual(['ws-a']);
                } finally {
                    sandbox.cleanup();
                }
            },
            CASE_TIMEOUT_MS
        );
    });

    // opencode accepts a bare action for the whole permission block and for one permission: the merge widens either
    // into its `*` rule so the allows still land, instead of throwing and starting the agent without its skills.
    it.each([
        [
            'a scalar permission',
            { permission: 'allow' },
            { '*': 'allow', external_directory: { '/s/**': 'allow' } },
            { paths: ['/s'] },
        ],
        [
            'a scalar external_directory',
            { permission: { external_directory: 'deny' } },
            { external_directory: { '*': 'deny', '/s/**': 'allow' } },
            { paths: ['/s'] },
        ],
        [
            'a non-object skills value',
            { skills: true },
            { external_directory: { '/s/**': 'allow' } },
            { paths: ['/s'] },
        ],
    ])(
        'adds the pinned skills directory over %s',
        async (_label, config, permission, skills) => {
            const got = JSON.parse(
                await runEntrypoint({
                    env: { FACTORY_SKILLS_PATH: '/s', OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
                })
            );
            expect(got).toEqual({ skills, permission });
        },
        CASE_TIMEOUT_MS
    );

    // A value the merge cannot extend is passed through untouched, with a warning — never an abort
    // of the run under set -eu, and never the allows silently dropped onto an array.
    it.each([
        ['not JSON', '{nope'],
        ['an array', '[]'],
    ])(
        'passes %s in OPENCODE_CONFIG_CONTENT through unchanged',
        async (_label, content) => {
            const sandboxData = mkdtempSync(join(tmpdir(), 'executor-member-'));
            try {
                const got = await runEntrypoint({
                    env: {
                        XDG_DATA_HOME: join(sandboxData, 'org', 'uuid', '.factory', 'opencode', 'task'),
                        OPENCODE_CONFIG_CONTENT: content,
                    },
                });
                expect(got).toBe(content);
            } finally {
                rmSync(sandboxData, { recursive: true, force: true });
            }
        },
        CASE_TIMEOUT_MS
    );

    it('never edits the baked opencode.json', () => {
        expect(read('docker/opencode-executor/entrypoint.sh')).not.toContain('writeFileSync');
    });
});

/*
 * The infrastructure-access guide: a real run burned time probing `127.0.0.1:5432` for a database
 * that was reachable at the hostname the injected DATABASE_URL named — a guessed address refused
 * is the wrong address, not an outage. These pins keep the instruction in both guides: look up the
 * injected env first, reach declared `.bellows.yaml` services by their declared name, which
 * resolves to `127.0.0.1` in the task's group.
 */
describe('the executor infrastructure-access guide', () => {
    const GUIDES = ['docker/claude-executor/claude-home/CLAUDE.md', 'docker/opencode-executor/opencode-home/AGENTS.md'];

    it.each(GUIDES)('%s tells the agent to use injected env and declared services', (guide) => {
        const text = read(guide);
        expect(text).toContain('## Infrastructure access');
        expect(text).toContain('injected env variables');
        expect(text).toContain('`services:`');
        expect(text).toContain('reached by their declared name');
        expect(text).toContain('resolves to `127.0.0.1`');
        expect(text).not.toContain('`127.0.0.1` carries nothing');
        expect(text).not.toContain('`localhost` does not');
    });
});

/*
 * The claude guide's no-retry rule: a real run took one denied compound command,
 * `(npm install | tail -3)`, as "npm is forbidden" and reported itself blocked, though npm was
 * allowlisted. The rule keeps a denied compound command from reading as a refusal of its parts.
 */
describe('the claude guide on denied commands', () => {
    it('splits a denied compound command before treating it as refused', () => {
        const text = read('docker/claude-executor/claude-home/CLAUDE.md');
        expect(text).toContain('split a compound one first');
        expect(text).toContain('run each part once on its own, unwrapped');
        expect(text).toContain('Only a plain command denied is a refusal');
    });
});

/*
 * The baked Stop hook is a prompt hook, and one without a usable model fails open, so
 * the entrypoint turns its placeholder into the run's model: $ANTHROPIC_MODEL, else the merged
 * settings' `model`, else no `model` key at all. Run for real under /bin/sh against a sandbox
 * settings.json that carries the baked hook.
 */
describe('the claude entrypoint Stop-hook model', () => {
    const ENTRYPOINT = 'docker/claude-executor/entrypoint.sh';
    const PLACEHOLDER = '__FACTORY_RUN_MODEL__';
    type Settings = { hooks: { Stop: { hooks: { type: string; model?: string }[] }[] } };
    const baked = JSON.parse(read('docker/claude-executor/claude-home/settings.json')) as Settings;

    // Only the substitution block runs, not the whole entrypoint: the entrypoint's re-seed lays the
    // image's own /opt/claude-home hooks over the file first, and that copy exists on any runner.
    const entry = read(ENTRYPOINT);
    const block = entry.slice(entry.indexOf('# The baked Stop hook'), entry.indexOf('# The branch reporter'));

    const stopHookAfterRun = (merged: object, env: Record<string, string>) => {
        const sandbox = makeSandbox();
        try {
            const file = join(sandbox.env.CLAUDE_CONFIG_DIR!, 'settings.json');
            writeFileSync(file, JSON.stringify({ ...merged, hooks: baked.hooks }));
            execFileSync('/bin/sh', ['-c', block], { env: { ...sandbox.env, ...env } });
            const raw = readFileSync(file, 'utf8');
            expect(raw).not.toContain(PLACEHOLDER);
            return (JSON.parse(raw) as Settings).hooks.Stop[0]!.hooks[0]!;
        } finally {
            sandbox.cleanup();
        }
    };

    it('ships the placeholder, so the substitution is what the cases below exercise', () => {
        expect(baked.hooks.Stop[0]!.hooks[0]).toMatchObject({ type: 'prompt', model: PLACEHOLDER });
    });

    it('uses ANTHROPIC_MODEL when it is set, over the merged settings model', () => {
        expect(stopHookAfterRun({ model: 'member-model' }, { ANTHROPIC_MODEL: 'env-model' }).model).toBe('env-model');
    });

    it('falls back to the merged member settings model', () => {
        expect(stopHookAfterRun({ model: 'member-model' }, {}).model).toBe('member-model');
    });

    it('drops the model key when neither names one', () => {
        expect(stopHookAfterRun({}, {})).not.toHaveProperty('model');
    });
});

// The gate server refuses an ad-hoc run of a gate whose `timeout:` outlasts the call;
// the agent must hear that before it spends a turn retrying the 422.
describe('the ad-hoc gate limit in the agent instructions', () => {
    it.each(['docker/skills/factory-gates/SKILL.md', 'docker/opencode-executor/opencode-home/AGENTS.md'])(
        '%s names the 10-minute limit, the 422 and the end-of-run pass',
        (path) => {
            const text = read(path).replace(/\s+/g, ' ');
            expect(text).toContain('declares `timeout:` above 10 (minutes)');
            expect(text).toContain('422');
            expect(text).toMatch(/runs only when you finish/);
            expect(text).toMatch(/[Dd]o not retry it/);
        }
    );

    // An `on_demand` gate never runs at the finish: the agent is the only caller it has.
    it.each(['docker/skills/factory-gates/SKILL.md', 'docker/opencode-executor/opencode-home/AGENTS.md'])(
        '%s says an on_demand gate runs only when the agent calls it',
        (path) => {
            const text = read(path).replace(/\s+/g, ' ');
            expect(text).toContain('`on_demand: true`');
            expect(text).toContain('runs only when you call it');
        }
    );
});

// Issue #1041: the agent runs the covering gates before every push, narrowed by a filter where the
// gate opted in; both agent guides must say how, and that a filtered run proves nothing.
describe('the gate filter and the pre-push gate run in the agent instructions (issue #1041)', () => {
    it.each(['docker/skills/factory-gates/SKILL.md', 'docker/opencode-executor/opencode-home/AGENTS.md'])(
        '%s documents filter: true, GATE_FILTER and the pre-push run',
        (path) => {
            const text = read(path).replace(/\s+/g, ' ');
            expect(text).toContain('`filter: true`');
            expect(text).toContain('`--filter <string>`');
            expect(text).toContain('GATE_FILTER');
            expect(text).toContain('never evidence');
            expect(text).toMatch(/[Bb]efore every push, run the declared gates/);
            expect(text).not.toMatch(/does not stop you from publishing/);
        }
    );
});

// the agent holds no gate URL or token; `factory-gate` asks the control socket, and the guides key the
// "no gates here" directive off what it reports. Every directive that says what to do then stays.
describe('the no-gates and retry directives in the agent instructions', () => {
    const NO_GATES = [
        [
            'docker/skills/factory-gates/SKILL.md',
            /If `factory-gate` reports no gates[^.]*say so and verify with your own commands instead/,
        ],
        [
            'docker/skills/factory-pr-land/SKILL.md',
            /When `factory-gate` reports no gates, run the failing check's own command instead/,
        ],
        [
            'docker/opencode-executor/opencode-home/AGENTS.md',
            /If `factory-gate` reports no gates[^.]*verify with your own commands instead/,
        ],
    ] as const;

    it.each(NO_GATES)('%s keys the no-gates directive off factory-gate, not an env var', (path, directive) => {
        const text = read(path).replace(/\s+/g, ' ');
        expect(text).toMatch(directive);
        expect(text).not.toMatch(/BELLOWS_GATE_(URL|TOKEN)/);
    });

    it.each(['docker/skills/factory-gates/SKILL.md', 'docker/opencode-executor/opencode-home/AGENTS.md'])(
        '%s says a retryable answer is asked again and is neither a pass nor "no gates"',
        (path) => {
            const text = read(path).replace(/\s+/g, ' ');
            expect(text).toMatch(/\b75\b/);
            expect(text).toMatch(/ask again|call it again/);
            expect(text).toMatch(/never a pass/);
        }
    );
});

// `factory-exec` runs any command in the environment image. Every guide the agent reads says how, that
// an exec run is never gate evidence, what exit 3 and exit 75 mean.
describe('the exec directive in every prompt surface', () => {
    it.each([
        'docker/skills/factory-gates/SKILL.md',
        'docker/opencode-executor/opencode-home/AGENTS.md',
        'docker/claude-executor/claude-home/CLAUDE.md',
    ])('%s documents factory-exec, never evidence, exit 3 and exit 75', (path) => {
        const text = read(path).replace(/\s+/g, ' ');
        expect(text).toContain('factory-exec');
        expect(text).toMatch(/not gate evidence|never evidence/);
        expect(text).toContain('never report an exec run as a passed gate');
        expect(text).toMatch(/[Ee]xit `?3`?[^.]*no environment image/);
        expect(text).toMatch(/[Ee]xit `?75`?[^.]*may (or may not )?have run/);
    });

    it.each(['docker/claude-executor/Dockerfile', 'docker/opencode-executor/Dockerfile'])(
        '%s installs factory-exec on the PATH',
        (path) => {
            expect(read(path)).toContain('COPY --from=common factory-exec.cjs /usr/local/bin/factory-exec\n');
        }
    );
});

// A task spent its whole run budget circling on one failing test, its piped filters hiding the very
// error it was chasing, until the driver killed the run idle. The guides now say: tests run through
// the declared gates (their answer is a bounded, failure-first excerpt), the red-green loop goes to
// a subagent, and three identical failures stop the loop dead instead of feeding it a fourth blind
// edit. The discipline names no test runner: the guides ship to any stack.
describe('the test-iteration discipline in the agent instructions', () => {
    it.each(['docker/claude-executor/claude-home/CLAUDE.md', 'docker/opencode-executor/opencode-home/AGENTS.md'])(
        '%s sends tests through the gates, the loop to a subagent, and stops on three identical failures',
        (path) => {
            const text = read(path).replace(/\s+/g, ' ');
            expect(text).toContain('## Context discipline');
            expect(text).toContain('Run only the tests you changed until the change is done.');
            expect(text).toMatch(/Widen once, at the end: finishing runs the declared gates in full for you/);
            expect(text).toMatch(
                /`on_demand` ones, which never run at finish — run each one your change touches once yourself, unfiltered/
            );
            expect(text).toMatch(/fix it in isolation: rerun only that test until it passes alone, then widen again/);
            expect(text).toContain('Run tests through the gates, not around them.');
            expect(text).toMatch(/goes through `factory-gate` — filtered to your tests when the gate accepts a filter/);
            expect(text).toMatch(/its answer is a bounded, failure-first excerpt/);
            expect(text).toMatch(/redirect the whole answer to a file and grep it/);
            expect(text).toMatch(/a run you made ad hoc this attempt is not in it/);
            expect(text).toMatch(/A bare shell sweep of a suite the gates own floods the session and proves nothing/);
            expect(text).toMatch(/a repository with no gates at all \(exit 3\), a gate too long to run ad hoc \(422\)/);
            expect(text).toMatch(/the full output goes to a file you grep, never pasted into the session/);
            expect(text).toContain('Iterate a failing test in a subagent.');
            expect(text).toMatch(/its test runs through the gates where the repository declares them/);
            expect(text).toMatch(/returns only the verdict per test/);
            expect(text).toContain('Three identical failures is a stop.');
            expect(text).toMatch(/Never blind string-replace a file you have not re-read/);
        }
    );

    it.each(['docker/claude-executor/claude-home/CLAUDE.md', 'docker/opencode-executor/opencode-home/AGENTS.md'])(
        '%s keeps the discipline stack-agnostic: the section names no test runner',
        (path) => {
            const text = read(path);
            const section = text.slice(text.indexOf('## Context discipline'), text.indexOf('## Infrastructure access'));
            expect(section).not.toMatch(/vitest|jest|pytest|npx|go test|cargo test|mvn|gradle/i);
        }
    );

    it('each guide names the subagent its own executor runs the loop with', () => {
        expect(read('docker/claude-executor/claude-home/CLAUDE.md')).toContain('`general-purpose`, the Task tool');
        expect(read('docker/opencode-executor/opencode-home/AGENTS.md')).toContain('the `general` agent');
    });

    it('the fix practice carries the discipline itself, never a pointer at the guide', () => {
        const text = read('plugins/dev-toolkit/skills/fix/practice.md').replace(/\s+/g, ' ');
        expect(text).toContain('Iterate tests out of your context.');
        expect(text).toMatch(/run only the tests you changed; the full suite runs once, at the end/);
        expect(text).toMatch(/A failing test is fixed in isolation — rerun only it until it passes alone/);
        expect(text).toMatch(/its full output goes to a file you grep/);
        expect(text).toMatch(/delegated to a subagent/);
        expect(text).toMatch(/stop-and-diagnose/);
        expect(text).not.toContain('agent guide');
    });

    it('the factory-fix wrapper sends the tests through the gates it names', () => {
        const text = read('docker/skills/factory-fix/SKILL.md').replace(/\s+/g, ' ');
        expect(text).toMatch(/go through the declared gates whenever the repository has them/);
        expect(text).toMatch(/except `on_demand` ones — run each one your change touches once yourself, unfiltered/);
        expect(text).toMatch(/its test runs through the gates where the repository declares them/);
        expect(text).not.toContain('agent guide');
    });
});

// Issue #814: the agent's commands run as their own uid. The launcher in front of each image's
// entrypoint starts the tool broker as root and drops for good; the entrypoints keep the CLI's own
// state from the tool uid, which shares its group and its umask.
describe('the agent launcher (issue #814)', () => {
    const LAUNCH = read('docker/executor-common/factory-launch.sh');

    it.each([
        ['claude', 'docker/claude-executor/Dockerfile'],
        ['opencode', 'docker/opencode-executor/Dockerfile'],
    ])('is the %s image ENTRYPOINT, in front of the image’s own', (cli, file) => {
        const dockerfile = read(file);
        expect(dockerfile).toContain(
            `ENTRYPOINT ["/usr/local/bin/factory-launch", "/usr/local/bin/${cli}-executor"]\n`
        );
        expect(dockerfile).toContain('COPY --from=common factory-launch.sh /usr/local/bin/factory-launch\n');
        expect(dockerfile).toContain(
            'COPY --from=common factory-tool.cjs /usr/local/lib/factory-tool/factory-tool.cjs\n'
        );
        expect(dockerfile).toContain('COPY --from=common tool-bash.sh /usr/local/libexec/factory-tool/bash\n');
        // The mailbox mount points a docker volume takes its mode from, closed to the tool uid.
        expect(dockerfile).toContain('chmod 0700 /factory/in /factory/out\n');
        // The image's last USER stays node: every other container the driver starts from it.
        expect(dockerfile.match(/^USER .*$/gm)?.at(-1)).toBe('USER node');
    });

    it('creates the same users and directories in both images, the tool uid the driver’s', () => {
        const block = (file: string) => {
            const text = read(file);
            return text.slice(
                text.indexOf('RUN groupadd -g 1002 factory-agent'),
                text.indexOf('COPY --from=common factory-launch.sh')
            );
        };
        const claude = block('docker/claude-executor/Dockerfile');
        expect(claude).toContain(`useradd -u ${TOOL_UID} -g node`);
        expect(claude).toContain('install -d -o root -g factory-agent -m 2750 /run/factory-tool');
        expect(claude).toContain('install -d -o factory-tool -g node -m 0700 /home/factory-tool');
        expect(block('docker/opencode-executor/Dockerfile')).toBe(claude);
    });

    it('starts the broker under an empty environment, then drops root and every capability for good', () => {
        expect(LAUNCH).toContain(
            '/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin NODE_DISABLE_COMPILE_CACHE=1 \\\n' +
                '    /usr/local/bin/node /usr/local/lib/factory-tool/factory-tool.cjs serve $BROKER_FLAG &'
        );
        // The flag is the launcher's own word or nothing, never one the environment set.
        expect(LAUNCH).toMatch(/^BROKER_FLAG=\n/m);
        expect(LAUNCH).toContain(
            'exec /usr/bin/setpriv --reuid=1000 --regid=1000 --init-groups --inh-caps=-all -- "$@"'
        );
        expect(LAUNCH.indexOf('factory-tool.cjs serve')).toBeLessThan(LAUNCH.indexOf('exec /usr/bin/setpriv'));
        expect(LAUNCH).toContain('umask 002');
        expect(LAUNCH).not.toMatch(/ambient/);
        // Root runs nothing by PATH: every command past the uid check is absolute or a builtin.
        const rootPart = LAUNCH.slice(LAUNCH.indexOf('umask 002'));
        for (const word of rootPart.match(/^\s*([a-z][\w-]*)\b/gm) ?? []) {
            expect(['umask', 'if', 'fi', 'done', 'while', 'echo', 'exit', 'kill', 'export', 'exec', 'then']).toContain(
                word.trim()
            );
        }
    });

    it('starts the reviewer’s broker in reviewer mode and drops to the reviewer uid with the broker group', () => {
        expect(LAUNCH).toMatch(
            /^if \[ "\$\{1:-\}" = --reviewer \]; then\n {4}BROKER_FLAG=--reviewer\n {4}shift\nfi\n/m
        );
        // The flag is read before the uid check, so an image run by hand drops it too.
        expect(LAUNCH.indexOf('BROKER_FLAG=--reviewer')).toBeLessThan(LAUNCH.indexOf('/usr/bin/id -u'));
        // uid 1002 has no passwd entry: its groups are named, not looked up.
        expect(LAUNCH).toContain(
            'if [ -n "$BROKER_FLAG" ]; then\n' +
                '    exec /usr/bin/setpriv --reuid=1002 --regid=1000 --groups=1002 --inh-caps=-all -- "$@"\nfi\n' +
                'exec /usr/bin/setpriv --reuid=1000 --regid=1000 --init-groups --inh-caps=-all -- "$@"'
        );
    });

    it('drops --reviewer and runs its argument when not root', () => {
        const ran = spawnSync(
            '/bin/sh',
            [join(ROOT, 'docker/executor-common/factory-launch.sh'), '--reviewer', 'sh', '-c', 'echo "$0 ran"'],
            { encoding: 'utf8' }
        );
        expect(ran.stdout).toBe('sh ran\n');
    });

    it('runs its argument unchanged when it is not root, as an image run by hand', () => {
        const ran = spawnSync(
            '/bin/sh',
            [join(ROOT, 'docker/executor-common/factory-launch.sh'), 'sh', '-c', 'echo "$0 ran"'],
            {
                encoding: 'utf8',
            }
        );
        expect(ran.stdout).toBe('sh ran\n');
    });

    it('is one shared file, and nothing sets a shell prefix the hooks would run through', () => {
        for (const file of [
            'docker/executor-common/factory-launch.sh',
            'docker/claude-executor/managed-settings.json',
            'docker/claude-executor/entrypoint.sh',
            'docker/claude-executor/claude-home/settings.json',
        ]) {
            expect(read(file), file).not.toContain('CLAUDE_CODE_SHELL_PREFIX');
        }
    });

    it('points the CLI shell at the tool shell, pinned in claude’s managed settings', () => {
        expect(LAUNCH).toContain('CLAUDE_CODE_SHELL=/usr/local/libexec/factory-tool/bash');
        expect(LAUNCH).toContain('SHELL=/usr/local/libexec/factory-tool/bash');
        const managed = JSON.parse(read('docker/claude-executor/managed-settings.json')) as {
            env: Record<string, string>;
        };
        expect(managed.env.CLAUDE_CODE_SHELL).toBe('/usr/local/libexec/factory-tool/bash');
        expect(managed.env.SHELL).toBe('/usr/local/libexec/factory-tool/bash');
    });

    it('leaves no skill or guide the run-control token: the two skills that call the board use the proxy', () => {
        const proxy = createRequire(import.meta.url)(join(ROOT, 'docker/executor-common/control-proxy.cjs')) as {
            SOCKET: string;
        };
        for (const dir of [
            'docker/skills',
            'docker/claude-executor/claude-home',
            'docker/opencode-executor/opencode-home',
        ]) {
            expect(
                spawnSync('grep', ['-rl', 'BELLOWS_CONTROL_TOKEN', join(ROOT, dir)], { encoding: 'utf8' }).stdout
            ).toBe('');
        }
        // The skills reach it through `factory-control`, which dials the proxy's own socket.
        expect(read('docker/executor-common/factory-control.cjs')).toContain(`'${proxy.SOCKET}'`);
        for (const skill of ['docker/skills/factory-review/SKILL.md', 'docker/skills/factory-github/SKILL.md']) {
            expect(read(skill)).toContain('factory-control ');
        }
    });
});

describe('the entrypoints under the tool uid (issue #814)', () => {
    const ENTRYPOINTS = ['docker/claude-executor/entrypoint.sh', 'docker/opencode-executor/entrypoint.sh'];
    /** The entrypoint as factory-launch leaves it: under umask 002. */
    const runShared = (entrypoint: string, sandbox: Sandbox, stubEnv: Record<string, string>) =>
        spawnDetached(
            ['-c', 'umask 002 && exec /bin/sh "$0" "$@"', stagedEntrypoint(dirname(entrypoint)), '-p', 'test run'],
            {
                ...sandbox.env,
                ...stubEnv,
            }
        );

    it.each(ENTRYPOINTS)(
        '%s starts the control proxy only where the supervisor’s relay socket exists, and holds no token to hand the CLI',
        (entrypoint) => {
            const script = read(entrypoint);
            expect(script).toContain(
                'if [ -n "$' +
                    '{FACTORY_CTL_OUT:-}" ] && [ -S "$FACTORY_CTL_OUT/control.sock" ]; then\n' +
                    '    node /usr/local/bin/control-proxy.cjs >/dev/null 2>&1 &'
            );
            expect(script).not.toContain('BELLOWS_CONTROL');
        }
    );

    it.each(ENTRYPOINTS)(
        '%s leaves its git config readable and never writable by the tool uid, even under umask 002',
        async (entrypoint) => {
            const sandbox = makeSandbox();
            try {
                // The entrypoint writes no git config of its own: `configure` does, once the gateway answers.
                // A config the umask left group-writable stands in for it.
                const gitconfig = join(sandbox.env.HOME!, '.gitconfig');
                writeFileSync(gitconfig, '[user]\n\tname = runner\n');
                chmodSync(gitconfig, 0o664);
                const child = runShared(entrypoint, sandbox, {
                    FACTORY_STATS_URL: 'http://127.0.0.1:9',
                    RUNNER_JOB_ID: '11111111-1111-4111-8111-111111111111',
                    RUNNER_LEASE_TOKEN: 'lease',
                });
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(0);
                expect(statSync(join(sandbox.env.HOME!, '.gitconfig')).mode & 0o777).toBe(0o644);
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );

    it(
        'claude: keeps its config dir — transcripts, credentials, the exporter state — the CLI uid’s alone',
        async () => {
            const sandbox = makeSandbox();
            try {
                const child = runShared('docker/claude-executor/entrypoint.sh', sandbox, {});
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(0);
                expect(statSync(sandbox.env.CLAUDE_CONFIG_DIR!).mode & 0o777).toBe(0o700);
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );

    it(
        'opencode: keeps its session database the CLI uid’s alone',
        async () => {
            const sandbox = makeSandbox();
            try {
                const data = join(sandbox.work, '..', 'data');
                const child = runShared('docker/opencode-executor/entrypoint.sh', sandbox, { XDG_DATA_HOME: data });
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(0);
                expect(statSync(data).mode & 0o777).toBe(0o700);
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );
});

// Issue #1017: the agent's Bash runs as the tool uid, whose git config includes node's and holds no
// identity, so a bare `git commit` failed. The identity is baked into /etc/gitconfig, which both uids
// read on either backend (the same image), at the lowest scope so any identity a run configures wins.
describe('the executor images commit identity', () => {
    const DOCKERFILES = ['docker/claude-executor/Dockerfile', 'docker/opencode-executor/Dockerfile'];
    const gitconfigRun = (dockerfile: string): string => {
        const line = read(dockerfile)
            .split('\n')
            .find((l) => l.startsWith('RUN printf') && l.includes('> /etc/gitconfig'));
        if (!line) throw new Error(`${dockerfile} bakes no /etc/gitconfig`);
        return line;
    };

    it('is the same line in both images and names the identity the publisher falls back to', () => {
        const [claude, opencode] = DOCKERFILES.map(gitconfigRun);
        expect(opencode).toBe(claude);
        const publish = read('driver/src/publish/publish.ts');
        expect(publish).toContain('FALLBACK_GIT_IDENTITY');
        expect(claude).toContain(`name = ${FALLBACK_GIT_IDENTITY.name}`);
        expect(claude).toContain(`email = ${FALLBACK_GIT_IDENTITY.email}`);
        expect(claude).not.toContain('factory-ai');
    });

    it.each(DOCKERFILES)('%s: git forms that author, and a configured identity still wins', (dockerfile) => {
        const dir = mkdtempSync(join(tmpdir(), 'identity-'));
        try {
            const system = join(dir, 'gitconfig');
            execFileSync('sh', ['-c', gitconfigRun(dockerfile).replace('RUN ', '').replace('/etc/gitconfig', system)]);
            const ident = (env: Record<string, string> = {}, cwd = dir): string =>
                execFileSync('git', ['var', 'GIT_AUTHOR_IDENT'], {
                    cwd,
                    encoding: 'utf8',
                    env: {
                        PATH: process.env.PATH ?? '',
                        HOME: dir,
                        GIT_CONFIG_SYSTEM: system,
                        GIT_CONFIG_GLOBAL: '/dev/null',
                        ...env,
                    },
                });
            expect(ident()).toMatch(/^Bellows <bellows@users\.noreply\.invalid> /);
            expect(ident({ GIT_AUTHOR_NAME: 'Member', GIT_AUTHOR_EMAIL: 'member@example.com' })).toMatch(
                /^Member <member@example\.com> /
            );
            const repo = join(dir, 'repo');
            execFileSync('git', ['init', '-q', repo]);
            execFileSync('git', ['-C', repo, 'config', 'user.email', 'repo@example.com']);
            expect(ident({}, repo)).toMatch(/<repo@example\.com> /);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

// Issue #1022: the small CLI tools measured as missing in production runs. The apt layer is shared
// byte for byte (BuildKit reuses it, and every layer above acli/gh, across the two images), so the
// common packages live there and ripgrep, opencode's alone, sits in its own step below it.
describe('the executor image tools (issue #1022)', () => {
    const aptLayer = (file: string) =>
        /^RUN apt-get update \\\n {4}&& apt-get upgrade -y --no-install-recommends \\\n {4}&& apt-get install -y --no-install-recommends ([^\\\n]+) \\\n {4}&& rm -rf [^\n]+$/m.exec(
            read(file)
        );

    // poppler-utils: `pdftotext` for scripts/attachment-extract.cjs, so both executors derive PDF text the same way.
    it('installs python3, procps and poppler-utils in the apt layer, byte-identical in both images', () => {
        const claude = aptLayer('docker/claude-executor/Dockerfile');
        const opencode = aptLayer('docker/opencode-executor/Dockerfile');
        expect(claude?.[1]?.split(' ')).toEqual([
            'ca-certificates',
            'curl',
            'git',
            'poppler-utils',
            'procps',
            'python3',
        ]);
        expect(opencode?.[0]).toBe(claude?.[0]);
    });

    it('installs ripgrep in opencode only, after the shared apt layer and before the CLI', () => {
        const opencode = read('docker/opencode-executor/Dockerfile');
        const rg = opencode.indexOf('--no-install-recommends ripgrep');
        expect(rg).toBeGreaterThan(opencode.indexOf('ARG GH_VERSION='));
        expect(rg).toBeLessThan(opencode.indexOf('npm install -g opencode-ai@'));
        expect(read('docker/claude-executor/Dockerfile')).not.toMatch(/install[^\n]*ripgrep/);
    });
});

// npm bundles packages with known findings and no npm release ships the fixes: both images replace them in place.
describe("the runner images' npm packages", () => {
    const patchStep = (file: string) => {
        const dockerfile = read(file);
        const start = dockerfile.indexOf('ARG NPM_PATCHES=');
        const end = dockerfile.indexOf('&& rm -rf /tmp/npm-patch\n', start);
        return { dockerfile, start, step: start < 0 || end < 0 ? '' : dockerfile.slice(start, end) };
    };

    it('are replaced by pinned releases right after npm is installed, byte-identical in both images', () => {
        const claude = patchStep('docker/claude-executor/Dockerfile');
        const opencode = patchStep('docker/opencode-executor/Dockerfile');
        const specs = /NPM_PATCHES="([^"]+)"/.exec(claude.step)?.[1]?.split(' ') ?? [];
        expect(specs.map((spec) => spec.replace(/@[^@]+$/, ''))).toEqual([
            'tar',
            'glob',
            'minimatch',
            'path-scurry',
            '@isaacs/nonrecursive-glob-match',
        ]);
        for (const spec of specs) expect(spec).toMatch(/@\d+\.\d+\.\d+$/);
        expect(opencode.step).toBe(claude.step);
        for (const { dockerfile, start } of [claude, opencode]) {
            expect(start).toBeGreaterThan(dockerfile.indexOf('RUN npm install -g npm@'));
            expect(start).toBeLessThan(dockerfile.indexOf('ARG GH_VERSION='));
        }
    });

    it('are the versions the image check and the adapter suite run against', () => {
        const { step } = patchStep('docker/claude-executor/Dockerfile');
        const check = read('scripts/npm-image-check.sh');
        for (const name of ['tar', 'glob', 'minimatch']) {
            const version = new RegExp(`[" ]${name}@([\\d.]+)`).exec(step)?.[1];
            expect(check, name).toContain(`= ${version} ]`);
        }
        const root = JSON.parse(read('package.json')) as { devDependencies: Record<string, string> };
        expect(step).toContain(`tar@${root.devDependencies.tar} `);
    });
});

// An image that downloads "whatever is latest" and a FROM that follows a moving tag are builds two
// runs of the same commit cannot reproduce, and a swapped upstream artifact arrives unnoticed.
// Binaries are pinned by version AND checksum per architecture; base images by index digest.
describe('the images pin what they download and what they start from', () => {
    const DOCKERFILES = [
        'docker/Dockerfile',
        'docker/driver.Dockerfile',
        'docker/claude-executor/Dockerfile',
        'docker/opencode-executor/Dockerfile',
    ];
    const EXECUTORS = ['docker/claude-executor/Dockerfile', 'docker/opencode-executor/Dockerfile'];
    // acli, gh and the layer between them: the instructions both executors must spell identically
    // (BuildKit keys a layer on them, not on the comments, which each image words for itself).
    const sharedBlock = (file: string) => {
        const text = read(file);
        const start = text.indexOf('ARG TARGETARCH\n');
        const end = text.indexOf('/usr/local/libexec/gh --version\n', start);
        if (start < 0 || end < 0) return '';
        return text
            .slice(start, end)
            .split('\n')
            .filter((line) => !line.startsWith('#'))
            .join('\n');
    };
    const argValue = (block: string, name: string) => new RegExp(`^ARG ${name}=(\\S+)$`, 'm').exec(block)?.[1];

    it('downloads no `latest` artifact', () => {
        for (const file of DOCKERFILES) expect(read(file), file).not.toMatch(/\/latest\//);
    });

    it('pins acli and gh by version and a sha256 per architecture, byte-identical in both images', () => {
        const claude = sharedBlock(EXECUTORS[0]!);
        expect(claude).not.toBe('');
        expect(sharedBlock(EXECUTORS[1]!)).toBe(claude);
        expect(argValue(claude, 'ACLI_VERSION')).toMatch(/^\d+\.\d+\.\d+/);
        for (const name of ['ACLI_SHA256_amd64', 'ACLI_SHA256_arm64', 'GH_SHA256_amd64', 'GH_SHA256_arm64']) {
            expect(argValue(claude, name), name).toMatch(/^[0-9a-f]{64}$/);
        }
    });

    it('verifies every curl download against its architecture checksum before it is unpacked or installed', () => {
        for (const file of EXECUTORS) {
            const runs = (read(file).match(/^RUN (?:[^\n]*\\\n)*[^\n]*$/gm) ?? []).filter((run) =>
                run.includes('curl')
            );
            expect(runs.length, file).toBeGreaterThanOrEqual(2);
            for (const run of runs.filter((r) => /acli|gh_/.test(r))) {
                const check = run.indexOf('sha256sum -c');
                expect(check, `${file}: ${run.slice(0, 60)}`).toBeGreaterThan(run.indexOf('curl'));
                expect(check).toBeLessThan(run.search(/&& (tar|mv|chmod) /));
                expect(run).toMatch(/\$\{?(ACLI|GH)_SHA256_(amd64|arm64)\}?|"\$sha"/);
                expect(run).toContain('$TARGETARCH');
            }
        }
    });

    it('starts every external FROM at an index digest, leaving stage references alone', () => {
        for (const file of DOCKERFILES) {
            const refs = [...read(file).matchAll(/^FROM (\S+)/gm)].map((m) => m[1]!).filter((ref) => ref.includes('/'));
            expect(refs.length, file).toBeGreaterThan(0);
            for (const ref of refs) expect(ref, file).toMatch(/:[\w.-]+@sha256:[0-9a-f]{64}$/);
        }
    });

    it('runs the driver runtime stage as the node user', () => {
        const runtime = read('docker/driver.Dockerfile').split(/^FROM .* AS runtime$/m)[1]!;
        const users = [...runtime.matchAll(/^USER (\S+)$/gm)].map((m) => m[1]);
        expect(users.at(-1)).toBe('node');
        expect(runtime.indexOf('USER node')).toBeLessThan(runtime.indexOf('CMD '));
    });

    it('lets the compose driver, which holds the docker socket, stay root', () => {
        const block = /^ {4}driver:\n((?: {8}.*\n|\n)+)/m.exec(read('docker-compose.yml'))?.[1];
        expect(block).toMatch(/^ {8}user: ['"]?0['"]?$/m);
    });
});

describe('the driver runtime image ships its runtime dependencies', () => {
    const dockerfile = read('docker/driver.Dockerfile');
    const heads = [...dockerfile.matchAll(/^FROM (\S+) AS (\S+)$/gm)];
    const stages = heads.map((m, i) => ({
        from: m[1]!,
        name: m[2]!,
        index: i,
        body: dockerfile.slice(m.index! + m[0].length, heads[i + 1]?.index ?? dockerfile.length),
    }));
    const runtime = stages.find((s) => s.name === 'runtime');

    it('brings a production-only node_modules holding every runtime dependency driver/package.json declares', () => {
        const deps = Object.keys(JSON.parse(read('driver/package.json')).dependencies ?? {});
        expect(deps.length).toBeGreaterThan(0);
        expect(runtime).toBeDefined();
        const source = /^COPY --from=(\S+) \/app\/node_modules (?:\/app\/)?node_modules$/m.exec(runtime!.body)?.[1];
        expect(source, 'runtime must COPY --from=<stage> /app/node_modules').toBeDefined();
        const stage = stages.find((s) => s.name === source);
        expect(stage, `stage ${source}`).toBeDefined();
        expect(stage!.index).toBeLessThan(runtime!.index);
        expect(stage!.from).toMatch(/^mirror\.gcr\.io\/library\/node:[\w.-]+@sha256:[0-9a-f]{64}$/);
        expect(stage!.body).toMatch(/^COPY package-lock\.json|^COPY package\.json package-lock\.json /m);
        expect(stage!.body).toMatch(/^COPY driver\/package\.json /m);
        const installs = stage!.body.split('\n').filter((l) => /^RUN npm ci\b/.test(l));
        expect(installs).toHaveLength(1);
        expect(installs[0]).toContain('--omit=dev');
        expect(installs[0]).toMatch(/(?:-w|--workspace)[ =]driver\b/);
    });

    it('installs nothing in the runtime stage and still removes the package manager', () => {
        expect(runtime).toBeDefined();
        const runs = runtime!.body.split('\n').filter((l) => /^RUN /.test(l) || /^\s+\//.test(l));
        expect(runs.join('\n')).not.toMatch(/npm (ci|install)/);
        expect(runtime!.body).toMatch(/rm -rf[^\n]*\/usr\/local\/lib\/node_modules\/npm/);
        expect(runtime!.body).toContain('/usr/local/bin/npm');
    });

    it('keeps every driver dependency resolvable from /app/driver/dist via the root node_modules', () => {
        const packages = Object.keys(JSON.parse(read('package-lock.json')).packages as Record<string, unknown>);
        expect(packages.length).toBeGreaterThan(0);
        const nested = packages.filter((p) => p.startsWith('driver/node_modules/'));
        expect(nested, 'the runtime stage must also copy /app/driver/node_modules').toEqual([]);
    });
});

/*
 * The finish pass's callers. Claude Code: a command Stop hook beside the prompt one, whose timeout is
 * hours (a gate pass outlives the 600 s default, and a hook that reaches it is cancelled and the stop
 * proceeds), and a stop-hook block cap above the driver's highest round limit (Claude Code ends the
 * turn after 8 blocks in a row). opencode has no stop hook: its entrypoint asks the shared helper once
 * the CLI exits cleanly and, on a red gate, resumes the same session with the helper's text.
 */
describe('the finish gate in the images', () => {
    it('claude: the Stop group holds the finish command hook with a timeout above ten minutes', () => {
        const settings = JSON.parse(read('docker/claude-executor/claude-home/settings.json')) as {
            hooks: { Stop: { hooks: { type: string; command?: string; timeout?: number }[] }[] };
        };
        const hook = settings.hooks.Stop.flatMap((entry) => entry.hooks).find(
            (entry) => entry.command === 'node /usr/local/bin/finish-hook.cjs'
        );
        expect(hook?.type).toBe('command');
        expect(hook?.timeout).toBeGreaterThan(600);
    });

    it('claude: the stop-hook block cap is above the highest gate repair round limit', () => {
        const max = Number(/MAX_GATE_FIX_ROUNDS = (\d+)/.exec(read('core/src/executors.ts'))?.[1]);
        expect(max).toBeGreaterThan(0);
        const cap = Number(
            /^ENV CLAUDE_CODE_STOP_HOOK_BLOCK_CAP=(\d+)$/m.exec(read('docker/claude-executor/Dockerfile'))?.[1]
        );
        expect(cap).toBeGreaterThan(max);
    });

    it.each(['claude', 'opencode'])('%s ships the shared finish helper beside the transport it requires', (name) => {
        const dockerfile = read(`docker/${name}-executor/Dockerfile`);
        expect(dockerfile).toContain('COPY --from=common factory-finish.cjs /usr/local/bin/factory-finish.cjs\n');
        expect(dockerfile).toMatch(/chmod 0755 [^\n]*\/usr\/local\/bin\/factory-finish\.cjs\b/);
        expect(dockerfile).toContain('COPY --from=common control-call.cjs /usr/local/bin/control-call.cjs\n');
    });
});

/** Stand-in finish helper: answers the next of FINISH_ANSWERS (`fail` or anything else) per call. */
const FINISH_STUB = `const fs = require('node:fs');
const calls = process.env.STUB_DIR + '/finish-calls';
fs.appendFileSync(calls, 'ask\\n');
const n = fs.readFileSync(calls, 'utf8').trim().split('\\n').length;
const answer = (process.env.FINISH_ANSWERS || '').split(',')[n - 1];
if (answer !== 'fail') process.exit(0);
process.stdout.write(${JSON.stringify(finishPrompt('N'))}.replace('N', String(n)), () => process.exit(10));
`;

/** The text the stand-in helper blocks with: quotes, a dollar and newlines must reach the CLI verbatim. */
function finishPrompt(round: string): string {
    return `The "test" gate failed (round ${round}).\n\nGate output:\nit's 'red' $HOME \`x\``;
}

/** Stand-in opencode: records each launch's argv as one JSON line, then exits, holds or writes the stop marker. */
const LOOP_CLI_STUB = `#!/bin/sh
node -e 'require("node:fs").appendFileSync(process.env.STUB_DIR + "/launches", JSON.stringify(process.argv.slice(1)) + "\\n")' -- "$@"
n=$(wc -l < "$STUB_DIR/launches")
if [ -n "\${STUB_STOP:-}" ]; then echo stop > "$FACTORY_STOP_MARKER"; fi
if [ "\${STUB_HOLD_AT:-0}" -gt 0 ] && [ "$n" -ge "\${STUB_HOLD_AT:-0}" ]; then exec "$STUB_DIR/hold" "$@"; fi
exit "\${STUB_STATUS:-0}"
`;

describe('the opencode entrypoint asks the finish gate before the run ends', () => {
    /** The staged opencode image directory with the stand-in helper in place of the real one. */
    const stageLoop = (): string => {
        const staged = dirname(stagedEntrypoint('docker/opencode-executor'));
        const dir = mkdtempSync(join(tmpdir(), 'executor-finish-'));
        for (const entry of readdirSync(staged)) copyFileSync(join(staged, entry), join(dir, entry));
        writeFileSync(join(dir, 'factory-finish.cjs'), FINISH_STUB);
        process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
        return join(dir, 'entrypoint.sh');
    };

    const loopSandbox = (): Sandbox & { tmp: string } => {
        const sandbox = makeSandbox();
        for (const [name, body] of [
            ['opencode', LOOP_CLI_STUB],
            ['hold', STUB],
        ] as const) {
            writeFileSync(join(sandbox.bin, name), body);
            chmodSync(join(sandbox.bin, name), EXECUTABLE_MODE);
        }
        const tmp = join(dirname(sandbox.bin), 'tmp');
        mkdirSync(tmp);
        return { ...sandbox, tmp };
    };

    const RESUMED = ['run', '--session', 'ses_old', 'first prompt'];

    const start = (sandbox: Sandbox & { tmp: string }, argv: string[], env: Record<string, string>) =>
        spawnDetached([stageLoop(), ...argv], { ...sandbox.env, TMPDIR: sandbox.tmp, ...env });

    const launches = (sandbox: Sandbox): string[][] =>
        readFileSync(join(sandbox.bin, 'launches'), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as string[]);

    const asks = (sandbox: Sandbox): number =>
        existsSync(join(sandbox.bin, 'finish-calls'))
            ? readFileSync(join(sandbox.bin, 'finish-calls'), 'utf8').trim().split('\n').length
            : 0;

    it(
        'resumes the session with the gate prompt on each red answer, until the helper lets it stop',
        async () => {
            const sandbox = loopSandbox();
            try {
                const child = start(sandbox, RESUMED, {
                    BELLOWS_SESSION_ID: 'ses_old',
                    FINISH_ANSWERS: 'fail,fail,pass',
                });
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(0);
                expect(launches(sandbox)).toEqual([
                    RESUMED,
                    ['run', '--session', 'ses_old', finishPrompt('1')],
                    ['run', '--session', 'ses_old', finishPrompt('2')],
                ]);
                expect(asks(sandbox)).toBe(3);
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );

    it.each([
        ['the stop marker is present', { STUB_STOP: '1' }, 0],
        ['the CLI exited non-zero', { STUB_STATUS: String(STUB_EXIT_CODE) }, STUB_EXIT_CODE],
    ])(
        'does not ask when %s',
        async (_label, extra, want) => {
            const sandbox = loopSandbox();
            try {
                const child = start(sandbox, RESUMED, {
                    BELLOWS_SESSION_ID: 'ses_old',
                    FINISH_ANSWERS: 'fail',
                    ...extra,
                });
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(want);
                expect(launches(sandbox)).toEqual([RESUMED]);
                expect(asks(sandbox)).toBe(0);
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );

    // No handed-in session and no readable baseline to tell this run's session apart: it never starts
    // a fresh one, it lets the run end and the close-time verifier judge it.
    it(
        'does not loop when it cannot name the session',
        async () => {
            const sandbox = loopSandbox();
            try {
                const child = start(sandbox, ['run', 'first prompt'], { FINISH_ANSWERS: 'fail' });
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(0);
                expect(launches(sandbox)).toEqual([['run', 'first prompt']]);
                expect(asks(sandbox)).toBe(0);
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );

    it(
        'forwards a TERM landing during the resumed run to the new CLI',
        async () => {
            const sandbox = loopSandbox();
            try {
                const child = start(sandbox, RESUMED, {
                    BELLOWS_SESSION_ID: 'ses_old',
                    FINISH_ANSWERS: 'fail,fail',
                    STUB_HOLD_AT: '2',
                    STUB_SLEEP: String(TERM_PROOF_SLEEP_S),
                });
                await whenFileExists(join(sandbox.bin, 'started'), STARTED_TIMEOUT_MS);
                child.kill('SIGTERM');
                expect(await whenExited(child, EXIT_TIMEOUT_MS)).toBe(TERM_DEATH_EXIT_CODE);
                expect(readFileSync(join(sandbox.bin, 'signaled'), 'utf8')).toMatch(/^\d+$/m);
                expect(launches(sandbox)).toHaveLength(2);
                expect(asks(sandbox)).toBe(1);
            } finally {
                sandbox.cleanup();
            }
        },
        CASE_TIMEOUT_MS
    );
});

/*
 * Every shell file under docker/ parses. The entrypoints embed `node -e '…'` programs in single quotes, where one apostrophe
 * in a comment ends the string and the whole run exits 2 before the CLI starts. A script that names `/bin/sh` is read by
 * `sh` (the images ship dash); the others, the image checks and the files they source, are bash.
 */
describe('the shell files of docker/ parse', () => {
    const files = execFileSync('git', ['ls-files', 'docker'], { cwd: ROOT, encoding: 'utf8' })
        .split('\n')
        .filter((name) => name.endsWith('.sh'));

    it('finds the entrypoints among them', () => {
        expect(files).toContain('docker/claude-executor/entrypoint.sh');
        expect(files).toContain('docker/opencode-executor/entrypoint.sh');
    });

    it.each(files)('%s', (file) => {
        const shell = /^#!\s*\/bin\/sh\b/.test(read(file).split('\n')[0] ?? '') ? 'sh' : 'bash';
        const checked = spawnSync(shell, ['-n', join(ROOT, file)], { encoding: 'utf8' });
        expect([file, shell, checked.stderr]).toEqual([file, shell, '']);
    });
});
