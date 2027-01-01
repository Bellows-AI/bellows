import { AGENT_LAUNCH_CAPS } from '../claim.js';
import type { DriverConfig } from '../config.js';
import { cpuQuantityToCores, memoryQuantityToBytes } from '../quantities.js';
import type { RunnerClass, RunnerResources } from '../runner-classes.js';
import type { BoardJob } from '../board/board.js';
import { type Mailbox, mailboxesOf, SUPERVISOR_BINDING } from '../supervisor-contract.js';
import { SOURCE_THREAD_LABEL, THREAD_LABEL } from '../labels.js';
import {
    SOURCE_MOUNT,
    SOURCE_VOLUME,
    TASK_MOUNT,
    TASK_VOLUME,
    sourceVolumeNameOf,
    taskPodVolume,
} from '../task-volume.js';
import { telemetryConfig, telemetryConfigK8s, type TelemetryConfigVolume } from '../telemetry-config.js';

/**
 * The pod-spec field builders the driver renders from its own configuration — the resource
 * requests/limits, the runner group's scheduling knobs and the
 * voluntary-disruption opt-out. One file because each is "config in, one optional
 * pod-spec field out", every one absent when unconfigured so an untouched cluster sees the spec
 * it always saw, and both spec files (`k8s-podspec.ts`, `k8s-auxspec.ts`) spread them. See
 * docs/kubernetes.md for the module map.
 */

/** One side of the `resources` block: cpu and/or memory, kubernetes quantity strings verbatim. */
export interface ResourceList {
    cpu?: string;
    memory?: string;
}

/** The `resources` block itself: requests and/or limits, each side present only when configured. */
export interface PodResources {
    requests?: ResourceList;
    limits?: ResourceList;
}

/**
 * A runner class's resource requests and limits on a pod spec. Absent entirely when none are
 * configured, so the BestEffort pod a cluster saw before this existed is unchanged. Requests and
 * limits are independent slots: requests make the pod Burstable and are what Karpenter and the
 * Cluster Autoscaler size for; limits render only when set, because a memory limit on an agent
 * run turns a big build into an OOM kill mid-work — the requests-only posture the dashboard pod
 * keeps deliberately. The values travel verbatim; the config validated their shape at boot.
 * The block is the class's runner block everywhere but the gate, which passes its `gateResources`.
 */
export function resourcesField(block: RunnerResources): { resources?: PodResources } {
    const { cpuRequest, cpuLimit, memoryRequest, memoryLimit } = block;
    const requests: ResourceList = {
        ...(cpuRequest ? { cpu: cpuRequest } : {}),
        ...(memoryRequest ? { memory: memoryRequest } : {}),
    };
    const limits: ResourceList = {
        ...(cpuLimit ? { cpu: cpuLimit } : {}),
        ...(memoryLimit ? { memory: memoryLimit } : {}),
    };
    const resources: PodResources = {
        ...(Object.keys(requests).length > 0 ? { requests } : {}),
        ...(Object.keys(limits).length > 0 ? { limits } : {}),
    };
    return Object.keys(resources).length > 0 ? { resources } : {};
}

/**
 * The runner pod's two small helpers, `task-init` (one `mkdir`/`chgrp`/`chmod`) and the transcript
 * `exporter` (node reading 4 MiB windows, a record held whole up to its 64 MiB cut), on every class:
 * a microVM RuntimeClass sizes the VM by the SUM of its containers' limits, and an unsized container
 * takes the namespace LimitRange's. The requests are the idle figures; the limits leave the exporter
 * room for a cut record and node's own heap.
 */
export const HELPER_RESOURCES = {
    requests: { cpu: '50m', memory: '64Mi' },
    limits: { cpu: '250m', memory: '512Mi' },
} as const;

/**
 * The runner pod's supervisor on every class: node running the supervisor script plus the git of its
 * steps (the sync's fetch and checkout, the publish's push, the reclaim). A microVM RuntimeClass sizes
 * the VM by the SUM of its containers' limits, so the supervisor never repeats the runner's: a fixed
 * pair, idle requests and a limit that holds node's heap beside one `git index-pack` of a large fetch
 * (git's own pack windows are bounded well under it). A repository whose fetch needs more is a stated
 * sizing limit, not the runner's memory counted twice.
 */
