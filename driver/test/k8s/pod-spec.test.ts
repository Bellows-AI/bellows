import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { BoardJob } from '../../src/board/board.js';
import { cpuQuantityToCores } from '../../src/quantities.js';
import { loadDriverConfig } from '../../src/config.js';
import {
    AGENT_CONTAINER,
    EXPORTER_CONTAINER,
    GO_MARKER,
    SUPERVISOR_CONTAINER,
    SUPERVISOR_STEPS_MS,
    SUPERVISOR_WINDDOWN_MS,
} from '../../src/supervisor-contract.js';
import { driverSources } from '../fixtures/driver-sources.js';
import type { K8sDeps, K8sRequest } from '../../src/k8s/k8s-transport.js';
import { POLL_MS } from '../../src/k8s/k8s-transport.js';
import { GROUP_END_WAIT_MS } from '../../src/k8s/k8s-teardown.js';
import { readVerdict } from '../../src/k8s/k8s-poll.js';
import { finishRelayBoundMs, heartbeatPeriodMs, takeoverBoundMs } from '../../src/supervisor/supervisor-plan.js';
import { readerJobSpec, runnerJobName, runnerJobSpec, secretName } from '../../src/k8s/k8s-podspec.js';
import { jobPath } from '../../src/k8s/k8s-auxspec.js';
import { envFileBody, foreignCredentialNames, GATE_GID, runnerClaimEnv } from '../../src/claim.js';
import { dockerArgs } from '../../src/docker/docker.js';
import { reviewerCreateArgs } from '../../src/docker/docker-group.js';
import { reviewStepEnv } from '../../src/runner-plan/review-step.js';
import { reviewerPlan } from '../../src/runner-plan/runner-plan.js';
import type { ReviewClaim } from '../../src/board/board.js';
import { TASK_MOUNT, TASK_VOLUME, taskVolumeName } from '../../src/task-volume.js';
import {
    MASTER_PROMPT,
    job,
    SESSION,
    opencodeJob,
    spec,
    POD_NAMES,
    type PodName,
    containerView,
    gateView,
    everyPodSpec,
    namespace,
    gatedOf,
    SUPERVISED,
} from '../fixtures/k8s-suite.js';
import { sized } from '../fixtures/runner-classes.js';
import { dockerdStartArgv } from '../../src/container-scripts.js';
import { classClaimOf } from '../../src/runner-classes.js';
import {
    DOCKER_DATA_ROOT,
    DOCKER_DATA_VOLUME,
    DOCKER_SOCK_DIR,
    DOCKER_SOCK_VOLUME,
    DOCKER_SOCKET,
    DOCKER_TMP_DIR,
    DOCKER_TMP_VOLUME,
    DOCKERD_CONTAINER,
} from '../../src/k8s/k8s-dockerd.js';

/** The finish helper's re-ask window in the agent's env (`supervisor-plan-finish.test.ts` pins its value). */
const FINISH_RETRY = {
    name: 'BELLOWS_FINISH_RETRY_MS',
    value: String(
        takeoverBoundMs(loadDriverConfig({ EXECUTOR: 'kubernetes' })) +
            heartbeatPeriodMs(loadDriverConfig({ EXECUTOR: 'kubernetes' }))
    ),
};
/** The Job's backstop beyond the agent's budget: the drain and the report, then the hours the group serves steps. */
const WINDDOWN_S =
    (SUPERVISOR_WINDDOWN_MS +
        SUPERVISOR_STEPS_MS +
        takeoverBoundMs(loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: 'factory' }))) /
    1000;

describe('the group-end wait', () => {
    // A Foreground Job delete keeps the Job readable until the kubelet has ended its pod; a wait
    // shorter than the pod's grace period reads a slow shutdown as `held` and keeps the claim.
    it('outlasts the runner pod termination grace period by at least one poll', () => {
        const KUBERNETES_DEFAULT_GRACE_SECONDS = 30;
        for (const pod of [spec().spec.template.spec]) {
            const grace =
                (pod as { terminationGracePeriodSeconds?: number }).terminationGracePeriodSeconds ??
                KUBERNETES_DEFAULT_GRACE_SECONDS;
            expect(GROUP_END_WAIT_MS).toBeGreaterThanOrEqual(grace * 1000 + POLL_MS);
        }
    });
});

// The docker twin is docker-group.test.ts; both render supervisor-plan.ts.
describe('the finish pass bounds', () => {
    const config = loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: namespace });
    const envOf = (of: BoardJob, name: string) =>
        runnerJobSpec(
            config,
            { ...of, ...SUPERVISED },
            { id: SESSION, resume: false }
        ).spec.template.spec.containers.find((container) => container.name === name)?.env;

    it('tells the supervisor of a gated pod the finish relay bound, and none without a gate', () => {
        expect(envOf(gatedOf(job), SUPERVISOR_CONTAINER)).toContainEqual({
            name: 'SUPERVISOR_FINISH_RELAY_TIMEOUT_MS',
            value: String(finishRelayBoundMs(config, gatedOf(job))),
        });
        expect(envOf(job, SUPERVISOR_CONTAINER)?.map((entry) => entry.name)).not.toContain(
            'SUPERVISOR_FINISH_RELAY_TIMEOUT_MS'
        );
    });

    it('tells the agent the finish helper’s re-ask window', () => {
        expect(envOf(job, AGENT_CONTAINER)).toContainEqual({
            name: 'BELLOWS_FINISH_RETRY_MS',
            value: String(takeoverBoundMs(config) + heartbeatPeriodMs(config)),
        });
    });
});

describe('the board decides who gets the bellows server (kubernetes)', () => {
    const argsOf = (over: Partial<BoardJob>) =>
        runnerJobSpec(loadDriverConfig({ EXECUTOR: 'kubernetes' }), { ...job, ...over }, { id: SESSION, resume: false })
            .spec.template.spec.containers[0]!.args;

    it('a repository task gets the server', () => {
        expect(argsOf({ repo: 'acme/web', boardTools: true })).toContain('--mcp-config');
    });

    it('a subtask, a saved agent’s run and a review get none, whatever the repository', () => {
        expect(argsOf({ repo: null, boardTools: false })).not.toContain('--mcp-config');
        expect(argsOf({ repo: 'acme/web', boardTools: false })).not.toContain('--mcp-config');
    });

    it('a claim without the field is as before', () => {
        expect(argsOf({ repo: 'acme/web' })).not.toContain('--mcp-config');
        expect(argsOf({ repo: null })).toContain('--mcp-config');
    });
});

