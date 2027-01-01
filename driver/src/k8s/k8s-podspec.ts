import {
    CLAIM_SEQ_MARK,
    COMMAND_MARK,
    JOB_LABEL,
    LEASE_LABEL,
    THREAD_LABEL,
    threadOf,
    RUNNER_CLASS_LABEL,
    SESSION_MARK,
    VOLUME_EXPORT_LABEL,
    VOLUME_EXPORT_RUN_LABEL,
} from '../labels.js';
import { CLAUDE_CODE } from '../executors.js';
import { defaultClassOf, jobClassOf, type RunnerClass } from '../runner-classes.js';
import {
    DOCKERD_SECURITY_CONTEXT,
    DOCKERD_CONTAINER,
    DOCKERD_ENV,
    dockerClientEnv,
    dockerClientMounts,
    dockerdMounts,
    dockerdStartupProbe,
    dockerVolumes,
} from './k8s-dockerd.js';
import { OTLP_HEADERS_ENV, TELEMETRY_CONFIG_VOLUME } from '../telemetry-config.js';
import { createHash } from 'node:crypto';
import type { BoardJob } from '../board/board.js';
import { executorImage, type DriverConfig } from '../config.js';
import {
    GATE_GID,
    gateEnv,
    GATE_UID,
    REVIEWER_HOME,
    REVIEWER_TREE_DIR,
    REVIEWER_TREE_PATH,
    opencodeDbPath,
    passEnvFor,
    runnerClaimEnv,
    runWorkingDir,
    transcriptDir,
    workspacePathOf,
} from '../claim.js';
import { hasProtectedCheckout } from '../publish/publish.js';
import { SOURCE_MOUNT, SOURCE_VOLUME, TASK_MOUNT, TASK_VOLUME, taskInitScript, taskPodVolume } from '../task-volume.js';
import {
    claudeTurnsScript,
    claudeExportScript,
    dockerdStartArgv,
    gateLoopArgv,
    opencodeReadoutScript,
    nodeEvalArgv,
    reviewerLaunchArgv,
    serviceProbeArgv,
    supervisorScript,
} from '../container-scripts.js';
import { commandMark, OPENCODE_EXPORT_LIMIT, type RunSession } from '../runner.js';
import { exportEnv, exportsTranscript } from '../transcript/transcript-export.js';
import {
    AGENT_CONTAINER,
    EXPORTER_CONTAINER,
    GATE_CONTAINER,
    REVIEWER_CONTAINER,
    MAILBOXES,
    mailboxesOf,
    SERVICE_GENERATIONS,
    serviceAckVolume,
    serviceContainerOf,
    SUPERVISOR_CONTAINER,
} from '../supervisor-contract.js';
import { assertServiceSpec, groupServices, SERVICE_ADDRESS, type ServiceSpec } from '../services/services.js';
import {
    agentMailboxEnv,
    backstopMs,
    gateImageOf,
    supervisorControlNames,
    supervisorLiterals,
} from '../supervisor/supervisor-plan.js';
import { JOB_ID, MS_PER_SECOND, TTL_SECONDS } from './k8s-transport.js';
import {
    agentLaunchHardeningField,
    containerHardeningField,
    doNotDisruptField,
    gateResourcesField,
    bindingMount,
    bindingVolume,
    HELPER_RESOURCES,
    mailboxMount,
    reviewerResourcesField,
    mailboxVolumes,
    podHardeningField,
    resourcesField,
    runnerVolumesField,
    schedulingField,
    schedulingOf,
    sourceThreadLabel,
    serviceResourcesField,
    SUPERVISOR_RESOURCES,
    type ContainerSecurityContext,
    type PrivilegedSecurityContext,
    type PodResources,
    type PodSecurityContext,
    type RunnerMount,
    type RunnerVolume,
} from './k8s-podfields.js';
import { assertWorktreeResolvable, runnerPlan } from '../runner-plan/runner-plan.js';

/**
 * The kubernetes executor's pure Job/pod spec builders — the `dockerArgs` analogue for every
 * shape this driver POSTs to the API server: the runner pod (the agent, the task supervisor, the
 * transcript exporter and the gate container), and the opencode-session / claude-turns aux
 * readouts. Everything security-relevant
 * about a runner is decided here, and pinned by tests for that reason. The transport, polling,
 * fence and runner assembly live in the sibling `k8s-*.ts` files this one has no dependency on;
 * see docs/kubernetes.md for the full map.
 */

/** One env entry for the runner container. A `valueFrom` entry names a Secret key; it never carries one. */
interface EnvVar {
    name: string;
    value?: string;
    valueFrom?: { secretKeyRef: { name: string; key: string; optional?: boolean } };
}

/** One container of the runner pod: the agent, the task supervisor, the transcript exporter, or the gate. */
export interface RunnerPodContainer {
    name: string;
    image: string;
    imagePullPolicy: string;
    /** `Always` makes an init container a native sidecar: the gate and the services, up beside the main containers. */
    restartPolicy?: 'Always';
    /** A service sidecar's generation probe: what the kubelet restarts it on. */
    livenessProbe?: {
        exec: { command: string[] };
        periodSeconds: number;
        timeoutSeconds: number;
        failureThreshold: number;
    };
    /** The `dockerd` sidecar's socket probe: the init containers after it start once it passes. */
    startupProbe?: { exec: { command: string[] }; periodSeconds: number; failureThreshold: number };
    resources?: PodResources;
    /** The executor hardening — `containerHardeningField`, always present; a docker class's `dockerd` alone is privileged. */
    securityContext: ContainerSecurityContext | PrivilegedSecurityContext;
    env: EnvVar[];
    /** The supervisor and the exporter run a script by content; the agent runs its image's entrypoint. */
    command?: string[];
    args?: string[];
    workingDir?: string;
    volumeMounts: RunnerMount[];
}

/**
 * The batch/v1 Job object. Structural on purpose: this package depends on nothing, so there is no
 * kubernetes types package to import and none is missed — the API server validates the rest.
 */