export const SUPERVISOR_RESOURCES = {
    requests: { cpu: '50m', memory: '64Mi' },
    limits: { cpu: '500m', memory: '1Gi' },
} as const;

/** Every service sidecar's cpu limit, whatever its class sets: the pod's cpu goes to the gate. */
export const SERVICE_CPU_LIMIT = '1';

/**
 * A service sidecar's resources: the class's runner block with the service's tmpfs total added to
 * each memory slot the class sets, as a plain byte count. A memory emptyDir's pages are charged to
 * the writer's memory cgroup, and a microVM guest ignores `sizeLimit`, so the limit is the only bound
 * and must hold the data on top of the process. An unset memory slot stays unset. Cpu is capped at
 * `SERVICE_CPU_LIMIT`, the request clamped under it so the API server never refuses the pod.
 */
export function serviceResourcesField(
    block: RunnerResources,
    tmpfs: readonly { size: string }[] | undefined
): { resources?: PodResources } {
    const total = (tmpfs ?? []).reduce((sum, { size }) => sum + BigInt(memoryQuantityToBytes(size)), 0n);
    const plus = (quantity: string | null) =>
        quantity && total > 0n ? (BigInt(memoryQuantityToBytes(quantity)) + total).toString() : quantity;
    return resourcesField({
        cpuRequest: block.cpuRequest ? smaller(block.cpuRequest, SERVICE_CPU_LIMIT, cpuQuantityToCores) : null,
        cpuLimit: SERVICE_CPU_LIMIT,
        memoryRequest: plus(block.memoryRequest),
        memoryLimit: plus(block.memoryLimit),
    });
}

/** What the gate container asks for while the agent runs: the measured idle loop, no more. */
const GATE_IDLE_REQUESTS = { cpu: '100m', memory: '128Mi' } as const;

/** The smaller of two quantities, by the parser `toNumber`; the first when the second is absent. */
const smaller = (a: string, b: string | null, toNumber: (q: string) => string): string =>
    b !== null && Number(toNumber(b)) < Number(toNumber(a)) ? b : a;

/**
 * The gate container's requests at one phase: `idle` while the agent runs — the idle
 * loop's figures, never above what the gate is configured to request or limited to — and `verify`,
 * the class's gate requests (its `gateResources`, over its runner block) for the setup and the gates. A
 * slot with no configured request keeps its idle figure at verify: a resize cannot take a request away.
 */
export function gateRequests(runnerClass: RunnerClass, phase: 'idle' | 'verify'): { cpu: string; memory: string } {
    const { cpuRequest, cpuLimit, memoryRequest, memoryLimit } = runnerClass.gateResources;
    const idle = {
        cpu: smaller(GATE_IDLE_REQUESTS.cpu, cpuRequest ?? cpuLimit, cpuQuantityToCores),
        memory: smaller(GATE_IDLE_REQUESTS.memory, memoryRequest ?? memoryLimit, memoryQuantityToBytes),
    };
    if (phase === 'idle') return idle;
    return { cpu: cpuRequest ?? idle.cpu, memory: memoryRequest ?? idle.memory };
}

/**
 * The gate container's resources at its creation: the idle requests, and the gate limits from the
 * start — only requests are ever resized, so no memory limit is ever lowered under a running suite.
 */
export function gateResourcesField(runnerClass: RunnerClass): { resources: PodResources } {
    const limits = resourcesField(runnerClass.gateResources).resources?.limits;
    return { resources: { requests: gateRequests(runnerClass, 'idle'), ...(limits ? { limits } : {}) } };
}

/** What the reviewer container asks for while no review runs: a sleeping loop, no more. */
const REVIEWER_IDLE_REQUESTS = { cpu: '50m', memory: '64Mi' } as const;

/**
 * The reviewer container's requests at one phase: `idle` while no review runs, `run`
 * the class's runner requests for the review — a reviewer is an agent. A slot with no
 * configured request keeps its idle figure at run: a resize cannot take a request away.
 */