describe('the runner job spec', () => {
    it('is a batch/v1 Job named after the job id and lease token, within the label bound', () => {
        expect(spec().apiVersion).toBe('batch/v1');
        expect(spec().kind).toBe('Job');
        expect(spec().metadata.name).toBe(runnerJobName(job));
        // The apiserver stamps the Job's name onto the pod template as the `job-name` label, and
        // a label value is capped at 63 bytes — the raw `factory-job-<id>-<lease token>` is 85
        // and the create answers 422. Hashed, the name is 23; the pin is the BOUND, not today's
        // spelling, so a future name change cannot reintroduce the refusal.
        expect(spec().metadata.name.length).toBeLessThanOrEqual(63);
    });

    // The plan is pinned in runner-plan.test.ts; this is its kubernetes rendering: the CLI args as
    // the container's args (its env pairs are the literal values pinned below).
    it('runs the command as a prompt, with the same argv the docker runner passes after the image', () => {
        expect(spec().spec.template.spec.containers[0]!.args).toEqual([
            '--session-id',
            SESSION,
            '--setting-sources',
            'user',
            '--strict-mcp-config',
            '--add-dir',
            '.',
            '--mcp-config',
            '{"mcpServers":{"bellows":{"type":"http","url":"http://127.0.0.1:18788/bellows/mcp","headers":{"x-bellows-relay-key":"${BELLOWS_RELAY_KEY}"}}}}',
            '--permission-mode',
            'auto',
            '--append-system-prompt',
            MASTER_PROMPT,
            '--system-prompt-snapshot',
            'off',
            '-p',
            'fix the failing build',
        ]);
    });

    it("mounts the thread's own task volume at /task and starts at its root", () => {
        const container = spec().spec.template.spec.containers[0]!;
        expect(container.env).toContainEqual({ name: 'WORKDIR', value: TASK_MOUNT });
        expect(spec().spec.template.spec.volumes).toContainEqual({
            name: TASK_VOLUME,
            persistentVolumeClaim: { claimName: taskVolumeName(job) },
        });
        // The whole volume, with no subPath: it holds this thread's tree and nothing of any other task.
        expect(container.volumeMounts).toContainEqual({ name: TASK_VOLUME, mountPath: TASK_MOUNT });
    });

    // Issue #452: the managed settings come from the per-attempt Secret, mounted read-only and
    // 0444 over /etc/claude-code/managed-settings.json — root-owned in the pod, so the agent (uid 1000)
    // cannot rewrite the scope that outranks every other. The file, not the directory:
    // the image's managed skills sit beside it.
    it('mounts the rendered managed settings read-only from the attempt Secret for a claude-code runner', () => {
        const s = spec();
        expect(s.spec.template.spec.volumes).toContainEqual({
            name: 'telemetry-config',
            secret: {
                secretName: secretName(job),
                items: [{ key: 'managed-settings.json', path: 'managed-settings.json' }],
                defaultMode: 0o444,
            },
        });
        expect(s.spec.template.spec.containers[0]!.volumeMounts).toContainEqual({
            name: 'telemetry-config',
            mountPath: '/etc/claude-code/managed-settings.json',
            subPath: 'managed-settings.json',
            readOnly: true,
        });
    });

    // Issues #1016, #1021, #1023, #1024: the two uids' sharing contract lives in the image — the tool's
    // TMPDIR and compile cache, the system gitconfig, the managed skills. A volume mounted over any of
    // them, or over a directory above one, would silently retire it on this executor only.
    it('mounts nothing over the paths the cross-uid sharing contract keeps in the image', () => {
        const contract = [
            '/tmp/factory-tmp',
            '/home/factory-tool/.cache/node-compile-cache',
            '/etc/gitconfig',
            '/etc/claude-code/.claude/skills',
            '/tmp/.factory-skills', // the per-run listing view the claude entrypoint builds
            '/usr/local/share/factory-skills',
            '/usr/local/share/bellows-toolkit', // the baked dt plugin
        ];
        for (const pod of [spec(), runnerJobSpec(loadDriverConfig({ EXECUTOR: 'kubernetes' }), opencodeJob, null)]) {
            for (const container of pod.spec.template.spec.containers) {
                for (const { mountPath } of container.volumeMounts) {
                    const over = contract.filter((path) => path === mountPath || path.startsWith(`${mountPath}/`));
                    expect(over, `${container.name} mounts ${mountPath}`).toEqual([]);
                }
            }
        }
    });

    it('mounts the rendered otel.json read-only from the attempt Secret for an opencode runner', () => {
        const s = runnerJobSpec(loadDriverConfig({ EXECUTOR: 'kubernetes' }), opencodeJob, null);
        expect(s.spec.template.spec.volumes).toContainEqual({
            name: 'telemetry-config',
            secret: {
                secretName: secretName(opencodeJob),
                items: [{ key: 'otel.json', path: 'otel.json' }],
                defaultMode: 0o444,
            },
        });
        expect(s.spec.template.spec.containers[0]!.volumeMounts).toContainEqual({
            name: 'telemetry-config',
            mountPath: '/etc/opencode-otel/otel.json',
            subPath: 'otel.json',
            readOnly: true,
        });
    });

    // Executor parity for the task worktree: a repo job starts in the thread's
    // worktree here exactly as the docker runner does — same WORKDIR rule, one code path on the
    // board side.
    it('starts a repo job in its task worktree', () => {
        const repoSpec = runnerJobSpec(
            loadDriverConfig({ EXECUTOR: 'kubernetes' }),
            { ...job, repo: 'Bellows-AI/bellows' },
            {
                id: SESSION,
                resume: false,
            }
        );
        expect(repoSpec.spec.template.spec.containers[0]!.env).toContainEqual({
            name: 'WORKDIR',
            value: `${TASK_MOUNT}/bellows`,
        });
    });

    it('refuses to run a repo job whose worktree path cannot be asserted', () => {
        expect(() =>
            runnerJobSpec(
                loadDriverConfig({ EXECUTOR: 'kubernetes' }),
                { ...job, repo: 'Bellows-AI/bellows', rootJobId: 'not-a-uuid' },
                {
                    id: SESSION,
                    resume: false,
                }
            )
        ).toThrow(/worktree/);
    });

    it('refuses a thread root that is not a uuid before it becomes a path', () => {
        expect(() =>
            runnerJobSpec(
                loadDriverConfig({ EXECUTOR: 'kubernetes' }),
                { ...job, rootJobId: '../../etc' },
                {
                    id: SESSION,
                    resume: false,
                }
            )
        ).toThrow(/not a uuid/);
    });

    // The id becomes the Job object's name and lands in API paths — the same interpolation the
    // docker runner guards before a `docker run`, from the same kind of board.
    it('refuses a job id that is not a uuid, rather than interpolating it', () => {
        expect(() =>
            runnerJobSpec(
                loadDriverConfig({ EXECUTOR: 'kubernetes' }),
                { ...job, id: '../../etc/passwd' },
                {
                    id: SESSION,
                    resume: false,
                }
            )
        ).toThrow(/must be a uuid/);
    });

    // The k8s form of `-e NAME`: the NAMES travel and the values live in a Secret the cluster
    // already holds. A literal `value:` would put the credential in the pod spec, which anyone who
    // can `get pods` can read — the same audience every `ps` on the host has.
    it('names credentials by secretKeyRef, never by value', () => {
        const container = spec({
            RUNNER_CREDENTIALS_SECRET: 'claude-credentials',
            RUNNER_ENV: 'MY_TOKEN,MY_OTHER_TOKEN',
        }).spec.template.spec.containers[0]!;
        expect(container.env).toContainEqual({
            name: 'MY_TOKEN',
            valueFrom: {
                secretKeyRef: { name: 'claude-credentials', key: 'MY_TOKEN', optional: true },
            },
        });
        expect(container.env).toContainEqual({
            name: 'MY_OTHER_TOKEN',
            valueFrom: { secretKeyRef: { name: 'claude-credentials', key: 'MY_OTHER_TOKEN', optional: true } },
        });
        // WORKDIR, the OTLP endpoint, the board URL, the transcript store and the npm notice
        // switch are the only literal values a runner env carries, none of them secrets — the
        // object of the pin above.
        expect(container.env.filter((entry) => 'value' in entry)).toEqual([
            { name: 'WORKDIR', value: TASK_MOUNT },
            { name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: 'http://collector:4318' },
            { name: 'FACTORY_STATS_URL', value: 'http://127.0.0.1:8080' },
            {
                name: 'FACTORY_TRANSCRIPT_DIR',
                value: `${TASK_MOUNT}/.factory/transcripts/${job.id}`,
            },
            { name: 'BELLOWS_SESSION_ID', value: SESSION },
            { name: 'CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD', value: '1' },
            { name: 'NPM_CONFIG_UPDATE_NOTIFIER', value: 'false' },
            { name: 'FACTORY_HIDDEN_SKILLS', value: '' },
            FINISH_RETRY,
            // The two mailbox paths the agent finds its supervisor through — paths, no credential.
            { name: 'FACTORY_CTL_IN', value: '/factory/in/agent' },
            { name: 'FACTORY_CTL_OUT', value: '/factory/out/agent' },
            { name: 'FACTORY_CTL_GO', value: GO_MARKER },
        ]);
    });

    // A default only: the claim's own value rides the Secret by reference, and the pod spec never
    // states the name a second time beside it.
    it('leaves the npm notice to a claim that names it', () => {
        const envJob: BoardJob = { ...job, env: { NPM_CONFIG_UPDATE_NOTIFIER: 'true' } };
        const env = runnerJobSpec(loadDriverConfig({ EXECUTOR: 'kubernetes' }), envJob, { id: SESSION, resume: false })
            .spec.template.spec.containers[0]!.env;
        expect(env.filter((entry) => entry.name === 'NPM_CONFIG_UPDATE_NOTIFIER')).toEqual([
            {
                name: 'NPM_CONFIG_UPDATE_NOTIFIER',
                valueFrom: { secretKeyRef: { name: secretName(envJob), key: 'NPM_CONFIG_UPDATE_NOTIFIER' } },
            },
        ]);
    });

    // The k8s form of docker's rule that a claim name wins over a forwarded one: a credentials-Secret
    // name the claim also carries is not referenced, so the container states it once, from the
    // per-attempt Secret — an empty claim value included, which is how a claim blanks the
    // deployment's own key.
    it('references a credentials name the claim carries only from the per-attempt Secret', () => {
        const envJob: BoardJob = { ...job, env: { MY_AUTH: 'member', MY_KEY: '' } };
        const configured = loadDriverConfig({
            EXECUTOR: 'kubernetes',
            RUNNER_CREDENTIALS_SECRET: 'claude-credentials',
            RUNNER_ENV: 'MY_KEY,MY_CREDENTIAL',
        });
        const env = runnerJobSpec(configured, envJob, { id: SESSION, resume: false }).spec.template.spec.containers[0]!
            .env;
        expect(env.filter((entry) => entry.name === 'MY_KEY')).toEqual([
            {
                name: 'MY_KEY',
                valueFrom: { secretKeyRef: { name: secretName(envJob), key: 'MY_KEY' } },
            },
        ]);
        expect(env).toContainEqual({
            name: 'MY_CREDENTIAL',
            valueFrom: {
                secretKeyRef: { name: 'claude-credentials', key: 'MY_CREDENTIAL', optional: true },
            },
        });
    });

    it('references every credential name a selected connection blanked only from the per-attempt Secret', () => {
        // The kubernetes counterpart of the docker rule: the claim's own value, empty included, is the only
        // reference — the credentials Secret's endpoint and tokens never ride beside the connection's key.
        const envJob: BoardJob = {
            ...job,
            env: {
                MY_KEY: 'connection-key',
                MY_ENDPOINT: '',
                MY_AUTH: '',
                MY_PROVIDER_KEY: '',
            },
        };
        const configured = loadDriverConfig({
            EXECUTOR: 'kubernetes',
            RUNNER_CREDENTIALS_SECRET: 'claude-credentials',
            RUNNER_ENV: 'MY_ENDPOINT,MY_AUTH,MY_PROVIDER_KEY',
        });
        const env = runnerJobSpec(configured, envJob, { id: SESSION, resume: false }).spec.template.spec.containers[0]!
            .env;
        for (const name of ['MY_KEY', 'MY_ENDPOINT', 'MY_AUTH', 'MY_PROVIDER_KEY']) {
            expect(env.filter((entry) => entry.name === name)).toEqual([
                { name, valueFrom: { secretKeyRef: { name: secretName(envJob), key: name } } },
            ]);
        }
        expect(JSON.stringify(env)).not.toContain('connection-key');
    });

    // A checkout is a stranger's: on kubernetes as on docker the CLI starts from the same plan, on user settings only.
    it('starts claude-code on user settings only, with the CLAUDE.md switch in its env, in the agent container', () => {
        const container = runnerJobSpec(loadDriverConfig({ EXECUTOR: 'kubernetes' }), job, {
            id: SESSION,
            resume: false,
        }).spec.template.spec.containers.find((c) => c.name === 'agent');
        const args = (container as unknown as { args: string[] }).args;
        expect(args.slice(args.indexOf('--setting-sources'), args.indexOf('--setting-sources') + 2)).toEqual([
            '--setting-sources',
            'user',
        ]);
        expect(args).toContain('--strict-mcp-config');
        expect(container?.env).toContainEqual({ name: 'CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD', value: '1' });
    });

    it('starts a claude-code reviewer on the same isolation, from the same plan', () => {
        const step = reviewerPlan(loadDriverConfig({ EXECUTOR: 'kubernetes' }), job, { id: SESSION, resume: false });
        expect(step.argv).toEqual(expect.arrayContaining(['--setting-sources', 'user', '--strict-mcp-config']));
        expect(step.env).toContainEqual(['CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD', '1']);
    });

    it('references no other executor’s credential: not from the credentials Secret, not from the claim', () => {
        const configured = loadDriverConfig({
            EXECUTOR: 'kubernetes',
            RUNNER_CREDENTIALS_SECRET: 'model-credentials',
        });
        const claim = { CLAUDE_CODE_CONFIG_CONTENT: '{}', OPENCODE_CONFIG_CONTENT: '{}', MY_OWN: 'kept' };
        const names = (j: BoardJob) =>
            runnerJobSpec(
                configured,
                { ...j, env: claim },
                j === job ? { id: SESSION, resume: false } : null
            ).spec.template.spec.containers[0]!.env.map((entry) => entry.name);
        const opencode = names(opencodeJob);
        expect(opencode).toEqual(expect.arrayContaining(['MY_OWN']));
        expect(opencode).not.toContain('CLAUDE_CODE_CONFIG_CONTENT');
        const claude = names(job);
        expect(claude).toEqual(expect.arrayContaining(['MY_OWN']));
        expect(claude).not.toContain('OPENCODE_CONFIG_CONTENT');
    });

    it('still references a driver name that is no model name for an opencode agent', () => {
        const configured = loadDriverConfig({
            EXECUTOR: 'kubernetes',
            RUNNER_CREDENTIALS_SECRET: 'model-credentials',
            RUNNER_ENV: 'KEEP_ME',
        });
        const agent = runnerJobSpec(configured, opencodeJob, null).spec.template.spec.containers.find(
            (c) => c.name === 'agent'
        );
        expect(agent?.env).toContainEqual({
            name: 'KEEP_ME',
            valueFrom: { secretKeyRef: { name: 'model-credentials', key: 'KEEP_ME', optional: true } },
        });
    });

    it('references a forwarded ANTHROPIC_MODEL the claim pins only from the per-attempt Secret', () => {
        const envJob: BoardJob = { ...job, env: { ANTHROPIC_MODEL: 'P' } };
        const configured = loadDriverConfig({
            EXECUTOR: 'kubernetes',
            RUNNER_CREDENTIALS_SECRET: 'claude-credentials',
            RUNNER_ENV: 'ANTHROPIC_MODEL',
        });
        const env = runnerJobSpec(configured, envJob, { id: SESSION, resume: false }).spec.template.spec.containers[0]!
            .env;
        expect(env.filter((entry) => entry.name === 'ANTHROPIC_MODEL')).toEqual([
            {
                name: 'ANTHROPIC_MODEL',
                valueFrom: { secretKeyRef: { name: secretName(envJob), key: 'ANTHROPIC_MODEL' } },
            },
        ]);
    });

    // Where a runner's telemetry goes. A literal value like WORKDIR — an OTLP endpoint is a path,
    // not a credential — but unlike the compose world there is no network for a pod to join that
    // would make the image's baked `collector:4318` resolve, so this process has to name the
    // collector. RUNNER_OTEL_ENDPOINT overrides the compose-collector default; the pin is that it
    // lands as the runner's own `value`, readable in the pod spec like WORKDIR is.
    it('points the runner at a collector, overriding it when configured', () => {
        const def = spec().spec.template.spec.containers[0]!;
        expect(def.env).toContainEqual({ name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: 'http://collector:4318' });
        const configured = spec({ RUNNER_OTEL_ENDPOINT: 'http://telemetry.internal:4318' }).spec.template.spec
            .containers[0]!;
        expect(configured.env).toContainEqual({
            name: 'OTEL_EXPORTER_OTLP_ENDPOINT',
            value: 'http://telemetry.internal:4318',
        });
    });

    // `RUNNER_CREDENTIALS_SECRET` forwards nothing when unset: its names never appear. What the
    // spec DOES always carry is the runner's own attempt pair — the branch-ingest credential,
    // referenced into the per-attempt Secret below (its values ride the Secret, never the spec).
    it('forwards no user-configured credentials when no secret is configured', () => {
        const container = spec().spec.template.spec.containers[0]!;
        expect(container.env).toEqual([
            { name: 'WORKDIR', value: TASK_MOUNT },
            { name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: 'http://collector:4318' },
            { name: 'FACTORY_STATS_URL', value: 'http://127.0.0.1:8080' },
            {
                name: 'RUNNER_JOB_ID',
                valueFrom: {
                    secretKeyRef: { name: `factory-job-${job.id}-${job.leaseToken}-env`, key: 'RUNNER_JOB_ID' },
                },
            },
            {
                name: 'RUNNER_LEASE_TOKEN',
                valueFrom: {
                    secretKeyRef: { name: `factory-job-${job.id}-${job.leaseToken}-env`, key: 'RUNNER_LEASE_TOKEN' },
                },
            },
            {
                name: 'OTEL_EXPORTER_OTLP_HEADERS',
                valueFrom: {
                    secretKeyRef: {
                        name: `factory-job-${job.id}-${job.leaseToken}-env`,
                        key: 'OTEL_EXPORTER_OTLP_HEADERS',
                    },
                },
            },
            {
                name: 'FACTORY_TRANSCRIPT_DIR',
                value: `${TASK_MOUNT}/.factory/transcripts/${job.id}`,
            },
            { name: 'BELLOWS_SESSION_ID', value: SESSION },
            { name: 'CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD', value: '1' },
            { name: 'NPM_CONFIG_UPDATE_NOTIFIER', value: 'false' },
            { name: 'FACTORY_HIDDEN_SKILLS', value: '' },
            FINISH_RETRY,
            { name: 'FACTORY_CTL_IN', value: '/factory/in/agent' },
            { name: 'FACTORY_CTL_OUT', value: '/factory/out/agent' },
            { name: 'FACTORY_CTL_GO', value: GO_MARKER },
        ]);
    });

    it('a runner pod for a workspace pin carries FACTORY_WORKSPACE_SKILLS and FACTORY_SKILLS_PATH', () => {
        const pin = ['ws-a', 'ws-b'].map((name) => ({
            name,
            source: 'workspace' as const,
            versionId: '77777777-7777-4777-8777-777777777777',
            sha256: 'b'.repeat(64),
        }));
        const pinned = runnerJobSpec(
            loadDriverConfig({ EXECUTOR: 'kubernetes' }),
            { ...job, skillPin: pin },
            {
                id: SESSION,
                resume: false,
            }
        );
        const env = pinned.spec.template.spec.containers[0]!.env;
        expect(env).toContainEqual({ name: 'FACTORY_WORKSPACE_SKILLS', value: 'ws-a,ws-b' });
        expect(env).toContainEqual({
            name: 'FACTORY_SKILLS_PATH',
            value: expect.stringMatching(/\/\.claude\/skills$/),
        });
    });

    // The claim env's VALUES never touch the pod spec — anyone who can `get pods` would read them.
    // They live in a per-attempt Secret the runner creates before the Job and reaps with it.
    it('references claim env by secretKeyRef into the per-job Secret, never by value', () => {
        const envJob: BoardJob = { ...job, env: { CORE_TOKEN: 'shh' } };
        const container = runnerJobSpec(loadDriverConfig({ EXECUTOR: 'kubernetes' }), envJob, {
            id: SESSION,
            resume: false,
        }).spec.template.spec.containers[0]!;
        // NOT optional: the driver created this exact Secret moments before the Job, under this
        // attempt's own lease token — a missing key is a bug and must fail loud
        // (CreateContainerConfigError), not start the pod silently without its env.
        expect(container.env).toContainEqual({
            name: 'CORE_TOKEN',
            valueFrom: { secretKeyRef: { name: secretName(envJob), key: 'CORE_TOKEN' } },
        });
        expect(JSON.stringify(container.env)).not.toContain('shh');
    });

    // Run-control and ad-hoc gate traffic go through the supervisor's relays, so neither
    // a BELLOWS_CONTROL_* nor a BELLOWS_GATE_* name reaches the runner's env.
    it('puts no gate pair in the runner env, though the job carries its registration key', () => {
        const controlled: BoardJob = {
            ...job,
            gateEnv: {
                BELLOWS_GATE_URL: 'http://10.1.2.3:41000',
                BELLOWS_GATE_TOKEN: 'ctl-secret',
            },
        };
        const container = runnerJobSpec(loadDriverConfig({ EXECUTOR: 'kubernetes' }), controlled, {
            id: SESSION,
            resume: false,
        }).spec.template.spec.containers[0]!;
        for (const name of ['BELLOWS_GATE_URL', 'BELLOWS_GATE_TOKEN']) {
            expect(container.env?.map((entry) => entry.name)).not.toContain(name);
        }
        expect(JSON.stringify(container.env)).not.toContain('ctl-secret');
    });

    it('carries no claim env entries for an env-less claim', () => {
        const container = spec().spec.template.spec.containers[0]!;
        // The attempt pair names the per-attempt Secret now, always — that is the runner's own
        // credential, not claim env. What must not appear is anything MEMBER-configured.
        expect(JSON.stringify(container.env)).not.toContain('CORE_TOKEN');
        // The literal values: WORKDIR, the two URLs every runner is pointed somewhere by —
        // the collector for OTLP metrics, the board for the branch reporter's attribution
        // reports — the transcript store path and the npm notice switch, none of them
        // credentials, in a spec anyone with `get pods` can read.
        expect(container.env.filter((entry) => 'value' in entry)).toEqual([
            { name: 'WORKDIR', value: TASK_MOUNT },
            { name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: 'http://collector:4318' },
            { name: 'FACTORY_STATS_URL', value: 'http://127.0.0.1:8080' },
            {
                name: 'FACTORY_TRANSCRIPT_DIR',
                value: `${TASK_MOUNT}/.factory/transcripts/${job.id}`,
            },
            { name: 'BELLOWS_SESSION_ID', value: SESSION },
            { name: 'CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD', value: '1' },
            { name: 'NPM_CONFIG_UPDATE_NOTIFIER', value: 'false' },
            { name: 'FACTORY_HIDDEN_SKILLS', value: '' },
            FINISH_RETRY,
            { name: 'FACTORY_CTL_IN', value: '/factory/in/agent' },
            { name: 'FACTORY_CTL_OUT', value: '/factory/out/agent' },
            { name: 'FACTORY_CTL_GO', value: GO_MARKER },
        ]);
    });

    // The branch reporter posts to the board's API; the same URL the docker runner forwards as
    // `-e FACTORY_STATS_URL`, defaulted from JOB_BOARD_URL and overridable for a split topology.
    it('names the board for the branch reporter, overridable', () => {
        const container = spec().spec.template.spec.containers[0]!;
        expect(container.env).toContainEqual({ name: 'FACTORY_STATS_URL', value: 'http://127.0.0.1:8080' });
        expect(
            spec({ RUNNER_STATS_URL: 'http://stats.internal:8080' }).spec.template.spec.containers[0]!.env
        ).toContainEqual({ name: 'FACTORY_STATS_URL', value: 'http://stats.internal:8080' });
    });

    // The attempt pair is a credential — the lease token most of all — so the NAMES travel in
    // the pod spec and the VALUES ride the per-attempt Secret by reference, the same discipline
    // as every claim env entry. There is no opt-out: the pair is how the runner's branch
    // reporter authenticates at all.
    it('delivers the attempt pair by secret reference, never as a value', () => {
        const container = spec().spec.template.spec.containers[0]!;
        expect(container.env).toContainEqual({
            name: 'RUNNER_JOB_ID',
            valueFrom: { secretKeyRef: { name: secretName(job), key: 'RUNNER_JOB_ID' } },
        });
        expect(container.env).toContainEqual({
            name: 'RUNNER_LEASE_TOKEN',
            valueFrom: { secretKeyRef: { name: secretName(job), key: 'RUNNER_LEASE_TOKEN' } },
        });
        // The telemetry export credential, the same way: the CLI reads it from its environment.
        expect(container.env).toContainEqual({
            name: 'OTEL_EXPORTER_OTLP_HEADERS',
            valueFrom: { secretKeyRef: { name: secretName(job), key: 'OTEL_EXPORTER_OTLP_HEADERS' } },
        });
        // No literal pair values in the spec: only valueFrom references.
        expect(
            container.env.filter((entry) => entry.name === 'RUNNER_JOB_ID' || entry.name === 'RUNNER_LEASE_TOKEN')
        ).toEqual(
            container.env.filter(
                (entry) =>
                    (entry.name === 'RUNNER_JOB_ID' || entry.name === 'RUNNER_LEASE_TOKEN') && 'valueFrom' in entry
            )
        );
    });

    // A failed runner pod must never be re-run by the cluster: a kubelet retry would re-send the
    // prompt and run the work twice. The board owns retries — the lease expires and the job is
    // offered again, which is visible in `attempts`.
    it('never restarts a failed runner', () => {
        expect(spec().spec.template.spec.restartPolicy).toBe('Never');
        expect(spec().spec.backoffLimit).toBe(0);
    });

    it('bounds the run with an active deadline', () => {
        // DRIVER_JOB_TIMEOUT_MS maps onto the kubelet-enforced deadline, so a runner that outlives
        // its driver still dies — the k8s form of `docker kill`. The supervisor ends the agent at the
        // budget itself; the kubelet's backstop adds the drain and the report on top.
        expect(spec({ DRIVER_JOB_TIMEOUT_MS: '45000' }).spec.activeDeadlineSeconds).toBe(45 + WINDDOWN_S);
    });

    // #829: a released group waits the takeover bound after its agent went; the backstop must not end it first.
    it.each(['60', '3600'])(
        'leaves a released group its takeover bound under the deadline at a %s s lease',
        (lease) => {
            const config = loadDriverConfig({
                EXECUTOR: 'kubernetes',
                DRIVER_JOB_TIMEOUT_MS: '45000',
                DRIVER_LEASE_SECONDS: lease,
            });
            const deadline = runnerJobSpec(config, job, { id: SESSION, resume: false }).spec.activeDeadlineSeconds ?? 0;
            expect(deadline * 1000).toBeGreaterThanOrEqual(
                45_000 + SUPERVISOR_WINDDOWN_MS + SUPERVISOR_STEPS_MS + takeoverBoundMs(config)
            );
        }
    );

    // Issue #733: environment.setup ran before the agent, inside the same run budget.
    it('takes the time environment.setup spent off the active deadline', () => {
        const config = loadDriverConfig({ EXECUTOR: 'kubernetes', DRIVER_JOB_TIMEOUT_MS: '45000' });
        const setUp = runnerJobSpec(config, { ...job, setupMs: 15_000 }, { id: SESSION, resume: false });
        expect(setUp.spec.activeDeadlineSeconds).toBe(30 + WINDDOWN_S);
    });

    it('runs exactly one pod, and reaps the object when it is done', () => {
        expect(spec().spec.completions).toBe(1);
        expect(spec().spec.parallelism).toBe(1);
        expect(spec().spec.ttlSecondsAfterFinished).toBeGreaterThan(0);
    });

    // The same labels the docker runner passes as --label: factory.job is what lets `kubectl
    // get jobs -l factory.job=<id>` find a runner that outlived its driver — and what the
    // re-claim fence sweeps by; factory.lease scopes every per-attempt operation to its own
    // attempt's objects, the same split as the docker runner's two labels.
    it('labels the pod so an orphan can be found after the driver dies', () => {
        expect(spec().spec.template.metadata.labels).toMatchObject({
            'factory.job': job.id,
            'factory.lease': job.leaseToken,
        });
        expect(spec().metadata.labels).toMatchObject({
            'factory.job': job.id,
            'factory.lease': job.leaseToken,
        });
    });

    // Every runner pod would otherwise auto-mount the driver's own ServiceAccount token — the
    // credentials that may create Jobs — into the Claude container. That is the docker socket
    // riding along with the dashboard, and it is refused here for the same reason.
    it('leaves no service account token in the runner', () => {
        expect(spec().spec.template.spec.automountServiceAccountToken).toBe(false);
    });

    /**
     * Kubernetes defaults to `Always` for an untagged or `:latest` image, which would reach past
     * the node's own local images to a registry that has never heard of `claude-executor` — the
     * docker runner's "use what the daemon has" behavior has to be stated, not assumed.
     */
    it('states the pull policy instead of letting kubernetes default to Always', () => {
        expect(spec().spec.template.spec.containers[0]!.imagePullPolicy).toBe('IfNotPresent');
        expect(spec({ RUNNER_IMAGE_PULL_POLICY: 'Always' }).spec.template.spec.containers[0]!.imagePullPolicy).toBe(
            'Always'
        );
    });

    /**
     * Issue #360: a pod with no requests is BestEffort — first evicted under node memory
     * pressure, and a zero-request pod the autoscaler never provisions capacity for. The
     * configured requests land on the container verbatim.
     */
    it('renders the configured requests and limits, so the pod is Burstable and the autoscaler can size for it', () => {
        expect(
            spec(sized({ requests: { cpu: '500m', memory: '1Gi' }, limits: { cpu: '2', memory: '4Gi' } })).spec.template
                .spec.containers[0]!.resources
        ).toEqual({
            requests: { cpu: '500m', memory: '1Gi' },
            limits: { cpu: '2', memory: '4Gi' },
        });
    });

    // Limits off by default, the dashboard pod's own posture: a request only reserves, while a
    // memory limit on an agent run turns a big build into an OOM kill mid-work.
    it('renders requests only when limits are unset — the dashboard posture', () => {
        const container = spec(sized({ requests: { cpu: '500m', memory: '1Gi' } })).spec.template.spec.containers[0]!;
        expect(container.resources).toEqual({ requests: { cpu: '500m', memory: '1Gi' } });
        expect(container.resources?.limits).toBeUndefined();
    });

    it('renders no resources block at all when none are configured — the BestEffort pod this issue came from', () => {
        expect(spec().spec.template.spec.containers[0]!.resources).toBeUndefined();
    });
});