export interface RunnerJobSpec {
    apiVersion: 'batch/v1';
    kind: 'Job';
    metadata: {
        name: string;
        labels: Record<string, string>;
        annotations: Record<string, string>;
    };
    spec: {
        backoffLimit: 0;
        completions: 1;
        parallelism: 1;
        activeDeadlineSeconds: number;
        ttlSecondsAfterFinished: number;
        template: {
            metadata: {
                labels: Record<string, string>;
                /** The disruption opt-out (doNotDisruptField) — the POD's metadata, never the Job's. */
                annotations?: Record<string, string>;
            };
            spec: {
                restartPolicy: 'Never';
                automountServiceAccountToken: false;
                /** The executor hardening — `podHardeningField`, always present. */
                securityContext: PodSecurityContext;
                imagePullSecrets?: { name: string }[];
                /** The declared service names on the pod's own loopback; absent with none. */
                hostAliases?: { ip: string; hostnames: string[] }[];
                /** The runner group's scheduling knobs — `schedulingField`, absent when unset. */
                nodeSelector?: Record<string, string>;
                tolerations?: Record<string, unknown>[];
                affinity?: Record<string, unknown>;
                /** The runner RuntimeClass — `schedulingField`, absent when unset. */
                runtimeClassName?: string;
                /** The gate and service sidecars. */
                initContainers?: RunnerPodContainer[];
                /** The agent, the supervisor beside it and, for a run that exports its transcript, the exporter. */
                containers: RunnerPodContainer[];
                volumes: RunnerVolume[];
            };
        };
    };
}

/**
 * The model credentials by reference: each `passEnv` name read from the bring-your-own credentials
 * Secret. The agent container and the reviewer sidecar carry this and no other Secret. A name in
 * `claimed` is skipped: the claim's own value (empty included) wins, as docker drops it from `-e`.
 */
export function credentialsSecretEnv(
    config: DriverConfig,
    job: BoardJob,
    claimed: Readonly<Record<string, string>>
): EnvVar[] {
    const env: EnvVar[] = [];
    if (config.credentialsSecret) {
        for (const name of passEnvFor(config, job).filter((n) => !Object.hasOwn(claimed, n))) {
            env.push({
                name,
                valueFrom: {
                    secretKeyRef: {
                        name: config.credentialsSecret,
                        key: name,
                        // A bring-your-own Secret missing a key would hold the pod in
                        // CreateContainerConfigError, burning the attempt on a configuration
                        // problem. The docker runner's missing credential is an empty `-e NAME`
                        // and a warning; optional is the closest kubernetes gets to that.
                        optional: true,
                    },
                },
            });
        }
    }
    return env;
}

/**
 * The board's stacked environment plus every credential the pod carries by reference: the
 * bring-your-own credentials Secret, the claim env (the per-attempt
 * Secret `runnerJobSpec`'s caller creates), the telemetry/board URLs, and the runner's own
 * branch-ingest attempt pair. Pulled out of `runnerJobSpec` purely to keep that function's
 * complexity readable — every value here is a NAME or a literal path/URL, never a credential
 * value, the same rule the whole file is pinned on.
 */
function runnerCredentialEnv(config: DriverConfig, job: BoardJob): EnvVar[] {
    // The board's stacked environment, same discipline: names in the pod spec, values in the
    // per-attempt Secret (created before the Job — see create()). claimEnv has already dropped the
    // reserved names; the gate registration key (`job.gateEnv`) is the driver's and is no agent env.
    // NOT optional: this driver created this exact Secret moments earlier under
    // this attempt's own lease token, so a missing key is a bug and must fail loud
    // (CreateContainerConfigError) rather than start the pod silently without its env.
    const secretEnv = runnerClaimEnv(job);
    const env: EnvVar[] = credentialsSecretEnv(config, job, secretEnv);
    for (const name of Object.keys(secretEnv)) {
        env.push({ name, valueFrom: { secretKeyRef: { name: secretName(job), key: name } } });
    }

    // Where a runner's telemetry goes. A literal value like WORKDIR, because an OTLP endpoint is a
    // path, not a credential — and unlike docker, a pod has no network to join that would make the
    // image's baked `collector:4318` resolve, so this process names the collector its spec runs on.
    // The chart overrides it; the default names the compose collector, which is what keeps
    // telemetry flowing wherever a runtime can reach it.
    env.push({ name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: config.otelEndpoint });

    // Where the runner's branch reporter posts — the board's own URL, a literal like the OTEL
    // endpoint beside it. A URL is a path, not a credential, in a spec anyone with `get pods`
    // can read; the same default-and-override the docker runner forwards.
    env.push({ name: 'FACTORY_STATS_URL', value: config.statsUrl });

    // The runner's branch-ingest credential — the attempt it runs for, as a job id + lease
    // token pair. Both are CREDENTIALS (the lease token most of all: it is what makes the pair
    // attempt-scoped), so the names travel in the pod spec and the values ride the per-attempt
    // Secret by reference — never a value here, which anyone who can `get pods` can read.
    env.push(
        { name: 'RUNNER_JOB_ID', valueFrom: { secretKeyRef: { name: secretName(job), key: 'RUNNER_JOB_ID' } } },
        {
            name: 'RUNNER_LEASE_TOKEN',
            valueFrom: { secretKeyRef: { name: secretName(job), key: 'RUNNER_LEASE_TOKEN' } },
        },
        // The telemetry export credential, the same way: the CLI's OTLP exporter reads it here.
        { name: OTLP_HEADERS_ENV, valueFrom: { secretKeyRef: { name: secretName(job), key: OTLP_HEADERS_ENV } } }
    );
    return env;
}

/**
 * The task supervisor's container: the trusted half of the pod. It runs `scripts/supervisor.cjs` by
 * content in the executor image and mounts all four mailboxes and the thread's task volume —
 * the steps it runs for the driver (the sync, the probe, the publish, the helpers, the reclaim) work
 * on the task worktree — and nothing else of the member's: no telemetry config and no claim env. A
 * step's credentials arrive with the step over its authenticated channel (`supervised-steps.ts`),
 * never as this container's spec; the attempt's control pair reaches it by Secret reference, like
 * every credential in this file. It has no ServiceAccount token (the pod has none) and so no
 * Kubernetes API access. The driver keeps the lease, the claim fence and the reaper.
 */
function supervisorContainer(
    config: DriverConfig,
    job: BoardJob,
    group: {
        exporting: boolean;
        agentless: boolean;
        gated: boolean;
        reviewing: boolean;
        services: readonly ServiceSpec[];
    }
): RunnerPodContainer {
    return {
        name: SUPERVISOR_CONTAINER,
        image: executorImage(config, job.executorType),
        imagePullPolicy: config.imagePullPolicy,
        // A fixed pair on every class: a microVM is sized by the sum of its containers' limits.
        ...fixedResourcesField(SUPERVISOR_RESOURCES),
        ...containerHardeningField(),
        command: nodeEvalArgv(supervisorScript),
        env: [
            ...supervisorLiterals(config, job, group).map(([name, value]) => ({ name, value })),
            ...supervisorControlNames(job).map((name) => ({
                name,
                valueFrom: { secretKeyRef: { name: secretName(job), key: name } },
            })),
        ],
        volumeMounts: [
            taskMount(),
            // A subtask's source, read-only: the supervisor's scan of it (`source-scan.cjs`) runs where the agent cannot forge it.
            ...(!group.agentless && job.sourceVolume
                ? [{ name: SOURCE_VOLUME, mountPath: SOURCE_MOUNT, readOnly: true as const }]
                : []),
            ...mailboxesOf(group.reviewing, hasProtectedCheckout(job)).map((box) => mailboxMount(box, 'rw')),
            bindingMount,
            ...serviceRestartMounts(group.services),
        ],
    };
}