export function reviewerRequests(runnerClass: RunnerClass, phase: 'idle' | 'run'): { cpu: string; memory: string } {
    const { cpuRequest, cpuLimit, memoryRequest, memoryLimit } = runnerClass.runnerResources;
    const idle = {
        cpu: smaller(REVIEWER_IDLE_REQUESTS.cpu, cpuRequest ?? cpuLimit, cpuQuantityToCores),
        memory: smaller(REVIEWER_IDLE_REQUESTS.memory, memoryRequest ?? memoryLimit, memoryQuantityToBytes),
    };
    if (phase === 'idle') return idle;
    return { cpu: cpuRequest ?? idle.cpu, memory: memoryRequest ?? idle.memory };
}

/** The reviewer container's resources at its creation: the idle requests, the runner's limits from the start. */
export function reviewerResourcesField(runnerClass: RunnerClass): { resources: PodResources } {
    const limits = resourcesField(runnerClass.runnerResources).resources?.limits;
    return { resources: { requests: reviewerRequests(runnerClass, 'idle'), ...(limits ? { limits } : {}) } };
}

/**
 * A runner class's scheduling knobs (nodeSelector / tolerations / affinity, issue #361) and its
 * RuntimeClass on a pod spec: the tainted node group agent-written code lands on and nothing else
 * schedules onto. Absent field by field when unset, so the spec an untainted cluster sees is
 * unchanged. Docker has no twin — the daemon decides placement, there is nothing to forward.
 */
export interface SchedulingField {
    nodeSelector?: Record<string, string>;
    tolerations?: Record<string, unknown>[];
    affinity?: Record<string, unknown>;
    runtimeClassName?: string;
}

export function schedulingField(runnerClass: RunnerClass): SchedulingField {
    const field: SchedulingField = {};
    if (runnerClass.nodeSelector) field.nodeSelector = runnerClass.nodeSelector;
    if (runnerClass.tolerations) field.tolerations = runnerClass.tolerations;
    if (runnerClass.affinity) field.affinity = runnerClass.affinity;
    if (runnerClass.runtimeClassName) field.runtimeClassName = runnerClass.runtimeClassName;
    return field;
}

/** The pod template label a subtask carries: its source thread, which admission keys the second claim on. */
export const sourceThreadLabel = (job: Pick<BoardJob, 'sourceVolume'>): Record<string, string> =>
    job.sourceVolume ? { [SOURCE_THREAD_LABEL]: job.sourceVolume.rootJobId } : {};

/** `schedulingField` of a runner pod: the class's knobs, and a subtask's required placement beside its source. */
export function schedulingOf(runnerClass: RunnerClass, job: Pick<BoardJob, 'sourceVolume'>): SchedulingField {
    const field = schedulingField(runnerClass);
    const affinity = withSourceAffinity(field.affinity, job.sourceVolume);
    return affinity ? { ...field, affinity } : field;
}

/**
 * The voluntary-disruption opt-out, as pod metadata: both keys, because Karpenter
 * consolidation reads `karpenter.sh/do-not-disrupt` while the cluster-autoscaler's scale-down
 * reads `cluster-autoscaler.kubernetes.io/safe-to-evict`, and to an operator they are one switch,
 * not a vendor choice. Neither survives an explicit `kubectl drain` — a drain evicts through the
 * disruption API, which consults only PodDisruptionBudgets — and this annotation is not offered
 * for the chart's own pods, whose answer is pdb.yaml. Absent entirely when RUNNER_DO_NOT_DISRUPT
 * is off, so the spec an operator who has not opted in sees is unchanged — an undisruptable pod
 * pins its node for as long as the run lasts, which is the operator's decision to make, not the
 * driver's.
 */
export const DO_NOT_DISRUPT_ANNOTATIONS: Record<string, string> = {
    'karpenter.sh/do-not-disrupt': 'true',
    'cluster-autoscaler.kubernetes.io/safe-to-evict': 'false',
};

export function doNotDisruptField(config: DriverConfig): { annotations?: Record<string, string> } {
    return config.runnerDoNotDisrupt ? { annotations: { ...DO_NOT_DISRUPT_ANNOTATIONS } } : {};
}