/**
 * The task volume is ReadWriteOncePod by default: a second pod mounting it while the task pod holds
 * it sits Pending. The task pod is the one consumer while its group runs, so the driver names the
 * task claim as a volume only in the runner Job's pod spec and, once an adopted group's pod is
 * terminal, in the one-shot reader Job (`readerJobSpec`); every other read or write of the volume
 * (the live close-time readouts, the probe, the snapshot) is a supervised step.
 */
describe('no pod but the task pod mounts the task volume', () => {
    const sources = driverSources().map(([name, text]) => ({ name, text }));
    const filesWith = (needle: string): string[] =>
        sources.filter(({ text }) => text.includes(needle)).map(({ name }) => name);

    it('builds one kind of Job and no bare Pod', () => {
        expect(filesWith("kind: 'Job'")).toEqual(['k8s-podspec.ts']);
        expect(filesWith("kind: 'Pod'")).toEqual([]);
    });

    it('declares the task claim as a pod volume only in the task pod spec', () => {
        expect(filesWith('taskPodVolume(')).toEqual(['k8s-podfields.ts', 'k8s-podspec.ts']);
        expect(filesWith('persistentVolumeClaim:')).toEqual(['k8s-podfields.ts', 'task-volume.ts']);
    });
});

describe('resources on every pod the driver specs', () => {
    // Issue #360: the autoscaler sizes the whole runner fleet, not just the runner pod — an
    // unschedulable sync or gate on a right-sized node strands the run. One config, every
    // builder: the requests render on each container from the same class's four slots. The one Pod
    // (not Job) in the fleet, a declared service under the attempt's headless Service, is sized
    // like everything else, or it lands wherever a pod slot is free.
    const REQUESTS = { requests: { cpu: '500m', memory: '1Gi' } };
    const repoJob: BoardJob = { ...job, repo: 'Bellows-AI/bellows' };

    // The supervisor and the exporter are small scripts: a fixed pair each, on every class, so neither
    // repeats the runner's limits nor falls through to the namespace LimitRange's.
    const FIXED_PAIRS: readonly [PodName, object][] = [
        ['the task supervisor', { requests: { cpu: '50m', memory: '64Mi' }, limits: { cpu: '500m', memory: '1Gi' } }],
        [
            'the transcript exporter',
            { requests: { cpu: '50m', memory: '64Mi' }, limits: { cpu: '250m', memory: '512Mi' } },
        ],
    ];
    const FIXED: readonly PodName[] = FIXED_PAIRS.map(([name]) => name);
    // The gate sidecar is sized by the class's gateResources and resized in place, the service
    // sidecar takes a fixed cpu cap: their own pins below.
    const SIZED_POD_NAMES = POD_NAMES.filter(
        (name) => !FIXED.includes(name) && name !== 'the gate sidecar' && name !== 'the service sidecar'
    );

    it.each(FIXED_PAIRS)('sizes %s by its fixed pair on every class', (name, pair) => {
        expect(everyPodSpec(sized(REQUESTS))[name]().pod.containers[0]!.resources).toEqual(pair);
        expect(everyPodSpec()[name]().pod.containers[0]!.resources).toEqual(pair);
    });

    it.each(SIZED_POD_NAMES)('carries the same requests on %s', (name) => {
        const { pod } = everyPodSpec(sized(REQUESTS))[name]();
        expect(pod.containers[0]!.resources).toEqual(REQUESTS);
    });

    it('caps the service sidecar’s cpu at 1 under the runner requests', () => {
        const { pod } = everyPodSpec(sized(REQUESTS))['the service sidecar']();
        expect(pod.containers[0]!.resources).toEqual({
            requests: { cpu: '500m', memory: '1Gi' },
            limits: { cpu: '1' },
        });
        expect(everyPodSpec()['the service sidecar']().pod.containers[0]!.resources).toEqual({ limits: { cpu: '1' } });
    });

    // A microVM RuntimeClass sizes the guest from the sum of the pod's cpu limits: on the chart's
    // default class, the measured pod (agent, supervisor, exporter, gate, two services) stays within
    // 11 cpu, and the gate, which runs the parallel gates, has the largest cap.
    it('sizes the default chart class’s measured runner pod by role: cpu limits sum ≤ 11, the gate’s the largest', () => {
        const values = parseYaml(
            readFileSync(new URL('../../../charts/factory/values.yaml', import.meta.url), 'utf8')
        ) as { runner: { classes: { standard: unknown } } };
        const config = {
            ...loadDriverConfig({
                EXECUTOR: 'kubernetes',
                K8S_NAMESPACE: namespace,
                RUNNER_CLASSES: JSON.stringify({ standard: values.runner.classes.standard }),
                RUNNER_DEFAULT_CLASS: 'standard',
            }),
            servicesEnabled: true,
        };
        const measured: BoardJob = {
            ...gatedOf(job),
            ...SUPERVISED,
            executorType: 'claude-code',
            services: [
                {
                    name: 'db',
                    image: 'postgres:17',
                    environment: [],
                    tmpfs: [{ path: '/var/lib/postgresql/data', size: '2Gi' }],
                },
                { name: 's3', image: 'minio', environment: [] },
            ],
        };
        const pod = runnerJobSpec(config, measured, { id: SESSION, resume: false }).spec.template.spec;
        const running = [
            ...pod.containers,
            ...(pod.initContainers ?? []).filter((container) => container.restartPolicy === 'Always'),
        ];
        expect(running.map((container) => container.name).sort()).toEqual(
            [AGENT_CONTAINER, SUPERVISOR_CONTAINER, EXPORTER_CONTAINER, 'gate', 'svc-db', 'svc-s3'].sort()
        );
        const cpuOf = (container: (typeof running)[number]): number => {
            const limit = container.resources?.limits?.cpu;
            expect(limit, `${container.name} has a cpu limit`).toEqual(expect.any(String));
            return Number(cpuQuantityToCores(limit!));
        };
        const sum = running.reduce((total, container) => total + cpuOf(container), 0);
        expect(sum).toBeLessThanOrEqual(11);
        const gate = cpuOf(running.find((container) => container.name === 'gate')!);
        for (const container of running.filter((candidate) => candidate.name !== 'gate')) {
            expect(cpuOf(container), container.name).toBeLessThan(gate);
        }
    });

    // Issue #507 and #773 (D6): a gate runs the whole suite, so it is limited by its class's
    // gateResources from the start, and requests the idle loop's figures while the agent runs — resized
    // up for verify, so no memory limit is ever lowered under a running suite. An unset gate slot is the runner's.
    it('sizes the gate sidecar idle under the gate limits while the agent keeps the runner resources', () => {
        const config = loadDriverConfig({
            EXECUTOR: 'kubernetes',
            K8S_NAMESPACE: namespace,
            ...sized(
                { requests: { cpu: '500m', memory: '1Gi' }, limits: { cpu: '4' } },
                { requests: { cpu: '2', memory: '2Gi' } }
            ),
        });
        expect(gateView(config, job).pod.containers[0]!.resources).toEqual({
            requests: { cpu: '100m', memory: '128Mi' },
            limits: { cpu: '4' },
        });
        // The runner's pod keeps the runner's sizing, through its agent.
        const runnerPod = runnerJobSpec(config, repoJob, { id: SESSION, resume: false });
        expect(runnerPod.spec.template.spec.containers[0]!.resources).toEqual({
            requests: { cpu: '500m', memory: '1Gi' },
            limits: { cpu: '4' },
        });
    });

    it.each(SIZED_POD_NAMES)('carries no resources on %s when none are configured', (name) => {
        expect(everyPodSpec()[name]().pod.containers[0]!.resources).toBeUndefined();
    });

    // R1-6: the idle request never exceeds what the gate is configured to request or limited to.
    it('keeps the gate sidecar’s idle requests within limits set below the idle figures', () => {
        const config = loadDriverConfig({
            EXECUTOR: 'kubernetes',
            K8S_NAMESPACE: namespace,
            ...sized({}, { limits: { cpu: '50m', memory: '64Mi' } }),
        });
        expect(gateView(config, job).pod.containers[0]!.resources).toEqual({
            requests: { cpu: '50m', memory: '64Mi' },
            limits: { cpu: '50m', memory: '64Mi' },
        });
        const unset = loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: namespace });
        expect(gateView(unset, job).pod.containers[0]!.resources).toEqual({
            requests: { cpu: '100m', memory: '128Mi' },
        });
    });
});