/** The supervisor's half of the services' restart: every generation to write, every acknowledgement to read. */
const serviceRestartMounts = (services: readonly ServiceSpec[]): RunnerMount[] =>
    services.length === 0
        ? []
        : [
              { name: SERVICE_GENERATIONS.volume, mountPath: SERVICE_GENERATIONS.path },
              ...services.map(({ name }) => ({
                  name: serviceAckVolume(name),
                  mountPath: `${SERVICE_GENERATIONS.ackRoot}/${name}`,
              })),
          ];

/**
 * How often the kubelet runs a service sidecar's generation probe, how long one exec may take, and the
 * misses in a row it restarts it on. A timed-out exec counts as a miss, and in a loaded microVM one exec
 * can outrun the kubelet's 1 s default — so a timeout alone never restarts a healthy service mid-gate.
 * The period leaves room for the timeout, so a slow exec never overlaps the next. A real generation
 * bump fails every probe at once: the restart lands 30–45 s after it (three misses 15 s apart), and at
 * worst, every exec timing out, 3 × (15 + 10) s — inside the supervisor's `SERVICE_RESTART_TIMEOUT_S`.
 * The 15 s period (2 s before) leaves a restarted container up to a period without its first
 * probe, so the bump first re-arms the acks and waits for a fresh one: at most one more
 * period, ≈ 25 + 75 + kubelet back-off + 25 s, still well inside the 300 s budget.
 */
const SERVICE_PROBE_PERIOD_SECONDS = 15;
const SERVICE_PROBE_TIMEOUT_SECONDS = 10;
const SERVICE_PROBE_FAILURES = 3;

/**
 * One declared service as a native sidecar of the task pod: up beside the supervisor
 * for the whole group and reached on the pod's own loopback by its declared name (`hostAliases`).
 * Hardened like every container — the declared `user:` is its uid:gid, an image default otherwise —
 * with the claim's environment as literals: those were already world-readable in the author's
 * `.bellows.yaml`. It mounts nothing of the task: the generations read-only and its own
 * acknowledgement directory, for the liveness probe that is its restart (`serviceProbeArgv`), and
 * its declared tmpfs mounts — memory emptyDirs whose size is added to its memory request and limit.
 */
function serviceSidecar(config: DriverConfig, job: BoardJob, spec: ServiceSpec): RunnerPodContainer {
    assertServiceSpec(job, spec);
    const hardened = containerHardeningField().securityContext;
    return {
        name: serviceContainerOf(spec.name),
        image: spec.image,
        imagePullPolicy: config.imagePullPolicy,
        restartPolicy: 'Always',
        ...serviceResourcesField(jobClassOf(config, job).runnerResources, spec.tmpfs),
        securityContext: {
            ...hardened,
            ...(spec.user ? { runAsNonRoot: true as const, runAsUser: spec.user.uid, runAsGroup: spec.user.gid } : {}),
        },
        env: spec.environment.map(({ key, value }) => ({ name: key, value })),
        livenessProbe: {
            exec: { command: serviceProbeArgv(spec.name) },
            periodSeconds: SERVICE_PROBE_PERIOD_SECONDS,
            timeoutSeconds: SERVICE_PROBE_TIMEOUT_SECONDS,
            failureThreshold: SERVICE_PROBE_FAILURES,
        },
        volumeMounts: [
            { name: SERVICE_GENERATIONS.volume, mountPath: SERVICE_GENERATIONS.path, readOnly: true },
            { name: serviceAckVolume(spec.name), mountPath: SERVICE_GENERATIONS.ackPath },
            ...(spec.tmpfs ?? []).map(({ path }, index) => ({
                name: serviceTmpfsVolume(spec.name, index),
                mountPath: path,
            })),
        ],
    };
}

/** The memory emptyDir behind a service's `index`-th declared tmpfs. */
const serviceTmpfsVolume = (service: string, index: number): string => `svc-tmp-${service}-${index}`;

/** The pod fields the declared services add: their names on loopback, the restart's volumes and the tmpfs mounts. */
function servicesPodFields(services: readonly ServiceSpec[]): {
    hostAliases?: { ip: string; hostnames: string[] }[];
    volumes: RunnerVolume[];
} {
    if (services.length === 0) return { volumes: [] };
    return {
        hostAliases: [{ ip: SERVICE_ADDRESS, hostnames: services.map(({ name }) => name) }],
        volumes: [
            ...[SERVICE_GENERATIONS.volume, ...services.map(({ name }) => serviceAckVolume(name))].map((name) => ({
                name,
                emptyDir: {},
            })),
            ...services.flatMap(({ name, tmpfs }) =>
                (tmpfs ?? []).map(({ size }, index) => ({
                    name: serviceTmpfsVolume(name, index),
                    emptyDir: { medium: 'Memory' as const, sizeLimit: size },
                }))
            ),
        ],
    };
}

/**
 * The gate container: the declared gate image as a native sidecar, up beside the
 * supervisor for the whole group, running the gate loop over the mailbox only the two of them mount
 * (`scripts/gate-loop.sh`). Its working directory is that mailbox: each request names its worktree,
 * which the sync may have recreated since. It writes the shared task worktree, so it writes as the
 * uid:gid every other writer on that tree uses — the executor images' `USER node` (1000:1000) — with a
 * HOME that uid can write; the declared image's own default (root, usually) would leave files the
 * uid-1000 reclaim can never remove. Its env is the gate env's own literals: the claim env and the
 * GitHub token ride each request, never this spec. It is sized idle (`gateResourcesField`) and
 * resized in place for verify. In a docker class it is a daemon client: DOCKER_HOST, TMPDIR and their mounts.
 */