/**
 * The pod-level half of the executor hardening: the runtime's own seccomp profile.
 * Pod level and not container level on purpose — seccomp applies to every container the pod ever
 * grows, so naming it once is what keeps a future sidecar from being born unfiltered.
 * `RuntimeDefault` is the container runtime's profile, which blocks the syscalls a container has
 * no business making (keyctl, the kernel module calls, the older namespace escapes) without the
 * per-image tuning a `Localhost` profile would need from every executor image.
 *
 * Unlike every other builder in this file this one takes no config and is never absent. The pods
 * it lands on run code the driver did not write — the agent's commands, the repository's scripts,
 * a gate, a declared service's image — and a hardening an operator can switch off is a hardening
 * that is off when it matters. Callers SPREAD it into `securityContext`, never assign over one:
 * the gate's `runAsUser`/`runAsGroup` lives in the same field, and an assignment drops whichever
 * of the two was written first.
 */
export interface PodSecurityContext {
    runAsUser?: number;
    runAsGroup?: number;
    /** The group a fresh task volume's root is made writable for. */
    fsGroup?: number;
    fsGroupChangePolicy?: 'OnRootMismatch';
    seccompProfile?: { type: 'RuntimeDefault' };
}

export function podHardeningField(): { seccompProfile: { type: 'RuntimeDefault' } } {
    return { seccompProfile: { type: 'RuntimeDefault' } };
}

/**
 * The container-level half, and the half with teeth:
 *
 *   - `capabilities.drop: [ALL]` — a capability is a slice of root the kernel hands a process
 *     without asking anyone, and an agent run needs none of them: it reads, writes and compiles
 *     inside its own worktree. Dropping them all is what makes `CAP_NET_RAW` (ARP-spoofing a
 *     neighbour pod, which no NetworkPolicy sees) and `CAP_DAC_OVERRIDE` (reading past the file
 *     modes on the task volume) unavailable rather than merely unused.
 *   - `allowPrivilegeEscalation: false` — without it a setuid binary inside the image re-acquires
 *     what the drop removed, and the drop is decoration. The two are one control.
 *
 * `readOnlyRootFilesystem` is deliberately NOT here. An agent run writes its caches, its HOME and
 * its git worktree; a read-only root fails it on the first `npm install`. The workspace is the
 * writable surface by design — docs/security.md states it as a limit rather than leaving it to be
 * discovered.
 *
 * `drop` is rebuilt per call rather than shared: a single frozen array would be reachable from
 * every spec this process ever builds, and one caller mutating it would disarm all of them.
 */
export interface ContainerSecurityContext {
    allowPrivilegeEscalation: false;
    /** `drop: ALL` on every container; a docker class's `dockerd` carries none of this, privileged instead (`k8s-dockerd.ts`). */
    capabilities: { drop?: string[]; add?: string[] };
    runAsNonRoot?: true;
    runAsUser?: number;
    runAsGroup?: number;
}

/** A docker class's `dockerd` alone: privileged, so neither escalation nor a capability field (`k8s-dockerd.ts`). */
export interface PrivilegedSecurityContext {
    privileged: true;
    allowPrivilegeEscalation?: never;
    capabilities?: never;
}

export function containerHardeningField(): { securityContext: ContainerSecurityContext } {
    return { securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } } };
}

/**
 * The agent container's hardening: `containerHardeningField`, started as root with the
 * two capabilities its tool broker keeps to start each command as the tool uid. factory-launch
 * drops both, and root, before the CLI starts; the admission policy allows them on `agent` alone.
 */
export function agentLaunchHardeningField(): { securityContext: ContainerSecurityContext } {
    const { securityContext } = containerHardeningField();
    return {
        securityContext: {
            ...securityContext,
            capabilities: { ...securityContext.capabilities, add: [...AGENT_LAUNCH_CAPS] },
            runAsUser: 0,
            runAsGroup: 0,
        },
    };
}

/** A runner container's volume mount. */
export interface RunnerMount {
    name: string;
    mountPath: string;
    subPath?: string;
    readOnly?: boolean;
}

/**
 * A runner pod's volume: the task volume claim, the attempt Secret its telemetry config rides, or
 * one of the supervisor's mailboxes (an emptyDir — transient control, never finished work).
 */
export type RunnerVolume =
    | { name: string; persistentVolumeClaim: { claimName: string; readOnly?: true } }
    | { name: string; emptyDir: Record<string, never> | { medium: 'Memory'; sizeLimit?: string } }
    | TelemetryConfigVolume
    | BindingVolume;