// Every pod runs once and never talks to the apiserver: no restart, no service-account token.
// Every Job-backed pod is bounded by a deadline of its own, never retried, and reaped once done.
describe('the lifecycle of every pod the driver specs', () => {
    it.each(POD_NAMES)('runs %s once, without a service-account token', (name) => {
        const { pod } = everyPodSpec()[name]();
        expect(pod.restartPolicy).toBe('Never');
        expect(pod.automountServiceAccountToken).toBe(false);
    });

    it.each(POD_NAMES)('bounds %s with a deadline of its own, never retries it and reaps its pod', (name) => {
        const { job: jobObject } = everyPodSpec()[name]();
        expect(jobObject.spec.activeDeadlineSeconds).toBeGreaterThan(0);
        expect(jobObject.spec.backoffLimit).toBe(0);
        expect(jobObject.spec.ttlSecondsAfterFinished).toBeGreaterThan(0);
    });
});

/*
 * Issue #382. Every pod the driver specs runs code it did not write — the agent's commands, the
 * repository's scripts, a gate, a helper, a declared service's image. The hardening below is what
 * stands between that code and the node, and it is unconditional: there is no config knob, because
 * an operator who can turn it off is an operator who will find it off after an incident.
 *
 * The list above is hand-written and can fall behind; the source-scan test below pins that every
 * Job spec lives in `k8s-podspec.ts`. This suite pins the hardening on each pod in it.
 */