function gateSidecar(config: DriverConfig, job: BoardJob, image: string, docker: boolean): RunnerPodContainer {
    const hardened = containerHardeningField().securityContext;
    return {
        name: GATE_CONTAINER,
        image,
        imagePullPolicy: config.imagePullPolicy,
        restartPolicy: 'Always',
        ...gateResourcesField(jobClassOf(config, job)),
        securityContext: { ...hardened, runAsUser: GATE_UID, runAsGroup: GATE_GID },
        command: gateLoopArgv(),
        workingDir: MAILBOXES.gate.path,
        env: [...gateEnv(job), ...(docker ? dockerClientEnv() : [])].map(([name, value]) => ({ name, value })),
        volumeMounts: [
            taskMount(),
            mailboxMount(MAILBOXES.gate, 'rw'),
            { name: GATE_TMP_VOLUME, mountPath: '/tmp' },
            ...(docker ? dockerClientMounts() : []),
        ],
    };
}

/**
 * The gate's /tmp — its HOME, the suites' temp dirs and their test git clones — in memory:
 * a microVM's root filesystem is virtiofs, where that scratch waited on FUSE until every gate hit its
 * deadline. A memory emptyDir is the guest's tmpfs; its pages are charged to the gate's memory limit,
 * which bounds it (a Kata guest ignores `sizeLimit`, so none is set). It outlives a gate container
 * restart and goes with the pod.
 */
const GATE_TMP_VOLUME = 'gate-tmp';

/**
 * A docker class's daemon: the digest-pinned dind image as a native sidecar, first of the init
 * containers so the gate after it starts only once its startupProbe answers on the shared socket.
 * Privileged in the class's microVM, which is the boundary (`DOCKERD_SECURITY_CONTEXT`): no added
 * capability, no `allowPrivilegeEscalation`, under the pod's RuntimeDefault seccomp profile. It
 * mounts the task volume and the shared temp dir at the clients' own paths, so their bind mounts
 * resolve, its memory-backed data root and the socket. Sized by the class's `dockerResources`, whose
 * limits a docker class must set; an empty DOCKER_TLS_CERTDIR keeps the entrypoint off TCP.
 */
function dockerdSidecar(config: DriverConfig, runnerClass: RunnerClass): RunnerPodContainer {
    if (!config.runnerDockerImage)
        throw new Error(`RUNNER_DOCKER_IMAGE is required by the docker class ${runnerClass.name}`);
    return {
        name: DOCKERD_CONTAINER,
        image: config.runnerDockerImage,
        imagePullPolicy: config.imagePullPolicy,
        restartPolicy: 'Always',
        ...resourcesField(runnerClass.dockerResources),
        securityContext: { ...DOCKERD_SECURITY_CONTEXT },
        command: dockerdStartArgv(),
        // The registry mirrors, a parameter of the script it turns into `--registry-mirror` flags.
        env: [
            ...DOCKERD_ENV,
            ...(config.runnerDockerMirrors.length > 0
                ? [{ name: 'DOCKERD_MIRRORS', value: config.runnerDockerMirrors.join(' ') }]
                : []),
        ],
        startupProbe: dockerdStartupProbe(),
        volumeMounts: [taskMount(), ...dockerdMounts()],
    };
}

/**
 * The reviewer container: the executor image as a native sidecar, dormant beside the
 * supervisor for the whole group, running the review loop over the review mailbox only the two of
 * them mount (`scripts/review-loop.sh`). It starts as the agent does — root with the launch pair —
 * through factory-launch --reviewer, which starts the tool broker and drops to REVIEWER_UID — not the
 * CLI's, the tool's or the gate's — so none of them can signal a review, and a review's tool commands
 * run as the tool uid with no attempt lease and no telemetry credential. It holds nothing a publication needs: no
 * publish token, no credential helper, no claim env and no Secret reference but the model credentials Secret the agent also reads — of the attempt Secret it mounts the telemetry-config key alone, which names no credential. Each request carries the
 * review's own environment and is gone before the review starts. Its tree is the task volume,
 * read-only (the shared clone and the review's worktree are in it), but for its HOME, a fixed
 * directory of that tree it mounts read-write (`REVIEWER_TREE_DIR`). Sized idle (`reviewerResourcesField`) and resized in place for a review.
 */
function reviewerSidecar(config: DriverConfig, job: BoardJob): RunnerPodContainer {
    // The agent's own telemetry-config mount (one key of the pod's telemetry volume): the image's
    // baked file names the compose collector and outranks a review's env. It names no credential;
    // each review's own rides that review's env (review-step.ts).
    const telemetry = runnerVolumesField(config, job, secretName(job)).mounts.find(
        (mount) => mount.name === TELEMETRY_CONFIG_VOLUME
    );
    return {
        name: REVIEWER_CONTAINER,
        image: executorImage(config, job.executorType),
        imagePullPolicy: config.imagePullPolicy,
        restartPolicy: 'Always',
        ...reviewerResourcesField(jobClassOf(config, job)),
        ...agentLaunchHardeningField(),
        command: reviewerLaunchArgv(),
        workingDir: MAILBOXES.review.path,
        env: [{ name: 'HOME', value: REVIEWER_HOME }, ...credentialsSecretEnv(config, job, {})],
        volumeMounts: [
            taskMount({ readOnly: true }),
            mailboxMount(MAILBOXES.review, 'rw'),
            // The one place it writes: its HOME, a fixed directory of the member tree (the session
            // state a lost pod's replacement resumes from), mounted over the read-only tree above.
            taskMount({ subPath: REVIEWER_TREE_DIR, mountPath: REVIEWER_HOME }),
            ...(telemetry ? [telemetry] : []),
        ],
    };
}

/** A fixed requests/limits pair as a container's resources, copied so no spec shares the constant. */
function fixedResourcesField(pair: {
    requests: { cpu: string; memory: string };
    limits: { cpu: string; memory: string };
}): { resources: PodResources } {
    return { resources: { requests: { ...pair.requests }, limits: { ...pair.limits } } };
}

/**
 * The init container that makes the reviewer's home on a fresh task volume (`scripts/task-init.sh`)
 * before the reviewer's subPath mount names it: the kubelet would create it root-owned, which the
 * reviewer's uid cannot write. It runs as the supervisor's uid in the task group, so the directory
 * is group-writable for the reviewer.
 */
function taskInitContainer(config: DriverConfig, job: BoardJob): RunnerPodContainer {
    return {
        name: 'task-init',
        image: executorImage(config, job.executorType),
        imagePullPolicy: config.imagePullPolicy,
        ...fixedResourcesField(HELPER_RESOURCES),
        ...containerHardeningField(),
        env: [],
        command: ['sh', '-c', taskInitScript, 'init', REVIEWER_TREE_PATH],
        volumeMounts: [taskMount()],
    };
}

/**
 * The continuous claude-code transcript exporter (`claude-export.cjs`), the third container of the
 * pod: beside the agent and under the supervisor, so a kill of the agent leaves it running to drain
 * what the agent wrote — the pod only ends once the supervisor has had it close its manifests. It
 * holds no credential: it sends through the supervisor's relay socket in their shared mailbox. It
 * mounts the member's workspace (the transcripts, its own cursor files) and the one mailbox it
 * shares with the supervisor.
 */