/** The supervisor's holder binding: one optional item of the attempt Secret, absent until a rebind. */
export interface BindingVolume {
    name: string;
    secret: { secretName: string; items: { key: string; path: string }[]; defaultMode: number; optional: true };
}

const BINDING_MODE = 0o444;

export const bindingVolume = (secretName: string): BindingVolume => ({
    name: SUPERVISOR_BINDING.volume,
    secret: {
        secretName,
        items: [{ key: SUPERVISOR_BINDING.file, path: SUPERVISOR_BINDING.file }],
        defaultMode: BINDING_MODE,
        optional: true,
    },
});

/** The supervisor's read-only mount of it: the directory itself, no subPath, so the kubelet's updates reach it. */
export const bindingMount: RunnerMount = {
    name: SUPERVISOR_BINDING.volume,
    mountPath: SUPERVISOR_BINDING.dir,
    readOnly: true,
};

/**
 * The supervisor's four mailboxes as pod volumes, one emptyDir each (`supervisor-contract.ts`). One
 * volume per mailbox rather than subPaths of one: what a container mounts is then exactly the
 * mailboxes it names, and kubelet-created subPath directories (root-owned) cannot lock a non-root
 * container out of its own.
 */
export const mailboxVolumes = (reviewing: boolean, protectedCheckout: boolean): RunnerVolume[] =>
    mailboxesOf(reviewing, protectedCheckout).map((box) => ({ name: box.name, emptyDir: {} }));

/** One mailbox as a container mount — read-only where the contract says the container may only read it. */
export const mailboxMount = (box: Mailbox, access: 'ro' | 'rw'): RunnerMount => ({
    name: box.name,
    mountPath: box.path,
    ...(access === 'ro' ? { readOnly: true } : {}),
});

/**
 * The runner's volumes: the thread's task volume at its fixed mount, and its telemetry
 * config read-only from the attempt Secret `secretName`.
 */
export function runnerVolumesField(
    config: DriverConfig,
    job: BoardJob,
    secretName: string
): { mounts: RunnerMount[]; volumes: RunnerVolume[] } {
    const telemetry = telemetryConfigK8s(telemetryConfig(job.executorType, config.otelEndpoint), secretName);
    // A subtask's source: another thread's claim, read-only as a claim and as a mount, in the agent alone.
    const source = sourceVolumeNameOf(job);
    return {
        mounts: [
            { name: TASK_VOLUME, mountPath: TASK_MOUNT },
            ...(source ? [{ name: SOURCE_VOLUME, mountPath: SOURCE_MOUNT, readOnly: true as const }] : []),
            telemetry.mount,
        ],
        volumes: [
            taskPodVolume(job),
            ...(source
                ? [{ name: SOURCE_VOLUME, persistentVolumeClaim: { claimName: source, readOnly: true as const } }]
                : []),
            telemetry.volume,
        ],
    };
}

/**
 * The pod's affinity with a subtask's placement added: it must run on the node of a pod of its source's thread, the
 * only node the volume can be attached to for a second pod. Required, so a pod no node can take stays Pending where
 * the driver's deadline ends it (`no_room`); the class's own affinity terms are kept beside it.
 */
export function withSourceAffinity(
    affinity: Record<string, unknown> | undefined,
    source: { rootJobId: string; beside?: boolean } | undefined
): Record<string, unknown> | undefined {
    // Required only beside a pod a confirmed list showed: with none (a person following up a subtask whose parent ended)
    // there is nothing to stand beside, and the requirement would leave the pod Pending for ever.
    if (source?.beside !== true) return affinity;
    const podAffinity = (affinity?.podAffinity ?? {}) as Record<string, unknown>;
    const kept = podAffinity.requiredDuringSchedulingIgnoredDuringExecution;
    const term = {
        labelSelector: { matchLabels: { [THREAD_LABEL]: source.rootJobId } },
        topologyKey: 'kubernetes.io/hostname',
    };
    return {
        ...affinity,
        podAffinity: {
            ...podAffinity,
            requiredDuringSchedulingIgnoredDuringExecution: [...(Array.isArray(kept) ? kept : []), term],
        },
    };
}