describe('the pod hardening on every pod the driver specs (#382)', () => {
    // A capability is a slice of root the kernel hands a process without asking anyone. An agent
    // run needs none of them: it reads, writes and compiles inside its own worktree. Dropping ALL
    // is what makes `CAP_NET_RAW` (ARP spoofing a neighbour pod) and `CAP_DAC_OVERRIDE` (reading
    // past the file modes on the shared claim) unavailable rather than merely unused.
    it.each(POD_NAMES)('drops every capability on %s', (name) => {
        expect(everyPodSpec()[name]().pod.containers[0]!.securityContext?.capabilities?.drop).toEqual(['ALL']);
    });

    // Without this a setuid binary inside the image re-acquires what the drop above removed, and
    // the drop becomes decoration. The two are one control; they are asserted separately because
    // a regression reaches for one at a time.
    it.each(POD_NAMES)('refuses privilege escalation on %s', (name) => {
        expect(everyPodSpec()[name]().pod.containers[0]!.securityContext?.allowPrivilegeEscalation).toBe(false);
    });

    // Issue #814: the agent starts as root to launch its tool broker, with exactly the two
    // capabilities a uid switch needs; factory-launch drops both before the CLI starts.
    it('starts the agent as root with SETUID and SETGID added, and nothing else', () => {
        expect(
            containerView(loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: namespace }), job, AGENT_CONTAINER)
                .pod.containers[0]!.securityContext
        ).toEqual({
            allowPrivilegeEscalation: false,
            capabilities: { drop: ['ALL'], add: ['SETUID', 'SETGID'] },
            runAsUser: 0,
            runAsGroup: 0,
        });
    });

    it.each(POD_NAMES)('adds no capability to any other container of %s, nor starts one as root', (name) => {
        const { pod } = everyPodSpec()[name]();
        const spec = pod as typeof pod & { initContainers?: typeof pod.containers };
        const others = [...spec.containers, ...(spec.initContainers ?? [])].filter(
            (container) => (container as { name?: string }).name !== AGENT_CONTAINER
        );
        for (const container of others) {
            const context = container.securityContext as { capabilities?: { add?: string[] }; runAsUser?: number };
            expect(context?.capabilities?.add).toBeUndefined();
            expect(context?.runAsUser).not.toBe(0);
        }
    });

    // Pod level, not container level: seccomp is a property of the whole pod's containers, and
    // naming it once is what keeps a future sidecar from being born unfiltered. RuntimeDefault is
    // the runtime's own profile — it blocks the syscalls a container has no business making
    // (keyctl, the kernel module calls) without the per-image tuning a Localhost profile needs.
    it.each(POD_NAMES)('runs %s under the runtime default seccomp profile', (name) => {
        expect(everyPodSpec()[name]().pod.securityContext?.seccompProfile).toEqual({ type: 'RuntimeDefault' });
    });

    // The deliberate absence, pinned so a future tightening reads the reason before it lands: an
    // agent run writes its caches, its HOME and its git worktree, and a read-only root filesystem
    // fails it on the first npm install. The workspace is the writable surface by design; see
    // docs/security.md, "What the hardening does not do".
    it.each(POD_NAMES)('sets no readOnlyRootFilesystem on %s, which an agent run needs', (name) => {
        expect(everyPodSpec()[name]().pod.containers[0]!.securityContext?.readOnlyRootFilesystem).toBeUndefined();
    });

    // A declared service is the one container in the fleet whose image the driver did not build: a
    // repository author names it in `.bellows.yaml` and the cluster pulls it. It is hardened like
    // everything else (the rows above), and the pod it shares with the agent carries no opt-out.
    it('hardens a declared service sidecar like every other container, its pod carrying no opt-out', () => {
        expect(everyPodSpec()['the service sidecar']().meta.labels['factory.unhardened']).toBeUndefined();
    });

    // The gate writes the shared checkout as a fixed uid:gid, on its own container: the pod's
    // securityContext keeps the seccomp profile and the volume's group (fsGroup), for every container of the pod.
    it('runs the gate sidecar as the gate uid:gid beside its hardening, the pod keeping the seccomp profile', () => {
        const { pod } = gateView(loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: namespace }), job);
        expect(pod.securityContext).toEqual({
            seccompProfile: { type: 'RuntimeDefault' },
            fsGroup: GATE_GID,
            fsGroupChangePolicy: 'OnRootMismatch',
        });
        expect(pod.containers[0]!.securityContext).toEqual({
            allowPrivilegeEscalation: false,
            capabilities: { drop: ['ALL'] },
            runAsUser: 1000,
            runAsGroup: 1000,
        });
    });

    // A microVM's root filesystem is virtiofs: the suites' scratch (vitest temp dirs, test git
    // clones, the gate's HOME) waited on FUSE there until every gate hit its deadline.
    // A memory emptyDir is the guest's tmpfs, charged to the gate's own memory limit.
    it('gives the gate sidecar alone a memory-backed /tmp', () => {
        const spec = runnerJobSpec(
            loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: namespace }),
            { ...gatedOf(job), executorType: 'claude-code', ...SUPERVISED },
            { id: SESSION, resume: false }
        );
        const pod = spec.spec.template.spec;
        expect(pod.volumes).toContainEqual({ name: 'gate-tmp', emptyDir: { medium: 'Memory' } });
        const members = [...(pod.initContainers ?? []), ...pod.containers];
        const mounting = members.filter((c) => c.volumeMounts.some((mount) => mount.name === 'gate-tmp'));
        expect(mounting.map((c) => c.name)).toEqual(['gate']);
        expect(mounting[0]!.volumeMounts).toContainEqual({ name: 'gate-tmp', mountPath: '/tmp' });
    });

    it('declares no gate /tmp volume on a pod without a gate', () => {
        const spec = runnerJobSpec(
            loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: namespace }),
            { ...job, executorType: 'claude-code', ...SUPERVISED },
            { id: SESSION, resume: false }
        );
        expect(spec.spec.template.spec.volumes.map((volume) => volume.name)).not.toContain('gate-tmp');
    });
});