function exporterContainer(config: DriverConfig, job: BoardJob): RunnerPodContainer {
    return {
        name: EXPORTER_CONTAINER,
        image: executorImage(config, job.executorType),
        imagePullPolicy: config.imagePullPolicy,
        ...fixedResourcesField(HELPER_RESOURCES),
        ...containerHardeningField(),
        command: ['node', '-e', claudeExportScript],
        env: exportEnv(config, job).map(([name, value]) => ({ name, value })),
        volumeMounts: [taskMount(), mailboxMount(MAILBOXES.export, 'rw')],
    };
}

/**
 * The agent's container and the volumes it needs: the thread's task volume and telemetry
 * config, and of the supervisor's mailboxes only the two the agent may touch.
 *
 * WORKDIR is the one literal value: a path, not a credential. Every forwarded credential is a
 * NAME only — the value lives in a Secret the cluster already holds, and `valueFrom` is what
 * keeps it out of the pod spec, which anyone who can `get pods` can read. A repo job starts in its
 * task worktree, the same tree the docker runner's WORKDIR names (`runWorkingDir`),
 * because the close-time readout scopes the session scrape by this exact string.
 */
function agentPart(
    config: DriverConfig,
    job: BoardJob,
    session: RunSession | null
): { container: RunnerPodContainer; volumes: RunnerVolume[] } {
    const env: EnvVar[] = [{ name: 'WORKDIR', value: runWorkingDir(job) }, ...runnerCredentialEnv(config, job)];
    const { mounts, volumes } = runnerVolumesField(config, job, secretName(job));
    // A docker class's daemon client: the platform endpoint wins over any claim value (`classClaimOf`).
    const docker = jobClassOf(config, job).docker;

    // The argv each CLI speaks, and the executor-specific env beside it (opencode's session
    // database path, or claude-code's transcript store and session id) — decided once, for both
    // platforms, in runner-plan.ts, and RENDERED here as pod env and container args. The docker
    // runner renders the SAME plan as `-e NAME=value` plus the argv after the image name, so the
    // ENTRYPOINT of either executor image receives exactly these arguments and the platform below
    // the container is the only difference.
    const plan = runnerPlan(config, job, session);
    env.push(...plan.envPairs.map(([name, value]) => ({ name, value })));
    // The agent finds its supervisor through three mailbox paths and nothing else: no control
    // credential rides this container's env (runnerCredentialEnv never reads `supervisorEnv`), and
    // no publish token either — a publication's credential is the supervisor's step env alone.
    env.push(...agentMailboxEnv().map(([name, value]) => ({ name, value })));
    if (docker) env.push(...dockerClientEnv().map(([name, value]) => ({ name, value })));
    return {
        volumes,
        container: {
            // A constant: a container name is a DNS LABEL (63 bytes), which rules out
            // containerName(job) (85) the same way it rules the Job's own name out of the raw form.
            // The verdict and the log are read by this name: the pod holds the supervisor and the
            // exporter beside it.
            name: AGENT_CONTAINER,
            image: executorImage(config, job.executorType),
            // Stated, never defaulted: kubernetes reads a missing or :latest tag as `Always` and
            // would reach for a registry, past the image the node already holds — which is how the
            // docker runner finds it.
            imagePullPolicy: config.imagePullPolicy,
            ...resourcesField(jobClassOf(config, job).runnerResources),
            ...agentLaunchHardeningField(),
            env,
            args: plan.cliArgs,
            // The workspace and the telemetry config, and of the supervisor only the two mailboxes
            // the agent may touch: it reads `in` (a Stop, an answer, its release) and cannot write
            // it, and it writes `out` (a question, its heartbeat). It mounts nothing of the
            // supervisor's own state or the exporter's, and no Secret carries the control
            // credential into it.
            volumeMounts: [
                ...mounts,
                mailboxMount(MAILBOXES.in, 'ro'),
                mailboxMount(MAILBOXES.out, 'rw'),
                // A protected checkout: the agent reads it, the supervisor made it (`hasProtectedCheckout`).
                ...(hasProtectedCheckout(job) ? [mailboxMount(MAILBOXES.checkout, 'ro')] : []),
                ...(docker ? dockerClientMounts() : []),
            ],
        },
    };
}

/**
 * The full Job object. Pure, and exported, because it is the part worth pinning in a test:
 * everything security-relevant about a runner is decided here, exactly as everything about the
 * docker runner is decided in `dockerArgs`.
 *
 * The session id is minted by the caller, not read back out of the pod, and the workspace path is
 * re-asserted here rather than trusted from the board — the same refusals the docker runner makes,
 * because the API server changing the runtime does not change who is trusted with what.
 */
export function runnerJobSpec(config: DriverConfig, job: BoardJob, session: RunSession | null): RunnerJobSpec {
    // The id becomes the Job object's name; assert it before it lands in the spec, the same way
    // the workspace path is asserted before it becomes a working directory.
    if (!JOB_ID.test(job.id)) {
        throw new Error(`refusing to run job ${job.id}: a job id must be a uuid`);
    }
    // WORKDIR is the one literal value: a path, not a credential. Every forwarded credential is a
    // NAME only — the value lives in a Secret the cluster already holds, and `valueFrom` is what
    // keeps it out of the pod spec, which anyone who can `get pods` can read.
    //
    // A repo job starts in its task worktree, the same tree the docker runner's
    // WORKDIR names; a command-only job starts at the member root, where it always did. One
    // expression with docker's (runWorkingDir), because the close-time readout scopes the session
    // scrape by this exact string — a scope key that drifted from the runner's would answer
    // nothing. Asserted from the same line dockerArgs asserts it from.
    assertWorktreeResolvable(job);
    // The claim's class decides where the group lands and what it is sized at; an undeclared one is
    // refused here as it is before the launch (`runnerClassRefusal`), never run in the default.
    const runnerClass = jobClassOf(config, job);
    // A node that launches no agent still gets its group — the sync, the gates' tree
    // probe and the publish are the supervisor's — but no agent container, and so no member env.
    const agentless = job.agent === false;
    const agent = agentless ? null : agentPart(config, job, session);
    const exporting = !agentless && exportsTranscript(job, session);
    // The declared gates and setup run in the group's own gate container, and the declared services
    // beside it on the pod's loopback.
    const gateImage = gateImageOf(job);
    const reviewing = (job.reviewerProfiles?.length ?? 0) > 0;
    const services = groupServices(config, job);
    const servicesFields = servicesPodFields(services);
    // Every init container starts, in order, before the main containers, so no order spares the
    // supervisor a sidecar that never starts: a docker class's daemon leads (the gate after it waits
    // on its startupProbe), then the gate, then the services as declared.
    const docker = runnerClass.docker;
    const sidecars = [
        ...(docker ? [dockerdSidecar(config, runnerClass)] : []),
        ...(gateImage ? [gateSidecar(config, job, gateImage, docker)] : []),
        ...(reviewing ? [taskInitContainer(config, job), reviewerSidecar(config, job)] : []),
        ...services.map((service) => serviceSidecar(config, job, service)),
    ];
    const volumes: RunnerVolume[] = agent?.volumes ?? [taskPodVolume(job)];

    return {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: {
            // runnerJobName, not containerName(job): the Job's name lands on the pod template as
            // the `job-name` label, and a label value tops out at 63 bytes — the raw form is 85.
            // See runnerJobName for the full constraint.
            name: runnerJobName(job),
            // factory.job is shared by every attempt of the job: it is what `kubectl get jobs -l
            // factory.job=<id>` finds a runner that outlived its driver by, and what the re-claim
            // fence sweeps by. factory.lease is this attempt's alone — the label form of the
            // naming contract that scopes every per-attempt operation to its own objects.
            // app.kubernetes.io/instance scopes bulk cleanup to THIS release: `make stop` and a
            // shared-namespace neighbor must not delete each other's runners.
            labels: {
                [JOB_LABEL]: job.id,
                [LEASE_LABEL]: job.leaseToken,
                [THREAD_LABEL]: threadOf(job),
                ...releaseLabel(config),
            },
            // What the claim that supersedes a dead driver adopts this run by.
            annotations: {
                [CLAIM_SEQ_MARK]: String(job.claimSeq),
                ...(session ? { [SESSION_MARK]: session.id } : {}),
                [COMMAND_MARK]: commandMark(job.command),
            },
        },
        spec: {
            // A failed runner pod is never re-run by the cluster — a kubelet retry would re-send
            // the prompt and run the work twice. The board owns retries: the lease expires and the
            // job is offered again, visible in `attempts`.
            backoffLimit: 0,
            completions: 1,
            parallelism: 1,
            // DRIVER_JOB_TIMEOUT_MS maps onto the kubelet-enforced deadline, so a runner that
            // outlives its driver still dies — the k8s form of `docker kill` after the timeout.
            // The supervisor ends the agent at the budget itself; this backstop adds the drain and
            // the report, and only ends a group whose supervisor stopped doing that.
            activeDeadlineSeconds: Math.max(1, Math.round(backstopMs(config, job) / MS_PER_SECOND)),
            ttlSecondsAfterFinished: TTL_SECONDS,
            template: {
                metadata: {
                    labels: {
                        [JOB_LABEL]: job.id,
                        [LEASE_LABEL]: job.leaseToken,
                        [THREAD_LABEL]: threadOf(job),
                        ...releaseLabel(config),
                        [RUNNER_CLASS_LABEL]: runnerClass.name,
                        ...sourceThreadLabel(job),
                    },
                    ...doNotDisruptField(config),
                },
                spec: {
                    restartPolicy: 'Never',
                    // The runner gets no ServiceAccount token: automounting one would hand the
                    // Claude container the driver's own job-creating credentials — the docker
                    // socket riding along with the dashboard, refused here for the same reason.
                    automountServiceAccountToken: false,
                    // The agent's own commands run in this container: the runtime's
                    // seccomp profile over the whole pod, every capability dropped and no
                    // escalation back out of the drop on the container below.
                    securityContext: {
                        ...podHardeningField(),
                        fsGroup: GATE_GID,
                        fsGroupChangePolicy: 'OnRootMismatch',
                    },
                    ...pullSecretsField(config),
                    ...schedulingOf(runnerClass, job),
                    ...(servicesFields.hostAliases ? { hostAliases: servicesFields.hostAliases } : {}),
                    ...(sidecars.length > 0 ? { initContainers: sidecars } : {}),
                    containers: [
                        ...(agent ? [agent.container] : []),
                        supervisorContainer(config, job, {
                            exporting,
                            agentless,
                            gated: gateImage !== null,
                            reviewing,
                            services,
                        }),
                        ...(exporting ? [exporterContainer(config, job)] : []),
                    ],
                    volumes: [
                        ...volumes,
                        ...mailboxVolumes(reviewing, hasProtectedCheckout(job)),
                        bindingVolume(secretName(job)),
                        ...servicesFields.volumes,
                        ...(gateImage ? [{ name: GATE_TMP_VOLUME, emptyDir: { medium: 'Memory' as const } }] : []),
                        ...(docker ? dockerVolumes(runnerClass) : []),
                    ],
                },
            },
        },
    };
}

/**
 * The one-shot reader Job of a close-time readout whose group has ended (`k8s-reader.ts`): the only pod
 * but the task pod that mounts the task volume, and only after the group's pod is terminal. Hardened like
 * every driver-specced pod; the script and its argv are the supervised readout's own, the env its values.
 */
export function readerJobSpec(
    config: DriverConfig,
    job: BoardJob,
    name: string,
    readout: { argv: string[]; env: Record<string, string>; timeoutMs: number }
) {
    const runnerClass = jobClassOf(config, job);
    const labels = {
        [JOB_LABEL]: job.id,
        [LEASE_LABEL]: job.leaseToken,
        [THREAD_LABEL]: threadOf(job),
        ...releaseLabel(config),
    };
    return {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: { name, labels },
        spec: {
            backoffLimit: 0,
            completions: 1,
            parallelism: 1,
            activeDeadlineSeconds: Math.max(1, Math.ceil(readout.timeoutMs / MS_PER_SECOND)),
            ttlSecondsAfterFinished: TTL_SECONDS,
            template: {
                metadata: {
                    labels: { ...labels, [RUNNER_CLASS_LABEL]: runnerClass.name },
                    ...doNotDisruptField(config),
                },
                spec: {
                    restartPolicy: 'Never',
                    automountServiceAccountToken: false,
                    securityContext: {
                        ...podHardeningField(),
                        fsGroup: GATE_GID,
                        fsGroupChangePolicy: 'OnRootMismatch',
                    },
                    ...pullSecretsField(config),
                    ...schedulingField(runnerClass),
                    containers: [
                        {
                            name: 'readout',
                            image: executorImage(config, job.executorType),
                            imagePullPolicy: config.imagePullPolicy,
                            ...containerHardeningField(),
                            command: readout.argv,
                            // The pod log interleaves stderr with stdout, and `node:sqlite` warns on stderr: the
                            // answer's first line must be the readout's own JSON.
                            env: [
                                { name: 'NODE_OPTIONS', value: '--disable-warning=ExperimentalWarning' },
                                ...Object.entries(readout.env).map(([key, value]) => ({ name: key, value })),
                            ],
                            volumeMounts: [taskMount()],
                            ...resourcesField(runnerClass.runnerResources),
                        },
                    ],
                    volumes: [taskPodVolume(job)],
                },
            },
        },
    };
}