// A docker class's group gets a daemon of its own: a `dockerd` native sidecar, up before the gate,
// reached over a unix socket only the agent, the gate and the daemon mount. Everything else about
// the pod — the agent's and the gate's hardening, the services' isolation — is as in any class.
describe('a docker class', () => {
    const DOCKER_IMAGE = `docker:27-dind@sha256:${'a'.repeat(64)}`;
    const classesEnv = {
        EXECUTOR: 'kubernetes',
        K8S_NAMESPACE: namespace,
        RUNNER_CLASSES: JSON.stringify({
            standard: {},
            sandbox: {
                runtimeClassName: 'kata',
                resources: { requests: { cpu: '1', memory: '2Gi' }, limits: { cpu: '4', memory: '8Gi' } },
                docker: true,
                dockerStorage: '6Gi',
                dockerResources: { requests: { cpu: '500m', memory: '1Gi' }, limits: { cpu: '2', memory: '8Gi' } },
            },
        }),
        RUNNER_DEFAULT_CLASS: 'standard',
        RUNNER_DOCKER_IMAGE: DOCKER_IMAGE,
    };
    const config = { ...loadDriverConfig(classesEnv), servicesEnabled: true };
    const podOf = (runnerClass: string, of: BoardJob = job) =>
        runnerJobSpec(
            config,
            {
                ...gatedOf(of),
                ...SUPERVISED,
                runnerClass,
                services: [{ name: 'cache', image: 'redis', environment: [] }],
            },
            { id: SESSION, resume: false }
        ).spec.template.spec;
    const named = (pod: ReturnType<typeof podOf>, name: string) => {
        const found = [...pod.containers, ...(pod.initContainers ?? [])].find((c) => c.name === name);
        if (!found) throw new Error(`the pod has no ${name} container`);
        return found;
    };
    const envOf = (container: { env: { name: string; value?: string }[] }, name: string) =>
        container.env.filter((entry) => entry.name === name);

    it('hands the daemon its registry mirrors as env, and none when unset', () => {
        expect(envOf(named(podOf('sandbox'), DOCKERD_CONTAINER), 'DOCKERD_MIRRORS')).toEqual([]);
        const mirrored = {
            ...loadDriverConfig({
                ...classesEnv,
                RUNNER_DOCKER_MIRRORS: '["https://mirror.example","https://registry.example/hub"]',
            }),
            servicesEnabled: true,
        };
        const pod = runnerJobSpec(
            mirrored,
            { ...gatedOf(job), ...SUPERVISED, runnerClass: 'sandbox' },
            { id: SESSION, resume: false }
        ).spec.template.spec;
        expect(envOf(named(pod, DOCKERD_CONTAINER), 'DOCKERD_MIRRORS')).toEqual([
            { name: 'DOCKERD_MIRRORS', value: 'https://mirror.example https://registry.example/hub' },
        ]);
        // The start script is unchanged: the mirrors are a parameter, never spliced into it.
        expect(named(pod, DOCKERD_CONTAINER).command).toEqual(dockerdStartArgv());
    });

    it('adds the dockerd sidecar: restartable, before the gate, privileged with no caps and no escalation field', () => {
        const pod = podOf('sandbox');
        const init = (pod.initContainers ?? []).map((c) => c.name);
        expect(init.indexOf(DOCKERD_CONTAINER)).toBe(0);
        expect(init.indexOf(DOCKERD_CONTAINER)).toBeLessThan(init.indexOf('gate'));
        const dockerd = named(pod, DOCKERD_CONTAINER);
        expect(dockerd.image).toBe(DOCKER_IMAGE);
        expect(dockerd.restartPolicy).toBe('Always');
        // Privileged inside the class's microVM: the apiserver refuses `allowPrivilegeEscalation:
        // false` beside `privileged: true`, and privileged holds every capability, so none is added.
        expect(dockerd.securityContext).toEqual({ privileged: true });
        expect(dockerd.command).toEqual(dockerdStartArgv());
        expect(dockerd.resources).toEqual({
            requests: { cpu: '500m', memory: '1Gi' },
            limits: { cpu: '2', memory: '8Gi' },
        });
        // An exec startupProbe on the shared socket: the gate after it starts only once the daemon answers.
        expect(dockerd.startupProbe?.exec.command.join(' ')).toContain(`unix://${DOCKER_SOCKET}`);
        expect(dockerd.volumeMounts).toEqual(
            expect.arrayContaining([
                { name: DOCKER_DATA_VOLUME, mountPath: DOCKER_DATA_ROOT },
                { name: DOCKER_TMP_VOLUME, mountPath: DOCKER_TMP_DIR },
                { name: DOCKER_SOCK_VOLUME, mountPath: DOCKER_SOCK_DIR },
                expect.objectContaining({ name: TASK_VOLUME, mountPath: TASK_MOUNT }),
            ])
        );
        expect(DOCKER_DATA_ROOT).toBe('/var/lib/docker');
        expect(DOCKER_SOCK_DIR).toBe('/run/factory-docker');
        expect(pod.volumes).toEqual(
            expect.arrayContaining([
                { name: DOCKER_DATA_VOLUME, emptyDir: { medium: 'Memory', sizeLimit: '6Gi' } },
                // The shared TMPDIR is the docker class's suite scratch: in memory, off virtiofs, as the gate's /tmp is.
                { name: DOCKER_TMP_VOLUME, emptyDir: { medium: 'Memory' } },
                { name: DOCKER_SOCK_VOLUME, emptyDir: {} },
            ])
        );
    });

    // The image's entrypoint generates TLS certificates and adds a TCP listener unless the cert dir
    // is empty; the daemon listens on its two unix sockets alone.
    it('dockerd carries DOCKER_TLS_CERTDIR empty', () => {
        expect(envOf(named(podOf('sandbox'), DOCKERD_CONTAINER), 'DOCKER_TLS_CERTDIR')).toEqual([
            { name: 'DOCKER_TLS_CERTDIR', value: '' },
        ]);
    });

    // A microVM RuntimeClass sizes the VM by its containers' limits: a container without one is
    // memory the VM never had. The class's own limits cover the agent, the gate, the services, the
    // reviewer and the daemon. The supervisor and the two small helpers take fixed pairs: the VM is
    // the SUM of the limits, so the supervisor never repeats the runner's.
    it('every container and init container of a docker-class runner pod and its readout Job carries cpu and memory limits', () => {
        const reviewing: BoardJob = {
            ...gatedOf(job),
            ...SUPERVISED,
            runnerClass: 'sandbox',
            reviewerProfiles: ['security'],
            services: [{ name: 'cache', image: 'redis', environment: [] }],
        };
        const pod = runnerJobSpec(config, reviewing, { id: SESSION, resume: false }).spec.template.spec;
        const all = [...pod.containers, ...(pod.initContainers ?? [])];
        expect(all.map((c) => c.name).sort()).toEqual(
            [
                AGENT_CONTAINER,
                DOCKERD_CONTAINER,
                EXPORTER_CONTAINER,
                SUPERVISOR_CONTAINER,
                'gate',
                'reviewer',
                'svc-cache',
                'task-init',
            ].sort()
        );
        for (const container of all) {
            expect(container.resources?.limits, container.name).toEqual({
                cpu: expect.any(String),
                memory: expect.any(String),
            });
        }
        expect(named(pod, SUPERVISOR_CONTAINER).resources).toEqual({
            requests: { cpu: '50m', memory: '64Mi' },
            limits: { cpu: '500m', memory: '1Gi' },
        });
        const reader = readerJobSpec(config, reviewing, 'reader', { argv: ['true'], env: {}, timeoutMs: 1000 });
        const readerPod = reader.spec.template.spec;
        for (const container of readerPod.containers) {
            expect(container.resources?.limits, container.name).toEqual({ cpu: '4', memory: '8Gi' });
        }
        // A class without a daemon sizes its supervisor and helpers by the same fixed pairs.
        const plain = podOf('standard');
        expect(named(plain, SUPERVISOR_CONTAINER).resources).toEqual(named(pod, SUPERVISOR_CONTAINER).resources);
        expect(named(plain, EXPORTER_CONTAINER).resources).toEqual({
            requests: { cpu: '50m', memory: '64Mi' },
            limits: { cpu: '250m', memory: '512Mi' },
        });
    });

    it('points the agent and the gate at the socket and the shared temp dir, their hardening unchanged', () => {
        const pod = podOf('sandbox');
        const plain = podOf('standard');
        for (const name of [AGENT_CONTAINER, 'gate']) {
            const container = named(pod, name);
            expect(envOf(container, 'DOCKER_HOST'), name).toEqual([
                { name: 'DOCKER_HOST', value: `unix://${DOCKER_SOCKET}` },
            ]);
            expect(envOf(container, 'TMPDIR'), name).toEqual([{ name: 'TMPDIR', value: DOCKER_TMP_DIR }]);
            expect(container.volumeMounts, name).toEqual(
                expect.arrayContaining([
                    { name: DOCKER_SOCK_VOLUME, mountPath: DOCKER_SOCK_DIR },
                    { name: DOCKER_TMP_VOLUME, mountPath: DOCKER_TMP_DIR },
                ])
            );
            expect(container.securityContext, name).toEqual(named(plain, name).securityContext);
        }
        expect(named(pod, 'gate').securityContext).toMatchObject({ runAsUser: 1000, capabilities: { drop: ['ALL'] } });
        expect(DOCKER_SOCKET).toBe('/run/factory-docker/docker.sock');
    });

    it('mounts the socket in the agent, the gate and dockerd alone: no svc-* member, no other container', () => {
        const pod = podOf('sandbox');
        const mounting = [...pod.containers, ...(pod.initContainers ?? [])]
            .filter((c) => c.volumeMounts.some((mount) => mount.name === DOCKER_SOCK_VOLUME))
            .map((c) => c.name)
            .sort();
        expect(mounting).toEqual([AGENT_CONTAINER, DOCKERD_CONTAINER, 'gate'].sort());
        expect(named(pod, 'svc-cache').volumeMounts.map((mount) => mount.name)).not.toContain(DOCKER_SOCK_VOLUME);
    });

    it('lets the platform DOCKER_HOST win over a claim value in a docker class only', () => {
        const claimed: BoardJob = { ...job, env: { DOCKER_HOST: 'tcp://10.0.0.1:2375', KEEP: '1' } };
        const sandbox = classClaimOf(config, { ...claimed, runnerClass: 'sandbox' });
        expect(sandbox.env).toEqual({ KEEP: '1' });
        const standard = classClaimOf(config, { ...claimed, runnerClass: 'standard' });
        expect(standard.env).toEqual(claimed.env);
        const agent = named(podOf('sandbox', sandbox), AGENT_CONTAINER);
        expect(envOf(agent, 'DOCKER_HOST')).toEqual([{ name: 'DOCKER_HOST', value: `unix://${DOCKER_SOCKET}` }]);
    });

    it('a non-docker class has no dockerd, no docker-sock volume, no DOCKER_HOST', () => {
        const pod = podOf('standard');
        const all = [...pod.containers, ...(pod.initContainers ?? [])];
        expect(all.map((c) => c.name)).not.toContain(DOCKERD_CONTAINER);
        expect(pod.volumes.filter((volume) => volume.name.startsWith('docker-'))).toEqual([]);
        for (const container of all) {
            expect(envOf(container, 'DOCKER_HOST'), container.name).toEqual([]);
            expect(container.volumeMounts.map((mount) => mount.name)).not.toContain(DOCKER_SOCK_VOLUME);
        }
    });
});