/**
 * The one-shot exporter Job of the reaper's export-before-delete: the task volume's newest claim
 * mounted by the transcript exporter alone, after the thread's group has ended. A Job and no bare pod, so the
 * runner network policy and the kubelet's deadline treat it like every other driver-specced pod. It carries
 * `factory.job` (the policy and the driver's admission policy select by it) with a value no attempt's selector
 * equals, and neither the lease nor the holder label a sweep or a fence reads.
 */
export function volumeExportJobSpec(
    config: DriverConfig,
    target: { name: string; root: string; generation: number; run: string },
    env: [string, string][],
    deadlineSeconds: number
) {
    const labels = {
        [JOB_LABEL]: `volume-export-${target.root}`,
        [VOLUME_EXPORT_LABEL]: target.root,
        [VOLUME_EXPORT_RUN_LABEL]: target.run,
        ...releaseLabel(config),
    };
    // No claim names this pod's class: the export runs in the default one, whose node pools must
    // reach the task volume's zone like every class's.
    const runnerClass = defaultClassOf(config);
    return {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: { name: target.name, labels },
        spec: {
            backoffLimit: 0,
            completions: 1,
            parallelism: 1,
            activeDeadlineSeconds: deadlineSeconds,
            ttlSecondsAfterFinished: TTL_SECONDS,
            template: {
                metadata: {
                    labels: { ...labels, [RUNNER_CLASS_LABEL]: runnerClass.name },
                    ...doNotDisruptField(config),
                },
                spec: {
                    restartPolicy: 'Never',
                    automountServiceAccountToken: false,
                    securityContext: {
                        ...podHardeningField(),
                        fsGroup: GATE_GID,
                        fsGroupChangePolicy: 'OnRootMismatch',
                    },
                    ...pullSecretsField(config),
                    ...schedulingField(runnerClass),
                    containers: [
                        {
                            name: 'exporter',
                            image: executorImage(config, CLAUDE_CODE),
                            imagePullPolicy: config.imagePullPolicy,
                            ...containerHardeningField(),
                            command: ['node', '-e', claudeExportScript],
                            // The control token rides the export's own Secret, never the Job object.
                            env: env.map(([name, value]) =>
                                name === EXPORT_SECRET_ENV
                                    ? {
                                          name,
                                          valueFrom: {
                                              secretKeyRef: { name: volumeExportSecretName(target.run), key: name },
                                          },
                                      }
                                    : { name, value }
                            ),
                            volumeMounts: [taskMount()],
                            ...resourcesField(runnerClass.runnerResources),
                        },
                    ],
                    volumes: [
                        taskPodVolume({ id: target.root, rootJobId: target.root, taskGeneration: target.generation }),
                    ],
                },
            },
        },
    };
}

/** The env var of the volume export that is a credential: it rides the export's Secret. */
export const EXPORT_SECRET_ENV = 'BELLOWS_CONTROL_TOKEN';

/** One export's Secret: a name the driver's admission policy allows (`factory-job-…-env`), unique per export run. */
export const volumeExportSecretName = (run: string): string => `factory-job-export-${run}-env`;

/**
 * The Secret carrying the export's control token; labelled `factory.job` as admission requires, with a value no scan reads as a job.
 * Owned by the export Job (created first), so the garbage collector removes it with the Job, TTL included, whatever became of the driver.
 */
export const volumeExportSecretBody = (target: { root: string; run: string }, token: string, owner: JobOwner) => ({
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'Opaque',
    metadata: {
        name: volumeExportSecretName(target.run),
        labels: {
            [JOB_LABEL]: `volume-export-${target.root}`,
            [VOLUME_EXPORT_LABEL]: target.root,
            [VOLUME_EXPORT_RUN_LABEL]: target.run,
        },
        ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: owner.name, uid: owner.uid, controller: false }],
    },
    stringData: { [EXPORT_SECRET_ENV]: token },
});

export const jobsPath = (namespace: string): string => `/apis/batch/v1/namespaces/${namespace}/jobs`;

/**
 * The per-attempt Secret carrying the board's resolved environment. One per ATTEMPT — the lease
 * token is part of the name — created before the Job and reaped with it: the pod spec references
 * it by `secretKeyRef`, so the values are readable only through the API server's RBAC — never off
 * the Job object itself. The token in the name is what keeps a reclaimed job's superseded worker
 * from deleting the replacement attempt's Secret: its `kill()` can only ever address the Secret
 * of the attempt it actually ran.
 *
 * Both halves are asserted before they join an API path, the same way the Job name's is.
 */
export const secretName = (job: BoardJob): string => {
    if (!JOB_ID.test(job.id)) {
        throw new Error(`refusing to address a job id that is not a uuid: ${job.id}`);
    }
    if (!JOB_ID.test(job.leaseToken)) {
        throw new Error(`refusing to address a lease token that is not a uuid: ${job.leaseToken}`);
    }
    return `factory-job-${job.id}-${job.leaseToken}-env`;
};

/**
 * The Secret object an attempt-scoped env becomes — the ONE shape for every Secret this driver
 * creates: the attempt group's claim env and control pair. Values ride in stringData, nowhere
 * else. The name is the caller's (secretName); everything else — the labels above all — is the
 * same for every group. `factory.job` is what the re-claim fence sweeps by; `factory.lease` is what scopes a
 * reap to the attempt that created it.
 */
export const secretBody = (job: BoardJob, name: string, env: Record<string, string>, owner?: JobOwner) => ({
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'Opaque',
    metadata: {
        name,
        labels: { [JOB_LABEL]: job.id, [LEASE_LABEL]: job.leaseToken },
        // The Job the Secret was created after: the API server's garbage collector
        // deletes the Secret once that Job is gone, whatever became of the driver. No
        // `blockOwnerDeletion`, so no extra permission on the owner is needed.
        ...(owner
            ? { ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: owner.name, uid: owner.uid }] }
            : {}),
    },
    stringData: env,
});

/** A created Job, as a Secret's owner: its name and the uid its create answered. */
export interface JobOwner {
    name: string;
    uid: string;
}