describe('readVerdict', () => {
    const depsOf = (request: K8sRequest): K8sDeps => ({
        request,
        sleep: async () => {},
        config: loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: namespace }),
    });

    it('retries a plain-text 400 Bad Request like a 5xx and answers the eventual 2xx', async () => {
        let reads = 0;
        const request: K8sRequest = () => {
            reads += 1;
            return reads <= 2
                ? Promise.resolve({ status: 400, body: '400 Bad Request' })
                : Promise.resolve({ status: 200, body: JSON.stringify({ status: { succeeded: 1 } }) });
        };
        const response = await readVerdict(depsOf(request), jobPath(namespace, 'j'), 'reading the job j');
        expect(response.status).toBe(200);
        expect(reads).toBe(3);
    });

    it('does not retry a JSON Status 400 — the API refused, and retrying would only repeat it', async () => {
        let reads = 0;
        const request: K8sRequest = () => {
            reads += 1;
            return Promise.resolve({
                status: 400,
                body: '{"kind":"Status","status":"Failure","reason":"Invalid","message":"Job.batch is invalid"}',
            });
        };
        const response = await readVerdict(depsOf(request), jobPath(namespace, 'j'), 'reading the job j');
        expect(response.status).toBe(400);
        expect(reads).toBe(1);
    });

    it('throws with the body in the message when the malformed 400 never stops', async () => {
        const request: K8sRequest = () => Promise.resolve({ status: 400, body: '400 Bad Request' });
        await expect(readVerdict(depsOf(request), jobPath(namespace, 'j'), 'reading the job j')).rejects.toThrow(
            /answered 400 .* in a row.*400 Bad Request/s
        );
    });
});