/** A listed runner Job, as much of it as tells a finished agent run apart. */
export interface ListedRunnerJob {
    metadata?: { name?: string };
    spec?: { suspend?: boolean; template?: { spec?: { containers?: { name?: string }[] } } };
    status?: { succeeded?: number; failed?: number };
}

/**
 * A runner Job of `pair` that runs an agent. A supervisor-only group (an agentless node, the group
 * made after an adoption) ran no agent and is no run; a Job its driver suspended is none.
 */
export const agentRunJob = (item: ListedRunnerJob, pair: BoardJob): boolean =>
    item.metadata?.name === runnerJobName(pair) &&
    item.spec?.suspend !== true &&
    (item.spec?.template?.spec?.containers ?? []).some((container) => container.name === AGENT_CONTAINER);

/**
 * A runner Job of `pair` that ran an agent and finished — the one shape of Job a later claim adopts
 * as it is listed; one whose supervisor is still finalizing is waited out first.
 */
export const finishedAgentRun = (item: ListedRunnerJob, pair: BoardJob): boolean =>
    agentRunJob(item, pair) && ((item.status?.succeeded ?? 0) >= 1 || (item.status?.failed ?? 0) >= 1);

/**
 * `app.kubernetes.io/instance: <K8S_RELEASE>` on every object and pod template the driver specs.
 * On the Job it scopes bulk cleanup to THIS release (`make stop`, a shared-namespace neighbor); on
 * the pod it is what the chart's runner NetworkPolicy selects by, so one release's policy never
 * confines another release's runners. Absent when no release is configured.
 */
export function releaseLabel(config: DriverConfig): Record<string, string> {
    return config.k8sRelease ? { 'app.kubernetes.io/instance': config.k8sRelease } : {};
}

/**
 * RUNNER_IMAGE_PULL_SECRETS on a pod spec. Absent when none are configured, so the spec a
 * registry-less cluster sees is unchanged.
 */
export function pullSecretsField(config: DriverConfig): { imagePullSecrets?: { name: string }[] } {
    return config.imagePullSecrets.length > 0
        ? { imagePullSecrets: config.imagePullSecrets.map((name) => ({ name })) }
        : {};
}

/**
 * The task volume's volumeMount, read-write unless the caller marks it read-only; a
 * `subPath` narrows it to one directory of the volume (the reviewer's home).
 */
export function taskMount(options: { readOnly?: boolean; subPath?: string; mountPath?: string } = {}): RunnerMount {
    return {
        name: TASK_VOLUME,
        mountPath: options.mountPath ?? TASK_MOUNT,
        ...(options.subPath ? { subPath: options.subPath } : {}),
        ...(options.readOnly ? { readOnly: true } : {}),
    };
}

/** Sixteen hex characters naming one attempt-scoped run: readable in `kubectl get jobs`, and — at 64 bits — collision-proof at any real concurrency. Eight characters (32 bits) let two simultaneous attempts collide on one Job name, and the apiserver rejects the loser with AlreadyExists. */
const HASH_HEX_LENGTH = 16;
export const hash16 = (input: string): string =>
    createHash('sha256').update(input).digest('hex').slice(0, HASH_HEX_LENGTH);

/**
 * The runner Job's name, hashed rather than `containerName(job)`'s raw
 * `<id>-<lease token>`: the apiserver carries the Job's name onto the pod template as the
 * `job-name` label, and a LABEL VALUE is capped at 63 bytes — the raw form is 85, and the
 * create answers 422. A DNS subdomain would take it; the label does not, and the label wins.
 * The hash keys on the same pair the raw form spelled out — job id and lease token — so the
 * name stays attempt-scoped: a reclaimed job's replacement attempt gets a different name, and
 * nothing a superseded attempt deletes by name can reach the winner's Job. Addressing is by label
 * everywhere it can be (the fence's sweep, the pod log); the name is only ever spoken by this
 * process, which minted it.
 */
export const runnerJobName = (job: BoardJob): string => `factory-runner-${hash16(`${job.id}|${job.leaseToken}`)}`;

/**
 * The runner's own Job name, re-asserting `job.id` is a uuid before it lands in an API path — the
 * board is not something this process trusts with a fragment of a path, copied from docker.ts,
 * which asserts the same thing before a `docker run`.
 */
export const runnerName = (job: BoardJob): string => {
    if (!JOB_ID.test(job.id)) {
        throw new Error(`refusing to address a job id that is not a uuid: ${job.id}`);
    }
    return runnerJobName(job);
};

/**
 * The close-time readouts of a live group (`runReadoutStep`) run as supervised steps of the task pod (the supervisor
 * mounts the task volume), never as Jobs of their own (an adopted ended group has no supervisor: `readerJobSpec`): a second pod mounting a ReadWriteOncePod
 * volume the task pod holds would sit Pending. The scripts are the ones docker runs in a throwaway
 * container (opencode-readout.cjs, claude-turns.cjs), passed by content; everything board-derived
 * travels as an env VALUE. The step runs read-write over the volume on purpose: opening a sqlite
 * database whose WAL needs recovery has to write the recovery, and the run that died mid-checkpoint
 * is exactly the readout this exists for.
 */
export interface ReadoutStep {
    argv: string[];
    env: Record<string, string>;
}

export function opencodeReadoutStep(job: BoardJob, startedAt: string): ReadoutStep {
    if (!workspacePathOf(job)) {
        throw new Error(
            `refusing to read the opencode session database for job ${job.id}: ` +
                `the board reported no usable workspace path (${job.workspacePath ?? 'null'})`
        );
    }
    return {
        argv: ['node', '-e', opencodeReadoutScript],
        env: {
            OPENCODE_DB: opencodeDbPath(job),
            OPENCODE_DIR: runWorkingDir(job),
            // The per-run delta bound: a follow-up resumes the root conversation, and only the
            // cycles this run wrote may count as its turns.
            RUN_STARTED_MS: String(Date.parse(startedAt)),
            // The per-stream cap of the session export the readout prints ahead of its answer.
            EXPORT_LIMIT_BYTES: String(OPENCODE_EXPORT_LIMIT),
        },
    };
}

export function claudeTurnsStep(job: BoardJob, sessionId: string, startedAt: string): ReadoutStep {
    if (!JOB_ID.test(sessionId)) {
        throw new Error(`refusing to count turns for job ${job.id}: not a session id: ${sessionId}`);
    }
    return {
        argv: ['node', '-e', claudeTurnsScript],
        env: { CLAUDE_TRANSCRIPT_DIR: transcriptDir(job), CLAUDE_SESSION_ID: sessionId, RUN_STARTED_AT: startedAt },
    };
}