// The reviewer sidecar's container name, spelled raw: importing the constant would widen this file's reach.
/**
 * A run gets the model credential of its own executor type and none of the other's, whichever way it is
 * forwarded: the driver's own names (`RUNNER_ENV`) or the claim env, to the agent or the reviewer, on docker
 * and kubernetes. Table-driven over the derived list, so a name it gains is covered at once.
 */
const FOREIGN_EXECUTORS = [
    { label: 'claude-code', job, session: { id: SESSION, resume: false } },
    { label: 'opencode', job: opencodeJob, session: null },
];
const FOREIGN_DUMMY = 'dummy';
const MODEL_NAMES = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'OPENAI_API_KEY',
    'OPENROUTER_API_KEY',
    'OPENAI_COMPATIBLE_API_KEY',
];

describe.each(FOREIGN_EXECUTORS)('a $label run', ({ job: base, session }) => {
    const foreign = [...foreignCredentialNames(base)];
    const reviewing: BoardJob = { ...gatedOf(base), ...SUPERVISED, reviewerProfiles: ['security'] };
    const claim = Object.fromEntries(foreign.map((name) => [name, FOREIGN_DUMMY]));
    const configured = loadDriverConfig({
        RUNNER_ENV: [...foreign.filter((name) => !MODEL_NAMES.includes(name)), 'MY_OWN'].join(','),
    });
    const k8s = loadDriverConfig({
        EXECUTOR: 'kubernetes',
        RUNNER_CREDENTIALS_SECRET: 'model-credentials',
        RUNNER_ENV: [...foreign.filter((name) => !MODEL_NAMES.includes(name)), 'MY_OWN'].join(','),
    });

    it('gives no operator name to a read-only runner, on docker or on kubernetes', () => {
        const readOnly = { ...reviewing, access: 'read' as const, publish: false, env: { FROM_CLAIM: 'x' } };
        const names = [...foreign, 'MY_OWN'];
        const argv = dockerArgs(configured, readOnly, session, { envFile: '/tmp/env-file' });
        const reviewer = reviewerCreateArgs(configured, readOnly);
        for (const arg of [...argv, ...reviewer]) {
            expect(names.filter((name) => arg === name || arg.startsWith(`${name}=`))).toEqual([]);
        }
        const body = envFileBody(readOnly, configured);
        expect(names.filter((name) => body.includes(name))).toEqual([]);
        expect(body).toContain('FROM_CLAIM=x');
        const pod = runnerJobSpec(k8s, readOnly, session).spec.template.spec;
        for (const container of [...pod.containers, ...(pod.initContainers ?? [])]) {
            const env = container.env ?? [];
            expect(names.filter((name) => env.some((entry) => entry.name === name))).toEqual([]);
            // The Secret the operator names is not referenced at all.
            expect(JSON.stringify(container)).not.toContain('model-credentials');
        }
        const secret = Object.keys(runnerClaimEnv(readOnly));
        expect(secret).toContain('FROM_CLAIM');
        expect(names.filter((name) => secret.includes(name))).toEqual([]);
        // The same runner of a writable task gets it, so the list above is a real one.
        expect(dockerArgs(configured, { ...readOnly, access: 'write' }, session, { envFile: '/tmp/e' })).toContain(
            'MY_OWN'
        );
    });

    it('has a foreign list to test', () => {
        expect(foreign.length).toBeGreaterThan(2);
    });

    it.each(foreign)('never receives %s on docker, from RUNNER_ENV or the claim', (name) => {
        const withClaim = { ...base, env: { ...claim, MY_OWN: 'kept' } };
        const agent = dockerArgs(configured, withClaim, session, { envFile: '/tmp/env-file' });
        expect(agent.filter((arg) => arg === name || arg.startsWith(`${name}=`))).toEqual([]);
        expect(
            envFileBody(withClaim, configured)
                .split('\n')
                .map((line) => line.split('=')[0])
        ).not.toContain(name);
        const reviewer = reviewerCreateArgs(configured, reviewing);
        expect(reviewer.filter((arg) => arg === name || arg.startsWith(`${name}=`))).toEqual([]);
        expect(reviewer).toEqual(expect.arrayContaining(['-e', 'MY_OWN']));
    });

    it.each(foreign)('never receives %s on kubernetes, from the credentials Secret or the claim', (name) => {
        const pod = runnerJobSpec(k8s, { ...reviewing, env: { ...claim, MY_OWN: 'kept' } }, session).spec.template.spec;
        const agentEnv = pod.containers.find((container) => container.name === 'agent')?.env ?? [];
        const reviewer = pod.initContainers?.find((container) => container.name === 'reviewer');
        expect(reviewer).toBeDefined();
        for (const env of [agentEnv, reviewer?.env ?? []]) {
            expect(env.map((entry) => entry.name)).not.toContain(name);
            expect(env.map((entry) => entry.name)).toContain('MY_OWN');
        }
    });

    it.each(foreign)('never receives %s in a review step’s env', (name) => {
        const review = {
            ...base,
            id: '66666666-6666-4666-8666-666666666666',
            ingestToken: '99999999-9999-4999-8999-999999999999',
            rootJobId: base.rootJobId ?? base.id,
            userId: '44444444-4444-4444-8444-444444444444',
            workspacePath: 'bellows/44444444-4444-4444-8444-444444444444',
            repo: 'Bellows-AI/bellows',
            env: { ...claim, MY_OWN: 'kept' },
            reviewRun: { profile: 'security', ref: 'refs/factory/review/x/sec-1', timeoutMinutes: 5 },
        } as unknown as ReviewClaim;
        const step = reviewStepEnv({ config: configured }, review, session);
        expect(step?.env).toBeDefined();
        expect(Object.keys(step?.env ?? {})).not.toContain(name);
        expect(step?.env.MY_OWN).toBe('kept');
    });
});

/** A coordinator's subtask that names a repository: its checkout is an emptyDir of its own (`hasProtectedCheckout`). */
describe('a protected checkout', () => {
    const SOURCE_ROOT = '99999999-9999-4999-8999-999999999999';
    const config = loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: namespace });
    const subtask = (sourceRepo: string | null, repo: string | null = 'acme/widgets') =>
        ({
            ...job,
            ...SUPERVISED,
            repo,
            sourceVolume: {
                rootJobId: SOURCE_ROOT,
                repo: sourceRepo,
                volume: `factory-task-${SOURCE_ROOT}-1`,
                beside: true,
            },
        }) as BoardJob;
    const podOf = (j: BoardJob) => runnerJobSpec(config, j, { id: SESSION, resume: false }).spec.template.spec;
    const holders = (j: BoardJob) =>
        [...podOf(j).containers, ...(podOf(j).initContainers ?? [])].flatMap((c) =>
            (c.volumeMounts ?? []).filter((m) => m.name === 'ctl-checkout').map((m) => [c.name, m] as const)
        );

    it('is an emptyDir the supervisor mounts writable and the agent read-only, and no other container mounts', () => {
        const j = subtask(null);
        expect(podOf(j).volumes).toContainEqual({ name: 'ctl-checkout', emptyDir: {} });
        expect(holders(j)).toEqual(
            expect.arrayContaining([
                ['supervisor', { name: 'ctl-checkout', mountPath: '/factory/checkout' }],
                [AGENT_CONTAINER, { name: 'ctl-checkout', mountPath: '/factory/checkout', readOnly: true }],
            ])
        );
        expect(holders(j)).toHaveLength(2);
    });

    it('is not there for a repository task’s subtask, a subtask with no repository, or a run with no source', () => {
        for (const j of [subtask('acme/widgets'), subtask(null, null), { ...job, ...SUPERVISED } as BoardJob]) {
            expect(holders(j)).toEqual([]);
            expect(podOf(j).volumes.some((v) => v.name === 'ctl-checkout')).toBe(false);
        }
    });
});
