import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { BoardJob } from '../src/board/board.js';
import { AGENT_LAUNCH_CAPS, GATE_UID, REVIEWER_UID, TOOL_UID } from '../src/claim.js';
import { loadDriverConfig } from '../src/config.js';
import { DOCKER_SOCK_VOLUME, DOCKERD_CONTAINER } from '../src/k8s/k8s-dockerd.js';
import { readerJobSpec, runnerJobSpec, secretBody, secretName, volumeExportJobSpec } from '../src/k8s/k8s-podspec.js';
import { RUNNER_CLASS_LABEL } from '../src/labels.js';
import { SERVICE_ADDRESS } from '../src/services/services.js';
import {
    AGENT_CONTAINER,
    GATE_CONTAINER,
    MAILBOXES,
    REVIEWER_CONTAINER,
    serviceContainerOf,
    SUPERVISOR_BINDING,
} from '../src/supervisor-contract.js';
import {
    TASK_ADOPTED_BY_ANNOTATION,
    TASK_BOARD_LABEL,
    TASK_UNSCHEDULABLE_LABEL,
    taskVolumeName,
    taskVolumeSpec,
} from '../src/task-volume.js';
import { type CelPolicy, refusals } from './fixtures/cel-subset.js';
import { SUPERVISED } from './fixtures/k8s-suite.js';
import { DOCKER_CLASS_SIZING } from './fixtures/runner-classes.js';
import { REPO_ROOT as ROOT } from './fixtures/repo-files.js';

const SESSION = '33333333-3333-4333-8333-333333333333';

/*
 * The chart's admission policy (charts/factory/templates/driver-admission.yaml) admits a pod spec
 * only when every Secret it references matches one pattern, and admits a Secret create/delete only
 * under it. A new per-attempt Secret builder whose names miss the pattern would pass every offline
 * suite and then have every pod that references it refused by a real apiserver — so each builder is
 * pinned against the pattern read from the template itself, never a copy of it.
 */
const template = readFileSync(join(ROOT, 'charts/factory/templates/driver-admission.yaml'), 'utf8');
const pattern = new RegExp(/\$secretName := "([^"]+)"/.exec(template)![1]!);
/** One of the template's policies, by its name suffix: the document between two `---`. */
const policy = (suffix: string): string =>
    template
        .split('\n---\n')
        .find((doc) => doc.includes(`kind: ValidatingAdmissionPolicy\n`) && doc.includes(`-${suffix}\n`)) ?? '';

/** The runner credentials Secret the rendered pod policy admits. */
const RENDERED_CREDENTIALS = 'factory-runner-credentials';

/**
 * The pod policy as helm renders it for these runner classes (name → RuntimeClass, '' for none)
 * and these docker classes: every template expression replaced by its value, ready for the
 * evaluated CEL subset.
 */
const renderedPods = (
    runtimeClasses: Record<string, string>,
    dockerClasses: string[],
    pullSecrets: string[] = []
): CelPolicy => renderedPolicy('pods', runtimeClasses, dockerClasses, pullSecrets);

/** One policy as helm renders it on the cluster's default storage class: `renderedPods` for any suffix. */
function renderedPolicy(
    suffix: string,
    runtimeClasses: Record<string, string> = {},
    dockerClasses: string[] = [],
    pullSecrets: string[] = []
): CelPolicy {
    const value = (variable: string) => new RegExp(`\\$${variable} := "([^"]+)"`).exec(template)![1]!;
    const rendered = policy(suffix)
        .replace(/\{\{ with \.Values\.taskVolume\.storageClass \}\}[\s\S]*?\{\{ end \}\}/, '')
        .replace(/[ \t]*\{\{\/\*[\s\S]*?\*\/\}\}\n?/g, '')
        .replace(/[ \t]*\{\{- with \.Values\.runner\.runtimeClassName \}\}[\s\S]*?\{\{- end \}\}\n?/, '')
        .replace(/\{\{ squote \$(\w+) \}\}/g, (_, variable: string) => `'${value(variable)}'`)
        .replace('{{ toJson $allowed | quote }}', JSON.stringify(JSON.stringify([RENDERED_CREDENTIALS])))
        .replace('{{ toJson .Values.imagePullSecrets | quote }}', JSON.stringify(JSON.stringify(pullSecrets)))
        .replace(
            '{{ include "factory.runnerRuntimeClasses" . | quote }}',
            JSON.stringify(JSON.stringify(runtimeClasses))
        )
        .replace('{{ include "factory.runnerDockerClasses" . | quote }}', JSON.stringify(JSON.stringify(dockerClasses)))
        .replace(/^[ \t]*\{\{[^\n]*\}\}[ \t]*\n/gm, '')
        .replace(/\{\{[^\n]*?\}\}/g, 'x');
    return (parseYaml(rendered) as { spec: CelPolicy }).spec;
}

const job: BoardJob = {
    id: '11111111-1111-4111-8111-111111111111',
    command: 'fix the failing build',
    attempts: 1,
    claimSeq: 1,
    leaseToken: '22222222-2222-4222-8222-222222222222',
    leaseExpiresAt: '2026-08-29T12:05:00.000Z',
    executorType: 'claude-code',
    masterPrompt: null,
    resumeSessionId: null,
    followUp: false,
    userId: '44444444-4444-4444-8444-444444444444',
    workspacePath: 'bellows/44444444-4444-4444-8444-444444444444',
} as BoardJob;

describe('the admission policy Secret pattern', () => {
    it('admits the runner claim env Secret name', () => {
        expect(secretName(job)).toMatch(pattern);
    });

    // Issue #771: the sync, the publish steps and the helpers run in the task supervisor and hold
    // no Secret of their own, and neither do the gates: their env rides each request.
    // A Secret by one of these names is a driver doing something the design forbids, and admission
    // refuses it.
    it.each(['sync', 'publish', 'helper', 'gate'])('refuses a retired %s env Secret name', (kind) => {
        expect(`factory-${kind}-0123456789abcdef-env`).not.toMatch(pattern);
    });

    it('refuses the chart-created Secrets the driver must never reach', () => {
        expect('dev-factory-dashboard').not.toMatch(pattern);
        expect('factory-dashboard').not.toMatch(pattern);
        expect('dev-factory-runner-credentials').not.toMatch(pattern);
    });
});

/*
 * Every task volume claim a pod mounts must carry the name taskVolumeName gives a thread's volume,
 * and a mount of it only whole or at the reviewer home, so a pod the driver's identity submits
 * cannot mount a subtree of another thread's work or a claim that is not a task volume. The
 * template's claim pattern is held to the driver's own name.
 */
const claimPattern = new RegExp(/\$taskClaim := "([^"]+)"/.exec(template)?.[1] ?? '(?!)');

describe('the admission policy task volume claim pattern', () => {
    it('admits the claim name every driver task volume uses', () => {
        expect(taskVolumeName(job)).toMatch(claimPattern);
        expect(taskVolumeName(job, 12)).toMatch(claimPattern);
    });

    it.each([
        'factory-dashboard',
        'factory-workspaces',
        'factory-task-',
        'factory-task-not-a-uuid-1',
        'factory-task-44444444-4444-4444-8444-444444444444',
        'factory-task-44444444-4444-4444-8444-444444444444-x',
        'x-factory-task-44444444-4444-4444-8444-444444444444-1',
        'factory-task-44444444-4444-4444-8444-444444444444-1/extra',
    ])('refuses %j', (candidate) => {
        expect(candidate).not.toMatch(claimPattern);
    });

    it('mounts a task volume only whole or at the reviewer home', () => {
        expect(policy('pods')).toContain("m.subPath in ['', '.factory/reviewer']");
        expect(policy('pods')).toContain('!has(m.subPathExpr)');
    });
});

/*
 * Issue #361: the scheduling knobs the driver forwards onto every pod it specs (each runner class's
 * nodeSelector / tolerations / affinity, RUNNER_CLASSES) must be ADMISSION-NEUTRAL — the
 * policy pins placement to the scheduler by refusing `nodeName` and stays silent about everything
 * else scheduling-shaped, which is what makes a tainted runner node group addable in values alone.
 * A future policy edit that reaches for these fields would silently break that, so the absence is
 * pinned against the template itself, never a copy of it.
 */
describe('the admission policy stays silent on forwarded scheduling fields', () => {
    it('still pins placement to the scheduler by refusing nodeName', () => {
        expect(template).toContain('variables.spec.nodeName');
    });

    it.each(['nodeSelector', 'tolerations', 'affinity'])('never constrains %s', (field) => {
        expect(template).not.toContain(`variables.spec.${field}`);
    });
});

/*
 * Issue #382. The policy already FORBIDS the dangerous shapes — `privileged`, added capabilities —
 * which is a different thing from REQUIRING the safe ones: a driver that silently stopped setting
 * `capabilities.drop` would be admitted by every expression above it. These three validations close
 * that, and they are the half that can fail closed: `failurePolicy: Fail` means a CEL expression
 * that does not compile refuses every pod this driver creates, so the assertions below come in
 * pairs — the expression is in the template, AND the driver's own output satisfies the field it
 * names. The second half is what turns "the policy is stricter than the driver" into an offline
 * failure instead of a cluster-wide outage.
 */
describe('the admission policy requires the pod hardening (#382)', () => {
    it.each([
        ['the seccomp profile', 'seccompProfile'],
        // The full expression fragment, never the bare field name: that also appears in the
        // template's own header comment, so a bare needle passes with the validation deleted.
        ['the escalation bit', 'c.securityContext.allowPrivilegeEscalation == false'],
        ['the capability drop', "'ALL' in c.securityContext.capabilities.drop"],
        // A CONTAINER-level seccomp profile overrides the pod-level one, so pinning only the pod
        // leaves `Unconfined` on a container admitted — the policy would require the invariant and
        // permit its exact negation one field deeper. The needle names `variables.containers`
        // explicitly: `c.securityContext.seccompProfile` alone is a SUBSTRING of the pod-level
        // expression's `variables.spec.securityContext.seccompProfile`, so it passes against a
        // template that never looks at a container at all.
        ['the container-level seccomp override', 'has(c.securityContext.seccompProfile)'],
    ])('names %s', (_label, needle) => {
        expect(template).toContain(needle);
    });

    // Issue #773: a service is a sidecar of the task pod, beside the agent, so no container has a
    // way out of the capability drop — the policy reads no label that could exempt a pod.
    it('requires the capability drop of every container, with no exemption', () => {
        expect(template).not.toContain('factory.unhardened');
        expect(template).not.toContain('podLabels');
    });

    // The honest half. Every spec the driver builds must satisfy the fields the expressions name;
    // a template tightened past the driver fails here rather than at a real apiserver.
    it('is satisfied by every pod spec the driver builds', () => {
        const config = loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: 'factory' });
        // The file's shared fixture carries no master prompt, which `runnerJobSpec` refuses; only
        // the pod's security fields matter here, so the cheapest legal one is enough.
        const promptedJob: BoardJob = { ...job, masterPrompt: 'Factory execution contract' };
        const pods = [
            runnerJobSpec(config, promptedJob, { id: SESSION, resume: false }).spec.template.spec,
            // The supervisor-only group of an agentless attempt: no agent container.
            runnerJobSpec(config, { ...promptedJob, agent: false }, null).spec.template.spec,
            // A run with a gate and a declared service: their sidecars are init containers.
            runnerJobSpec(
                config,
                {
                    ...promptedJob,
                    repo: 'Bellows-AI/bellows',
                    gates: { image: 'node:24', gates: [{ name: 'test', command: 'npm test' }] },
                    services: [{ name: 'cache', image: 'redis', environment: [], user: { uid: 999, gid: 999 } }],
                },
                { id: SESSION, resume: false }
            ).spec.template.spec,
            // The reader Job of an adopted ended group's close-time readouts.
            readerJobSpec(config, promptedJob, 'factory-read-0', { argv: ['node'], env: {}, timeoutMs: 1_000 }).spec
                .template.spec,
        ];
        for (const pod of pods) {
            expect(pod.securityContext?.seccompProfile?.type).toBe('RuntimeDefault');
            const containers = [...pod.containers, ...(('initContainers' in pod && pod.initContainers) || [])];
            for (const container of containers) {
                const context = container.securityContext;
                expect(context?.allowPrivilegeEscalation, container.name).toBe(false);
                expect(context?.capabilities?.drop, container.name).toContain('ALL');
                const added = (context?.capabilities as { add?: string[] } | undefined)?.add ?? [];
                if (container.name !== AGENT_CONTAINER) expect(added, container.name).toEqual([]);
                expect(added.every((cap) => (AGENT_LAUNCH_CAPS as readonly string[]).includes(cap))).toBe(true);
            }
        }
    });

    // Issue #814: the agent's launch pair is the one capability add the policy admits, named in it as
    // the driver states it, on the two containers that start through factory-launch.
    it('admits the agent launch pair on the agent and the reviewer containers alone', () => {
        expect(template).toContain(
            `request.kind.kind == 'Job' && (c.name == '${AGENT_CONTAINER}' || c.name == '${REVIEWER_CONTAINER}') &&`
        );
        expect(template).toContain(`a in [${AGENT_LAUNCH_CAPS.map((cap) => `'${cap}'`).join(', ')}]`);
    });
});

/*
 * Issue #773. The driver creates no bare pod and no Service: services and the gate are sidecars of
 * the runner Job's pod, reached on its loopback through `hostAliases`. The policy fences that shape
 * — template pins paired with the driver's own output, as above.
 */
/*
 * Runner classes: each class (runner.classes) carries its own RuntimeClass, so admission pins the
 * RuntimeClass per class. A pod template must carry the class label naming a declared class, and
 * its runtimeClassName must equal that class's — absent iff the class names none. The CEL map of
 * class → RuntimeClass is rendered from the chart values by one helper. The real apiserver's
 * refusals (a mismatch, an unknown class, a missing label) are the --cluster admission phase
 * (scripts/lanes/k8s/admission.sh); here the rule is pinned against the template, and every Job
 * the driver specs is shown to satisfy it.
 */
describe('the admission policy pins each pod to its runner class RuntimeClass', () => {
    const pods = policy('pods');
    const helpers = readFileSync(join(ROOT, 'charts/factory/templates/_helpers.tpl'), 'utf8');
    const sandbox = {
        ...DOCKER_CLASS_SIZING,
        runtimeClassName: 'kata',
        nodeSelector: { pool: 'sandbox' },
        docker: true,
    };
    const config = loadDriverConfig({
        EXECUTOR: 'kubernetes',
        K8S_NAMESPACE: 'factory',
        RUNNER_CLASSES: JSON.stringify({ standard: {}, sandbox }),
        RUNNER_DEFAULT_CLASS: 'standard',
        RUNNER_DOCKER_IMAGE: `docker:27-dind@sha256:${'0'.repeat(64)}`,
    });
    /** The class → RuntimeClass map the chart renders for these classes ('' for none). */
    const runtimeClasses: Record<string, string> = { standard: '', sandbox: 'kata' };
    const promptedJob: BoardJob = { ...job, masterPrompt: 'Factory execution contract' };

    it('admits a pod whose runtimeClassName matches its class label; refuses a mismatch, an unknown class label and a missing label', () => {
        expect(pods).toContain('include "factory.runnerRuntimeClasses"');
        expect(helpers).toContain('define "factory.runnerRuntimeClasses"');
        // The label, read whole: a pod template without it reads as no class, which no map holds.
        expect(pods).toContain(`'${RUNNER_CLASS_LABEL}' in object.spec.template.metadata.labels`);
        expect(pods).toContain('expression: "variables.runnerClass in variables.runnerClasses"');
        expect(pods).toContain(
            "(has(variables.spec.runtimeClassName) ? variables.spec.runtimeClassName : '') == variables.runnerClasses[variables.runnerClass]"
        );
        // The driver-wide value is gone with its variable.
        expect(template).not.toContain('.Values.runner.runtimeClassName');
    });

    it('is satisfied by every Job the driver specs, in each class', () => {
        const templates = [
            runnerJobSpec(config, { ...promptedJob, runnerClass: 'sandbox' }, { id: SESSION, resume: false }).spec
                .template,
            runnerJobSpec(config, { ...promptedJob, runnerClass: null }, { id: SESSION, resume: false }).spec.template,
            readerJobSpec(config, { ...promptedJob, runnerClass: 'sandbox' }, 'factory-read-0', {
                argv: ['node'],
                env: {},
                timeoutMs: 1_000,
            }).spec.template,
            volumeExportJobSpec(config, { name: 'factory-export-0', root: SESSION, generation: 1, run: 'r' }, [], 60)
                .spec.template,
        ];
        expect(templates.map((pod) => pod.metadata.labels[RUNNER_CLASS_LABEL])).toEqual([
            'sandbox',
            'standard',
            'sandbox',
            'standard',
        ]);
        for (const pod of templates) {
            const name = pod.metadata.labels[RUNNER_CLASS_LABEL] ?? '';
            expect(Object.hasOwn(runtimeClasses, name), name).toBe(true);
            expect(('runtimeClassName' in pod.spec && pod.spec.runtimeClassName) || '', name).toBe(
                runtimeClasses[name]
            );
        }
    });
});

/*
 * A docker class's task pod runs a `dockerd` native sidecar, privileged inside the class's microVM
 * (the VM is the boundary): no added capability, no `allowPrivilegeEscalation` (the apiserver
 * refuses `false` beside privileged). Admission allows exactly that container that shape, and only
 * in a pod whose class label names a docker class and whose RuntimeClass is that class's own,
 * non-empty one; every other rule (pod RuntimeDefault, no escalation, nothing privileged) still
 * holds for every other container. The socket volume is mounted by the agent, the gate and `dockerd`
 * alone. The policy is evaluated here over a render with a docker class (`fixtures/cel-subset.ts`);
 * the real apiserver's verdicts are the --cluster admission phase (scripts/lanes/k8s/admission.sh).
 */
describe('the admission policy admits the privileged dockerd sidecar of a docker class', () => {
    const pods = policy('pods');
    const helpers = readFileSync(join(ROOT, 'charts/factory/templates/_helpers.tpl'), 'utf8');
    const policyOf = renderedPods({ standard: '', sandbox: 'kata' }, ['sandbox']);
    const config = loadDriverConfig({
        EXECUTOR: 'kubernetes',
        K8S_NAMESPACE: 'factory',
        RUNNER_CREDENTIALS_SECRET: RENDERED_CREDENTIALS,
        RUNNER_CLASSES: JSON.stringify({
            standard: {},
            sandbox: { ...DOCKER_CLASS_SIZING, runtimeClassName: 'kata', docker: true },
        }),
        RUNNER_DEFAULT_CLASS: 'standard',
        RUNNER_DOCKER_IMAGE: `docker:27-dind@sha256:${'0'.repeat(64)}`,
    });
    const build = () =>
        runnerJobSpec(
            config,
            {
                ...job,
                masterPrompt: 'Factory execution contract',
                runnerClass: 'sandbox',
                repo: 'Bellows-AI/bellows',
                gates: { image: 'node:24', gates: [{ name: 'test', command: 'npm test' }] },
                services: [{ name: 'db', image: 'postgres:17', environment: [], user: { uid: 999, gid: 999 } }],
            },
            { id: SESSION, resume: false }
        );
    type Container = {
        name: string;
        restartPolicy?: string;
        securityContext?: Record<string, unknown>;
        volumeMounts?: unknown[];
    };
    type Sent = {
        spec: {
            template: {
                metadata: { labels: Record<string, string> };
                spec: { runtimeClassName?: string; containers: Container[]; initContainers: Container[] };
            };
        };
    };
    /** The Job as the apiserver receives it, changed by `edit`. */
    const sent = (edit: (pod: Sent['spec']['template']) => void = () => {}): Sent => {
        const spec = JSON.parse(JSON.stringify(build())) as Sent;
        edit(spec.spec.template);
        return spec;
    };
    const refusedOf = (spec: Sent) => refusals(policyOf, spec, { kind: { kind: 'Job' } });
    const daemonOf = (pod: Sent['spec']['template']) =>
        pod.spec.initContainers.find((c) => c.name === DOCKERD_CONTAINER)!;
    const PRIVILEGED =
        "a driver-specced container may not be privileged or add capabilities, but for the launch pair and a docker class's dockerd";
    const ESCALATION = 'a driver-specced container must set allowPrivilegeEscalation: false';
    const DROP_ALL = 'a driver-specced container must drop ALL capabilities';
    const SECCOMP = 'a driver-specced pod must run under the RuntimeDefault seccomp profile';
    const RESTARTABLE =
        'a driver-specced pod runs its gate, reviewer, svc- services and dockerd only as restartable init containers';
    const pod = build().spec.template.spec;
    const containers = [...pod.containers, ...(pod.initContainers ?? [])];

    it('reads the docker classes from the chart values, by one helper', () => {
        expect(helpers).toContain('define "factory.runnerDockerClasses"');
        expect(pods).toContain('include "factory.runnerDockerClasses"');
    });

    it('admits the driver docker-class pod: dockerd privileged, under the class RuntimeClass', () => {
        expect(refusedOf(sent())).toEqual([]);
    });

    it('refuses privileged on any other container, on a non-docker class, under a mismatched RuntimeClass, and as a main container', () => {
        const gatePrivileged = sent((t) => {
            t.spec.initContainers.find((c) => c.name === GATE_CONTAINER)!.securityContext = { privileged: true };
        });
        expect(refusedOf(gatePrivileged)).toContain(PRIVILEGED);
        const standard = sent((t) => {
            t.metadata.labels[RUNNER_CLASS_LABEL] = 'standard';
            delete t.spec.runtimeClassName;
        });
        expect(refusedOf(standard)).toEqual([PRIVILEGED, ESCALATION, DROP_ALL]);
        const mismatched = sent((t) => {
            t.spec.runtimeClassName = 'other-sandbox';
        });
        expect(refusedOf(mismatched)).toContain(PRIVILEGED);
        expect(refusedOf(mismatched)).toContain(
            'a driver-specced pod must run under its runner class RuntimeClass, and under none when the class names none'
        );
        const main = sent((t) => {
            const daemon = daemonOf(t);
            t.spec.initContainers = t.spec.initContainers.filter((c) => c !== daemon);
            delete daemon.restartPolicy;
            t.spec.containers.push(daemon);
        });
        expect(refusedOf(main)).toContain(PRIVILEGED);
    });

    it('refuses the privileged dockerd of a class with a RuntimeClass but no daemon, or with a daemon but no RuntimeClass', () => {
        const refusedUnder = (runtimeClasses: Record<string, string>, dockerClasses: string[], spec: Sent) =>
            refusals(renderedPods(runtimeClasses, dockerClasses), spec, { kind: { kind: 'Job' } });
        const plain = sent((t) => {
            t.metadata.labels[RUNNER_CLASS_LABEL] = 'plain';
        });
        expect(refusedUnder({ plain: 'kata', sandbox: 'kata' }, ['sandbox'], plain)).toEqual([
            PRIVILEGED,
            ESCALATION,
            DROP_ALL,
        ]);
        const unboxed = sent((t) => {
            t.spec.runtimeClassName = '';
        });
        expect(refusedUnder({ sandbox: '' }, ['sandbox'], unboxed)).toEqual([PRIVILEGED, ESCALATION, DROP_ALL]);
    });

    it('refuses a dockerd that is no restartable init container, and any other restartable one', () => {
        const once = sent((t) => {
            delete daemonOf(t).restartPolicy;
        });
        expect(refusedOf(once)).toEqual([PRIVILEGED, ESCALATION, DROP_ALL, RESTARTABLE]);
        const other = sent((t) => {
            t.spec.initContainers.push({
                ...t.spec.initContainers.find((c) => c.name === GATE_CONTAINER)!,
                name: 'setup',
                volumeMounts: [],
            });
        });
        expect(refusedOf(other)).toEqual([RESTARTABLE]);
    });

    it.each(containers.map((c) => c.name).filter((name) => name !== DOCKERD_CONTAINER))(
        'refuses %s when it keeps its capabilities',
        (name) => {
            const kept = sent((t) => {
                const container = [...t.spec.containers, ...t.spec.initContainers].find((c) => c.name === name)!;
                (container.securityContext!.capabilities as { drop?: string[] }).drop = [];
            });
            expect(refusedOf(kept)).toEqual([DROP_ALL]);
        }
    );

    it('refuses a container that overrides the pod seccomp profile, and admits one that repeats it', () => {
        const overriding = (type: string) =>
            refusedOf(
                sent((t) => {
                    agentOf(t).securityContext!.seccompProfile = { type };
                })
            );
        expect(overriding('Unconfined')).toEqual([
            'a driver-specced container may not override the pod seccomp profile',
        ]);
        expect(overriding('RuntimeDefault')).toEqual([]);
    });

    it('refuses a pod seccomp profile other than RuntimeDefault', () => {
        const unconfined = sent((t) => {
            podContext(t).seccompProfile = { type: 'Unconfined' };
        });
        expect(refusedOf(unconfined)).toEqual([SECCOMP]);
    });

    it('refuses a capability added to the privileged dockerd', () => {
        const capped = sent((t) => {
            daemonOf(t).securityContext = { privileged: true, capabilities: { add: ['NET_ADMIN'] } };
        });
        expect(refusedOf(capped)).toEqual([PRIVILEGED]);
    });

    /*
     * A docker class's namespace enforces Pod Security `privileged`, which checks nothing, so this
     * policy holds every other Pod Security Standards baseline control for each runner pod and
     * container — the privileged dockerd included: its waiver is privileged and capabilities alone.
     * (Privileged, capabilities and seccomp are pinned above.)
     */
    type Edit = (pod: Sent['spec']['template']) => void;
    const podOf = (t: Sent['spec']['template']) => t.spec as unknown as Record<string, unknown>;
    // The driver's pod always carries its securityContext (the RuntimeDefault profile).
    const podContext = (t: Sent['spec']['template']) => podOf(t).securityContext as Record<string, unknown>;
    const agentOf = (t: Sent['spec']['template']) => t.spec.containers.find((c) => c.name === AGENT_CONTAINER)!;
    const APPARMOR = 'a driver-specced pod runs no container AppArmor unconfined';
    const SYSCTLS = 'a driver-specced pod sets no sysctls';
    const SELINUX =
        'a driver-specced pod and its containers set no SELinux user or role, and an SELinux type only of a container';
    const PROC_MOUNT = 'a driver-specced container keeps the default /proc mount';
    const HOST_PROCESS = 'a driver-specced pod runs no Windows HostProcess container';
    const HOST_NAMESPACES = 'a driver-specced pod may not share host namespaces';
    const HOST_PORT = 'a driver-specced container may not bind a host port';
    const VOLUMES =
        'a driver-specced pod may mount only a task volume claim, emptyDir, and its own per-attempt Secrets';
    it.each<[string, Edit, string]>([
        [
            'AppArmor unconfined on the pod',
            (t) => {
                podContext(t).appArmorProfile = { type: 'Unconfined' };
            },
            APPARMOR,
        ],
        [
            'AppArmor unconfined on the privileged dockerd',
            (t) => {
                daemonOf(t).securityContext!.appArmorProfile = { type: 'Unconfined' };
            },
            APPARMOR,
        ],
        [
            'AppArmor unconfined by the legacy annotation',
            (t) => {
                (t.metadata as { annotations?: Record<string, string> }).annotations = {
                    [`container.apparmor.security.beta.kubernetes.io/${AGENT_CONTAINER}`]: 'unconfined',
                };
            },
            APPARMOR,
        ],
        [
            'a safe sysctl',
            (t) => {
                podContext(t).sysctls = [{ name: 'net.ipv4.ip_unprivileged_port_start', value: '0' }];
            },
            SYSCTLS,
        ],
        [
            'an SELinux type outside the container ones, on the privileged dockerd',
            (t) => {
                daemonOf(t).securityContext!.seLinuxOptions = { type: 'spc_t' };
            },
            SELINUX,
        ],
        [
            'an SELinux user on the pod',
            (t) => {
                podContext(t).seLinuxOptions = { user: 'system_u' };
            },
            SELINUX,
        ],
        [
            'an SELinux role on a container',
            (t) => {
                agentOf(t).securityContext!.seLinuxOptions = { role: 'system_r' };
            },
            SELINUX,
        ],
        [
            'an unmasked /proc on the privileged dockerd',
            (t) => {
                daemonOf(t).securityContext!.procMount = 'Unmasked';
            },
            PROC_MOUNT,
        ],
        [
            'a Windows HostProcess pod',
            (t) => {
                podContext(t).windowsOptions = { hostProcess: true };
            },
            HOST_PROCESS,
        ],
        [
            'a Windows HostProcess container',
            (t) => {
                agentOf(t).securityContext!.windowsOptions = { hostProcess: true };
            },
            HOST_PROCESS,
        ],
        ...(['hostNetwork', 'hostPID', 'hostIPC'] as const).map((field): [string, Edit, string] => [
            `the ${field} host namespace`,
            (t) => {
                podOf(t)[field] = true;
            },
            HOST_NAMESPACES,
        ]),
        [
            'a host port on the privileged dockerd',
            (t) => {
                (daemonOf(t) as Record<string, unknown>).ports = [{ containerPort: 2375, hostPort: 2375 }];
            },
            HOST_PORT,
        ],
        [
            'a hostPath volume',
            (t) => {
                (podOf(t).volumes as unknown[]).push({ name: 'host', hostPath: { path: '/' } });
            },
            VOLUMES,
        ],
    ])('refuses what Pod Security baseline refuses: %s', (_, edit, refusal) => {
        expect(refusedOf(sent(edit))).toEqual([refusal]);
    });

    it('admits what Pod Security baseline admits of those: RuntimeDefault AppArmor, a container SELinux type, the default /proc', () => {
        const baseline = sent((t) => {
            podContext(t).appArmorProfile = { type: 'RuntimeDefault' };
            podContext(t).seLinuxOptions = { type: 'container_t', level: 's0:c1,c2' };
            daemonOf(t).securityContext!.appArmorProfile = { type: 'Localhost', localhostProfile: 'dockerd' };
            daemonOf(t).securityContext!.procMount = 'Default';
            (t.metadata as { annotations?: Record<string, string> }).annotations = {
                [`container.apparmor.security.beta.kubernetes.io/${AGENT_CONTAINER}`]: 'runtime/default',
                [`container.apparmor.security.beta.kubernetes.io/${GATE_CONTAINER}`]: 'localhost/gate',
                'example.com/other': 'unconfined',
            };
        });
        expect(refusedOf(baseline)).toEqual([]);
    });

    it('still requires no escalation, drop ALL and RuntimeDefault everywhere else', () => {
        const escalating = sent((t) => {
            delete t.spec.initContainers.find((c) => c.name === GATE_CONTAINER)!.securityContext!
                .allowPrivilegeEscalation;
        });
        expect(refusedOf(escalating)).toEqual(['a driver-specced container must set allowPrivilegeEscalation: false']);
        const seccomp = sent((t) => {
            delete (t.spec as { securityContext?: unknown }).securityContext;
        });
        expect(refusedOf(seccomp)).toEqual(['a driver-specced pod must run under the RuntimeDefault seccomp profile']);
        expect(pods).toContain("'ALL' in c.securityContext.capabilities.drop");
        // The driver's own docker-class pod: dockerd privileged and nothing else; every other
        // container drops ALL, never escalates and adds nothing past the agent's launch pair.
        expect(pod.securityContext?.seccompProfile?.type).toBe('RuntimeDefault');
        expect(pod.runtimeClassName).toBe('kata');
        expect(pod.containers.some((c) => c.name === DOCKERD_CONTAINER)).toBe(false);
        expect(pod.initContainers?.find((c) => c.name === DOCKERD_CONTAINER)?.restartPolicy).toBe('Always');
        for (const container of containers) {
            const context = container.securityContext;
            if (container.name === DOCKERD_CONTAINER) {
                expect(context).toEqual({ privileged: true });
                continue;
            }
            expect(context.allowPrivilegeEscalation, container.name).toBe(false);
            expect('privileged' in context, container.name).toBe(false);
            expect(context.capabilities?.drop, container.name).toContain('ALL');
            const added = context.capabilities?.add ?? [];
            if (container.name !== AGENT_CONTAINER) expect(added, container.name).toEqual([]);
        }
    });

    it('refuses a pod where a container other than agent, gate or dockerd mounts the socket volume', () => {
        expect(pods).toContain(
            `c.name in ['${AGENT_CONTAINER}', '${GATE_CONTAINER}', '${DOCKERD_CONTAINER}'] || !has(c.volumeMounts) ||\n                c.volumeMounts.all(m, m.name != '${DOCKER_SOCK_VOLUME}')`
        );
        expect(pods).toContain(
            'a driver-specced pod mounts the docker socket volume in the agent, the gate and dockerd alone'
        );
        const mounting = containers
            .filter((c) => (c.volumeMounts ?? []).some((m) => m.name === DOCKER_SOCK_VOLUME))
            .map((c) => c.name)
            .sort();
        expect(mounting).toEqual([AGENT_CONTAINER, DOCKERD_CONTAINER, GATE_CONTAINER].sort());
    });
});

describe('the admission policy fences the task pod shape (#773)', () => {
    const config = loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: 'factory' });
    const pod = runnerJobSpec(
        config,
        {
            ...job,
            masterPrompt: 'Factory execution contract',
            repo: 'Bellows-AI/bellows',
            gates: { image: 'node:24', gates: [{ name: 'test', command: 'npm test' }] },
            services: [
                { name: 'cache', image: 'redis', environment: [], user: { uid: 999, gid: 999 } },
                { name: 'db', image: 'postgres:17', environment: [], user: { uid: 999, gid: 999 } },
            ],
        },
        { id: SESSION, resume: false }
    ).spec.template.spec;

    it('matches runner Jobs only: no bare pod create, no pod-only spec branch', () => {
        const pods = policy('pods');
        expect(pods).toContain("resources: ['jobs']");
        expect(pods).not.toContain("resources: ['pods']");
        expect(pods).toContain('expression: "object.spec.template.spec"');
    });

    it('creates no Service and no pod, and deletes pods only for the fence sweep', () => {
        const objects = policy('objects');
        expect(objects).not.toContain('services');
        expect(objects).not.toContain("'Service'");
        expect(objects).toContain("resources: ['secrets', 'configmaps']");
        expect(objects).toMatch(/operations: \['DELETE'\]\n\s+resources: \['pods'\]/);
    });

    // Issue #775: the Role's `patch` on claims labels one unschedulable; admission lets that label change and
    // nothing else, and the create-time shape check no longer reads a bound claim's volumeName.
    it('lets a task volume claim change its unschedulable label alone', () => {
        const objects = policy('objects');
        expect(objects).toMatch(
            /operations: \['CREATE', 'UPDATE', 'DELETE'\]\n\s+resources: \['persistentvolumeclaims'\]/
        );
        expect(objects).toContain(`k == '${TASK_UNSCHEDULABLE_LABEL}'`);
        expect(objects).toContain('object.spec == oldObject.spec');
        // An update carrying the label could still strip the pvc-protection finalizer, add an ownerReference the
        // garbage collector then deletes the claim for, or rewrite the scheduler's selected-node annotation.
        expect(objects).toContain(`k == '${TASK_ADOPTED_BY_ANNOTATION}'`);
        for (const field of ['finalizers', 'ownerReferences']) {
            expect(objects).toContain(`has(object.metadata.${field}) == has(oldObject.metadata.${field})`);
            expect(objects).toContain(
                `(!has(object.metadata.${field}) || object.metadata.${field} == oldObject.metadata.${field})`
            );
        }
        expect(objects).toContain("request.kind.kind != 'PersistentVolumeClaim' || request.operation != 'CREATE'");
    });

    it(`maps hostAliases only to ${SERVICE_ADDRESS}, which is all the driver writes there`, () => {
        expect(policy('pods')).toContain(`variables.spec.hostAliases.all(h, h.ip == '${SERVICE_ADDRESS}')`);
        expect(pod.hostAliases?.length).toBeGreaterThan(0);
        expect(pod.hostAliases?.every((alias) => alias.ip === SERVICE_ADDRESS)).toBe(true);
    });

    it(`admits a ${serviceContainerOf('')} container only as a restartable init container, beside the ${GATE_CONTAINER}`, () => {
        const pods = policy('pods');
        expect(pods).toContain(`variables.spec.containers.all(c, !c.name.startsWith('${serviceContainerOf('')}'))`);
        expect(pods).toContain(
            `c.name == '${GATE_CONTAINER}' || c.name == '${REVIEWER_CONTAINER}' || c.name.startsWith('${serviceContainerOf('')}')`
        );
        const restartable = (pod.initContainers ?? []).filter((c) => c.restartPolicy === 'Always').map((c) => c.name);
        expect(restartable).toEqual([GATE_CONTAINER, serviceContainerOf('cache'), serviceContainerOf('db')]);
        expect(pod.containers.some((c) => c.name.startsWith(serviceContainerOf('')))).toBe(false);
    });

    // Issue #774: the reviewer is the one other restartable init container name, and the resize may
    // name it, or the gate, alone.
    it(`admits the ${REVIEWER_CONTAINER} as the one other restartable init container name`, () => {
        const pods = policy('pods');
        expect(pods).toContain(
            `c.name == '${GATE_CONTAINER}' || c.name == '${REVIEWER_CONTAINER}' || c.name.startsWith('${serviceContainerOf('')}')`
        );
        const reviewing = runnerJobSpec(
            config,
            {
                ...job,
                masterPrompt: 'Factory execution contract',
                repo: 'Bellows-AI/bellows',
                reviewerProfiles: ['security'],
            },
            { id: SESSION, resume: false }
        ).spec.template.spec;
        const restartable = (reviewing.initContainers ?? []).filter((c) => c.restartPolicy === 'Always');
        expect(restartable.map((c) => c.name)).toEqual([REVIEWER_CONTAINER]);
    });

    it('lets a resize patch name the gate or the reviewer alone', () => {
        const resize = policy('resize');
        expect(resize).toContain(`size(variables.changed) <= 1`);
        expect(resize).toContain(`c.name == '${GATE_CONTAINER}' || c.name == '${REVIEWER_CONTAINER}'`);
        expect(resize).toContain('a driver resize changes the gate or the reviewer container alone');
    });

    it('refuses a reviewer that does not launch through factory-launch --reviewer, or mounts anything but its own', () => {
        const pods = policy('pods');
        expect(pods).toContain(`c.name != '${REVIEWER_CONTAINER}'`);
        // Root, so the launcher starts the tool broker and drops to REVIEWER_UID itself.
        expect(pods).toContain('c.securityContext.runAsUser == 0');
        expect(pods).toContain("c.command[0] == '/usr/local/bin/factory-launch' && c.command[1] == '--reviewer'");
        expect(pods).toContain('a driver-specced reviewer launches through factory-launch --reviewer');
        expect(pods).toContain(
            'a driver-specced reviewer mounts the task volume read-only but for its home, its review mailbox and its telemetry config'
        );
        expect(pods).toContain(
            'a driver-specced reviewer references the credentials Secret alone: no envFrom, never the attempt Secret'
        );
        expect(pods).toContain(MAILBOXES.review.name);
        expect(pods).toContain('.factory/reviewer');
        expect(REVIEWER_UID).not.toBe(TOOL_UID);
        expect(REVIEWER_UID).not.toBe(GATE_UID);
    });
});

describe('the admission policy admits the holder binding (#829)', () => {
    const config = loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: 'factory' });
    const pod = runnerJobSpec(
        config,
        { ...job, masterPrompt: 'Factory execution contract' },
        { id: SESSION, resume: false }
    ).spec.template.spec;
    const objects = policy('objects');

    it('names the binding volume by the per-attempt Secret, which the pod policy admits', () => {
        const volume = pod.volumes.find((candidate) => candidate.name === SUPERVISOR_BINDING.volume);
        expect(volume).toBeDefined();
        expect('secret' in volume! && volume.secret.secretName).toMatch(pattern);
    });

    it('matches Secret updates in the objects policy, beside the claim revoke', () => {
        expect(objects).toMatch(/operations: \['UPDATE'\]\n\s+resources: \['secrets'\]/);
        expect(objects).not.toMatch(/operations: \['UPDATE'\]\n\s+resources: \['configmaps'\]/);
    });

    it('lets a Secret update change only its binding key, keeping labels, type and owner', () => {
        expect(objects).toContain("k == '" + SUPERVISOR_BINDING.file + "'");
        expect(objects).toContain('an attempt Secret update changes only its binding');
        expect(objects).toContain('object.metadata.labels == oldObject.metadata.labels');
        expect(objects).toContain('variables.newOwners == variables.oldOwners');
    });

    it('also pins immutable, finalizers and annotations on a Secret update', () => {
        expect(objects).toContain('(!has(object.immutable) || !object.immutable)');
        expect(objects).toContain('variables.newFinalizers == variables.oldFinalizers');
        expect(objects).toContain('variables.newAnnotations == variables.oldAnnotations');
    });
});

/*
 * The pod policy's CEL, evaluated against the Jobs the driver actually builds: the template is
 * rendered here the way helm renders a default install (its template actions replaced by the values
 * they stand for, every other one by a placeholder outside the expressions), so a new mount, volume
 * or env reference the policy refuses fails offline instead of as a 422 on a real apiserver.
 */
describe('the pod policy admits every runner Job the driver builds', () => {
    const CREDENTIALS = RENDERED_CREDENTIALS;
    // The default install's one runner class: `standard`, under no RuntimeClass, with no Docker daemon.
    const pods = renderedPods({ standard: '' }, []);
    const config = loadDriverConfig({
        EXECUTOR: 'kubernetes',
        K8S_NAMESPACE: 'factory',
        RUNNER_CREDENTIALS_SECRET: CREDENTIALS,
        RUNNER_CLASSES: JSON.stringify({ standard: {} }),
        RUNNER_DEFAULT_CLASS: 'standard',
    });
    const prompted: BoardJob = { ...job, masterPrompt: 'Factory execution contract' };
    const gated: BoardJob = {
        ...prompted,
        repo: 'example/project',
        gates: { image: 'node:24', gates: [{ name: 'test', command: 'npm test' }] },
        services: [{ name: 'cache', image: 'redis', environment: [], user: { uid: 999, gid: 999 } }],
    };
    const session = { id: SESSION, resume: false };
    /** The Job as the apiserver receives it: JSON, so an unset optional field is absent. */
    const asSent = (spec: unknown) => JSON.parse(JSON.stringify(spec)) as { spec: { template: { spec: Pod } } };
    type Pod = {
        volumes: { name: string; secret?: { items?: { key: string; path: string }[] } }[];
        initContainers?: { name: string; volumeMounts?: { name: string; subPath?: string }[] }[];
    };
    const refusedOf = (spec: unknown) => refusals(pods, asSent(spec), { kind: { kind: 'Job' } });
    const reviewing = (executorType: BoardJob['executorType']): BoardJob => ({
        ...gated,
        ...SUPERVISED,
        executorType,
        reviewerProfiles: ['security'],
    });

    it('renders every expression of the pod policy into the evaluated subset', () => {
        expect(pods.validations.length).toBeGreaterThan(15);
        for (const { expression } of [...pods.variables, ...pods.validations]) expect(expression).not.toContain('{{');
    });

    it.each([
        ['an agent attempt', () => runnerJobSpec(config, prompted, session)],
        ['an agentless supervisor group', () => runnerJobSpec(config, { ...prompted, agent: false }, null)],
        ['a gated attempt with a declared service', () => runnerJobSpec(config, gated, session)],
        [
            'a supervised claude-code attempt with a reviewer',
            () => runnerJobSpec(config, reviewing('claude-code'), session),
        ],
        // opencode adopts no minted session: its attempt resumes one.
        [
            'a supervised opencode attempt with a reviewer',
            () => runnerJobSpec(config, reviewing('opencode'), { ...session, resume: true }),
        ],
        [
            'the reader Job of an adopted ended group',
            () => readerJobSpec(config, prompted, 'factory-read-0', { argv: ['node'], env: {}, timeoutMs: 1_000 }),
        ],
    ])('admits %s', (_, build) => {
        expect(refusedOf(build())).toEqual([]);
    });

    it('still refuses a reviewer that mounts anything beyond its own', () => {
        const spec = asSent(runnerJobSpec(config, reviewing('claude-code'), session));
        const reviewer = spec.spec.template.spec.initContainers!.find((c) => c.name === REVIEWER_CONTAINER)!;
        reviewer.volumeMounts!.push({ name: SUPERVISOR_BINDING.volume });
        expect(refusedOf(spec)).toEqual([
            'a driver-specced reviewer mounts the task volume read-only but for its home, its review mailbox and its telemetry config',
        ]);
    });

    it('refuses a reviewer that mounts the whole task volume read-write', () => {
        const spec = asSent(runnerJobSpec(config, reviewing('claude-code'), session));
        const reviewer = spec.spec.template.spec.initContainers!.find((c) => c.name === REVIEWER_CONTAINER)!;
        reviewer.volumeMounts!.push({ name: 'task' });
        expect(refusedOf(spec)).toEqual([
            'a driver-specced reviewer mounts the task volume read-only but for its home, its review mailbox and its telemetry config',
        ]);
    });

    type Launched = {
        name: string;
        command?: string[];
        securityContext?: { runAsUser?: number; capabilities?: { add?: string[] } };
    };
    const reviewerSpec = () => {
        const spec = asSent(runnerJobSpec(config, reviewing('claude-code'), session));
        const init = spec.spec.template.spec.initContainers as Launched[];
        return { spec, init, reviewer: init.find((c) => c.name === REVIEWER_CONTAINER)! };
    };
    const LAUNCH = 'a driver-specced reviewer launches through factory-launch --reviewer';
    const CAPS =
        "a driver-specced container may not be privileged or add capabilities, but for the launch pair and a docker class's dockerd";

    it('refuses a reviewer that adds the launch pair without factory-launch --reviewer', () => {
        const { spec, reviewer } = reviewerSpec();
        reviewer.command = reviewer.command!.filter((word) => word !== '--reviewer');
        expect(refusedOf(spec)).toEqual([LAUNCH]);
    });

    it('refuses a reviewer that skips the launcher’s drop by starting as another uid', () => {
        const { spec, reviewer } = reviewerSpec();
        reviewer.securityContext!.runAsUser = 1000;
        expect(refusedOf(spec)).toEqual([LAUNCH]);
    });

    it('refuses SETUID on any init container but the reviewer', () => {
        const { spec, init } = reviewerSpec();
        const gate = init.find((c) => c.name === 'gate')!;
        gate.securityContext!.capabilities!.add = ['SETUID'];
        expect(refusedOf(spec)).toEqual([CAPS]);
    });

    it('refuses a reviewer that adds any other capability', () => {
        const { spec, reviewer } = reviewerSpec();
        reviewer.securityContext!.capabilities!.add = ['SETUID', 'SETGID', 'SYS_PTRACE'];
        expect(refusedOf(spec)).toEqual([CAPS]);
    });

    it('refuses a telemetry-config volume that projects any other key of the attempt Secret', () => {
        const spec = asSent(runnerJobSpec(config, reviewing('claude-code'), session));
        const volume = spec.spec.template.spec.volumes.find((v) => v.name === 'telemetry-config')!;
        volume.secret!.items = [{ key: 'RUNNER_LEASE_TOKEN', path: 'managed-settings.json' }];
        expect(refusedOf(spec)).toEqual([
            'the telemetry-config volume projects the one telemetry config key of the attempt Secret, which names no credential',
        ]);
    });

    type OpenPod = Record<string, unknown> & { containers: Record<string, unknown>[] };
    const edited = (edit: (pod: OpenPod) => void) => {
        const spec = asSent(runnerJobSpec(config, prompted, session));
        edit(spec.spec.template.spec as unknown as OpenPod);
        return spec;
    };
    const OWN_SECRETS = 'a driver-specced pod may read only its own per-attempt Secrets and the runner credentials';
    const TOKEN = 'a driver-specced pod must set automountServiceAccountToken: false';

    it.each<[string, (pod: OpenPod) => void, string]>([
        ['mounts a service account token', (pod) => (pod.automountServiceAccountToken = true), TOKEN],
        ['leaves the token mount to its default', (pod) => delete pod.automountServiceAccountToken, TOKEN],
        [
            'runs as another ServiceAccount',
            (pod) => (pod.serviceAccountName = 'dev-factory-driver'),
            'a driver-specced pod runs as the default ServiceAccount',
        ],
        [
            'pulls with a Secret the chart does not name',
            (pod) => (pod.imagePullSecrets = [{ name: 'dev-factory-dashboard' }]),
            'a driver-specced pod may pull only with the chart imagePullSecrets',
        ],
        [
            'reads the dashboard Secret by key',
            (pod) =>
                (pod.containers[0]!.env = [
                    {
                        name: 'X',
                        valueFrom: { secretKeyRef: { name: 'dev-factory-dashboard', key: 'session-secret' } },
                    },
                ]),
            OWN_SECRETS,
        ],
        [
            'reads the dashboard Secret whole',
            (pod) => (pod.containers[0]!.envFrom = [{ secretRef: { name: 'dev-factory-dashboard' } }]),
            OWN_SECRETS,
        ],
    ])('refuses a pod that %s', (_, edit, refusal) => {
        expect(refusedOf(edited(edit))).toEqual([refusal]);
    });

    it('admits a pod that pulls with a Secret the chart names', () => {
        const spec = edited((pod) => (pod.imagePullSecrets = [{ name: 'registry' }]));
        const policyOf = renderedPods({ standard: '' }, [], ['registry']);
        expect(refusals(policyOf, spec, { kind: { kind: 'Job' } })).toEqual([]);
    });

    it.each([
        ['key', { env: [{ name: 'X', valueFrom: { secretKeyRef: { name: secretName(job), key: 'X' } } }] }],
        ['envFrom', { envFrom: [{ secretRef: { name: secretName(job) } }] }],
    ])('refuses a reviewer that reads the attempt Secret by %s', (_, fields) => {
        const { spec, reviewer } = reviewerSpec();
        Object.assign(reviewer, fields);
        expect(refusedOf(spec)).toEqual([
            'a driver-specced reviewer references the credentials Secret alone: no envFrom, never the attempt Secret',
        ]);
    });
});

describe('the resize policy, evaluated', () => {
    const resize = renderedPolicy('resize');
    const config = loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: 'factory' });
    type ResizedPod = {
        metadata: { labels?: Record<string, string> };
        spec: { containers: Record<string, unknown>[]; initContainers: Record<string, unknown>[] };
    };
    const gated: BoardJob = {
        ...job,
        masterPrompt: 'Factory execution contract',
        repo: 'example/project',
        gates: { image: 'node:24', gates: [{ name: 'test', command: 'npm test' }] },
    };
    const before = JSON.parse(
        JSON.stringify(runnerJobSpec(config, gated, { id: SESSION, resume: false }).spec.template)
    ) as ResizedPod;
    const refusedOf = (edit: (pod: ResizedPod) => void) => {
        const after = structuredClone(before);
        after.spec.initContainers.find((c) => c.name === GATE_CONTAINER)!.resources = { requests: { cpu: '3' } };
        edit(after);
        return refusals(resize, after, { operation: 'UPDATE' }, before);
    };

    it('matches the resize subresource', () => {
        expect(policy('resize')).toMatch(/operations: \['UPDATE'\]\n\s+resources: \['pods\/resize'\]/);
    });

    it('admits a resize of the gate alone', () => {
        expect(refusedOf(() => {})).toEqual([]);
    });

    it('refuses a pod the driver did not label', () => {
        const refusal = ['the driver resizes only pods it labelled factory.job'];
        expect(refusedOf((pod) => delete pod.metadata.labels!['factory.job'])).toEqual(refusal);
        expect(refusedOf((pod) => delete pod.metadata.labels)).toEqual(refusal);
    });

    it('refuses a change to a main container', () => {
        expect(refusedOf((pod) => (pod.spec.containers[0]!.resources = { requests: { cpu: '9' } }))).toEqual([
            'a driver resize changes no main container',
        ]);
    });
});

describe('the objects policy, evaluated', () => {
    const objects = renderedPolicy('objects');
    const config = loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: 'factory' });
    type Sent = { type?: string; metadata: { name: string; labels?: Record<string, string> } };
    const sent = (body: unknown, edit: (object: Sent) => void) => {
        const object = JSON.parse(JSON.stringify(body)) as Sent;
        edit(object);
        return object;
    };
    /** The refusals of creating `object`, and of deleting it: a DELETE carries it as `oldObject` alone. */
    const refusedOf = (kind: string, object: Sent) => ({
        create: refusals(objects, object, { operation: 'CREATE', kind: { kind } }),
        delete: refusals(objects, null, { operation: 'DELETE', kind: { kind } }, object),
    });
    const both = (...messages: string[]) => ({ create: messages, delete: messages });
    const secret = (edit: (object: Sent) => void = () => {}) =>
        refusedOf('Secret', sent(secretBody(job, secretName(job), { X: 'y' }), edit));
    const claim = (edit: (object: Sent) => void = () => {}) =>
        refusedOf('PersistentVolumeClaim', sent(taskVolumeSpec(config, job), edit));
    const LABELLED = 'the driver creates and deletes only objects labelled factory.job';
    const OPAQUE = 'the driver manages only Opaque per-attempt Secrets';
    const NAMED =
        'the driver creates and deletes only task volume claims named for their labelled thread root and generation';

    it('admits the attempt Secret and the task volume claim the driver builds', () => {
        expect(secret()).toEqual(both());
        expect(claim()).toEqual(both());
    });

    it('refuses an object the driver did not label', () => {
        expect(secret((object) => delete object.metadata.labels!['factory.job'])).toEqual(both(LABELLED));
        expect(secret((object) => delete object.metadata.labels)).toEqual(both(LABELLED));
    });

    it('refuses a Secret that is not a per-attempt one, or not Opaque', () => {
        expect(secret((object) => (object.metadata.name = 'dev-factory-dashboard'))).toEqual(both(OPAQUE));
        // The type is judged on create alone: a delete only removes.
        expect(secret((object) => (object.type = 'kubernetes.io/service-account-token'))).toEqual({
            create: [OPAQUE],
            delete: [],
        });
    });

    it.each<[string, (object: Sent) => void]>([
        ['a name outside the pattern', (object) => (object.metadata.name = 'dev-factory-data')],
        [
            'a root that is no job id, in its name and label alike',
            (object) => {
                object.metadata.labels!['factory.task-root'] = 'other';
                object.metadata.name = `factory-task-other-${object.metadata.labels!['factory.task-generation']}`;
            },
        ],
        ['another root in its label', (object) => (object.metadata.labels!['factory.task-root'] = SESSION)],
        ['another generation in its label', (object) => (object.metadata.labels!['factory.task-generation'] = '99')],
        ['no root label', (object) => delete object.metadata.labels!['factory.task-root']],
        ['no labels', (object) => delete object.metadata.labels],
    ])('refuses a task volume claim with %s', (_, edit) => {
        expect(claim(edit)).toEqual(both(NAMED));
    });

    type Claim = Sent & {
        spec: { accessModes: string[] };
        metadata: { annotations?: Record<string, string> };
    };

    it('refuses to create a ReadWriteMany task volume claim', () => {
        expect(claim((object) => ((object as Claim).spec.accessModes = ['ReadWriteMany']))).toEqual({
            create: [
                'a task volume claim is never ReadWriteMany and names no volume or data source, and takes the chart class',
            ],
            delete: [],
        });
    });

    /** The refusals of updating the driver's own claim by `edit`. */
    const claimUpdate = (edit: (object: Claim) => void) => {
        const stored = sent(taskVolumeSpec(config, job), () => {});
        const object = structuredClone(stored) as Claim;
        edit(object);
        return refusals(objects, object, { operation: 'UPDATE', kind: { kind: 'PersistentVolumeClaim' } }, stored);
    };

    it('admits a claim update of the unschedulable label', () => {
        // The label the refusals below change or remove is one the driver sets.
        expect(taskVolumeSpec(config, job).metadata.labels).toHaveProperty([TASK_BOARD_LABEL]);
        expect(claimUpdate((object) => (object.metadata.labels![TASK_UNSCHEDULABLE_LABEL] = 'true'))).toEqual([]);
    });

    it('admits the first adoption stamp on a claim with no annotations', () => {
        expect(
            claimUpdate((object) => (object.metadata.annotations = { [TASK_ADOPTED_BY_ANNOTATION]: 'a.1' }))
        ).toEqual([]);
    });

    describe('on a claim that already carries the adoption stamp and the scheduler’s annotation', () => {
        const SCHEDULER = 'volume.kubernetes.io/selected-node';
        const REFUSED = [
            'the driver changes a task volume claim by its unschedulable label and adoption annotation alone',
        ];
        const stamped = (edit: (annotations: Record<string, string>) => void) => {
            const stored = sent(taskVolumeSpec(config, job), (object) => {
                (object as Claim).metadata.annotations = {
                    [TASK_ADOPTED_BY_ANNOTATION]: 'old.1',
                    [SCHEDULER]: 'node-a',
                };
            });
            const object = structuredClone(stored) as Claim;
            edit(object.metadata.annotations!);
            return refusals(objects, object, { operation: 'UPDATE', kind: { kind: 'PersistentVolumeClaim' } }, stored);
        };

        it('admits replacing the adoption stamp alone', () => {
            expect(stamped((a) => (a[TASK_ADOPTED_BY_ANNOTATION] = 'new.2'))).toEqual([]);
        });

        it('refuses changing the scheduler annotation', () => {
            expect(stamped((a) => (a[SCHEDULER] = 'node-b'))).toEqual(REFUSED);
        });

        it('refuses removing the scheduler annotation', () => {
            expect(stamped((a) => delete a[SCHEDULER])).toEqual(REFUSED);
        });

        it('refuses adding any other annotation', () => {
            expect(stamped((a) => (a['other/annotation'] = 'x'))).toEqual(REFUSED);
        });
    });

    it.each<[string, (object: Claim) => void]>([
        ['adds another label', (object) => (object.metadata.labels!.other = 'x')],
        ['changes another label', (object) => (object.metadata.labels![TASK_BOARD_LABEL] = 'other')],
        ['removes another label', (object) => delete object.metadata.labels![TASK_BOARD_LABEL]],
        ['changes the spec', (object) => (object.spec.accessModes = ['ReadWriteOncePod', 'ReadWriteOnce'])],
    ])('refuses a claim update that %s', (_, edit) => {
        expect(claimUpdate(edit)).toEqual([
            'the driver changes a task volume claim by its unschedulable label and adoption annotation alone',
        ]);
    });
});

/*
 * A subtask's source: its Job holds a second task volume claim, read-only as a claim and as a mount, in the agent
 * container alone, on the node of a pod of the source's thread. The shape the driver builds is admitted, and the
 * policy refuses what widens it.
 */
describe('a subtask’s source volume', () => {
    const SOURCE_ROOT = '99999999-9999-4999-8999-999999999999';
    const config = loadDriverConfig({
        EXECUTOR: 'kubernetes',
        K8S_NAMESPACE: 'factory',
        RUNNER_CREDENTIALS_SECRET: RENDERED_CREDENTIALS,
        RUNNER_CLASSES: JSON.stringify({ standard: {} }),
        RUNNER_DEFAULT_CLASS: 'standard',
    });
    const pods = renderedPods({ standard: '' }, []);
    const subtask = (): BoardJob =>
        ({
            ...job,
            ...SUPERVISED,
            masterPrompt: 'Factory execution contract',
            sourceVolume: { rootJobId: SOURCE_ROOT, volume: `factory-task-${SOURCE_ROOT}-3`, beside: true },
        }) as BoardJob;
    type Mount = { name: string; mountPath?: string; readOnly?: boolean; subPath?: string };
    type SentJob = {
        spec: {
            template: {
                metadata: { labels: Record<string, string> };
                spec: {
                    affinity?: { podAffinity?: { requiredDuringSchedulingIgnoredDuringExecution: unknown[] } };
                    volumes: { name: string; persistentVolumeClaim?: { claimName: string; readOnly?: boolean } }[];
                    containers: { name: string; volumeMounts: Mount[] }[];
                    initContainers?: { name: string; volumeMounts?: Mount[] }[];
                };
            };
        };
    };
    const build = (edit: (pod: SentJob['spec']['template']) => void = () => {}): SentJob => {
        const spec = JSON.parse(
            JSON.stringify(runnerJobSpec(config, subtask(), { id: SESSION, resume: false }))
        ) as SentJob;
        edit(spec.spec.template);
        return spec;
    };
    const refusedOf = (spec: SentJob) => refusals(pods, spec, { kind: { kind: 'Job' } });
    const agentOf = (t: SentJob['spec']['template']) => t.spec.containers.find((c) => c.name === AGENT_CONTAINER)!;
    const SHAPE = 'a driver-specced pod may hold one writable task volume and at most one read-only source volume';
    const WHICH =
        'a driver-specced pod may mount as its source only the task volume of the thread its factory.source-thread label names, never its own';
    const HOW =
        'a driver-specced pod mounts its source volume read-only, whole, in the agent and supervisor containers only';

    it('is built as a read-only claim, a read-only mount in the agent and the supervisor alone, and a required placement beside the source', () => {
        const { template } = build().spec;
        expect(template.spec.volumes).toContainEqual({
            name: 'source',
            persistentVolumeClaim: { claimName: `factory-task-${SOURCE_ROOT}-3`, readOnly: true },
        });
        const holders = [...template.spec.containers, ...(template.spec.initContainers ?? [])].filter((c) =>
            c.volumeMounts?.some((m) => m.name === 'source')
        );
        // The supervisor scans it (`source-scan.cjs`), where the agent cannot forge the answer.
        expect(holders.map((c) => c.name).sort()).toEqual([AGENT_CONTAINER, 'supervisor']);
        const supervisor = template.spec.containers.find((c) => c.name === 'supervisor')!;
        expect(supervisor.volumeMounts).toContainEqual({ name: 'source', mountPath: '/source', readOnly: true });
        expect(agentOf(template).volumeMounts).toContainEqual({ name: 'source', mountPath: '/source', readOnly: true });
        expect(template.metadata.labels['factory.source-thread']).toBe(SOURCE_ROOT);
        // Its own thread label stays its own: neither thread's fence waits for the other.
        expect(template.metadata.labels['factory.thread']).toBe(job.id);
        expect(template.spec.affinity?.podAffinity?.requiredDuringSchedulingIgnoredDuringExecution).toEqual([
            {
                labelSelector: { matchLabels: { 'factory.thread': SOURCE_ROOT } },
                topologyKey: 'kubernetes.io/hostname',
            },
        ]);
    });

    it('keeps the runner class’s own pod affinity terms beside the placement', () => {
        const own = { podAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ topologyKey: 'zone' }] } };
        const classed = loadDriverConfig({
            EXECUTOR: 'kubernetes',
            K8S_NAMESPACE: 'factory',
            RUNNER_CREDENTIALS_SECRET: RENDERED_CREDENTIALS,
            RUNNER_CLASSES: JSON.stringify({ standard: { affinity: own } }),
            RUNNER_DEFAULT_CLASS: 'standard',
        });
        const spec = JSON.parse(
            JSON.stringify(runnerJobSpec(classed, subtask(), { id: SESSION, resume: false }))
        ) as SentJob;
        expect(
            spec.spec.template.spec.affinity?.podAffinity?.requiredDuringSchedulingIgnoredDuringExecution
        ).toHaveLength(2);
    });

    it('requires no affinity when no live pod of the source’s thread was confirmed: it has nothing to stand beside', () => {
        const alone = { ...subtask(), sourceVolume: { ...subtask().sourceVolume!, beside: false } } as BoardJob;
        const spec = JSON.parse(
            JSON.stringify(runnerJobSpec(config, alone, { id: SESSION, resume: false }))
        ) as SentJob;
        expect(spec.spec.template.spec.affinity).toBeUndefined();
        // The mount is the same: only the placement depends on a pod.
        expect(spec.spec.template.spec.volumes.some((v) => v.name === 'source')).toBe(true);
    });

    it('is the shape of a run with no source, but for the source: nothing else changes', () => {
        const plain = JSON.parse(
            JSON.stringify(
                runnerJobSpec(config, { ...subtask(), sourceVolume: undefined } as unknown as BoardJob, {
                    id: SESSION,
                    resume: false,
                })
            )
        ) as SentJob;
        expect(plain.spec.template.spec.volumes.some((v) => v.name === 'source')).toBe(false);
        expect(plain.spec.template.spec.affinity).toBeUndefined();
        expect('factory.source-thread' in plain.spec.template.metadata.labels).toBe(false);
    });

    it('is admitted as the driver builds it, and a run without one is admitted as before', () => {
        expect(refusedOf(build())).toEqual([]);
    });

    it('is never specced before the driver resolved its volume', () => {
        const unresolved = { ...subtask(), sourceVolume: { rootJobId: SOURCE_ROOT } } as BoardJob;
        expect(() => runnerJobSpec(config, unresolved, null)).toThrow(/no volume resolved/);
    });

    it('is refused when a second claim is not read-only as a claim', () => {
        const writable = build((t) => {
            t.spec.volumes.find((v) => v.name === 'source')!.persistentVolumeClaim!.readOnly = false;
        });
        expect(refusedOf(writable)).toEqual([SHAPE]);
    });

    it('is refused when it is mounted by a container other than the agent, or whole but writable, or at a subpath', () => {
        for (const edit of [
            (t: SentJob['spec']['template']) =>
                t.spec.containers
                    .find((c) => c.name !== AGENT_CONTAINER && c.name !== 'supervisor')!
                    .volumeMounts.push({ name: 'source', mountPath: '/source', readOnly: true }),
            (t: SentJob['spec']['template']) => {
                agentOf(t).volumeMounts.find((m) => m.name === 'source')!.readOnly = false;
            },
            // The supervisor's mount is held to the same shape: read-only and whole.
            (t: SentJob['spec']['template']) => {
                t.spec.containers
                    .find((c) => c.name === 'supervisor')!
                    .volumeMounts.find((m) => m.name === 'source')!.readOnly = false;
            },
            (t: SentJob['spec']['template']) => {
                t.spec.containers
                    .find((c) => c.name === 'supervisor')!
                    .volumeMounts.find((m) => m.name === 'source')!.subPath = 'x';
            },
            (t: SentJob['spec']['template']) => {
                agentOf(t).volumeMounts.find((m) => m.name === 'source')!.subPath = 'x';
            },
        ]) {
            expect(refusedOf(build(edit))).toContain(HOW);
        }
    });

    it('is refused when the label names another thread, none, or the run’s own', () => {
        const other = build((t) => {
            t.metadata.labels['factory.source-thread'] = '88888888-8888-4888-8888-888888888888';
        });
        expect(refusedOf(other)).toEqual([WHICH]);
        const none = build((t) => {
            delete t.metadata.labels['factory.source-thread'];
        });
        expect(refusedOf(none)).toEqual([WHICH]);
        const own = build((t) => {
            t.metadata.labels['factory.source-thread'] = job.id;
            t.spec.volumes.find((v) => v.name === 'source')!.persistentVolumeClaim!.claimName = taskVolumeName(job);
        });
        expect(refusedOf(own)).toEqual([WHICH]);
    });

    it('is refused as a second source, or as a second writable claim', () => {
        const two = build((t) => {
            t.spec.volumes.push({
                name: 'source-2',
                persistentVolumeClaim: { claimName: `factory-task-${SOURCE_ROOT}-4`, readOnly: true },
            });
        });
        expect(refusedOf(two)).toEqual([SHAPE]);
        const writableToo = build((t) => {
            t.spec.volumes.push({
                name: 'extra',
                persistentVolumeClaim: { claimName: `factory-task-${SOURCE_ROOT}-4` },
            });
        });
        expect(refusedOf(writableToo)).toEqual([SHAPE]);
    });

    it('leaves affinity unconstrained by the policy, as the scheduling knobs always were', () => {
        expect(template).not.toContain('variables.spec.affinity');
    });
});

/**
 * A protected checkout: the read-only checkout of a repository that a coordinator's subtask names, a volume of its own
 * that the supervisor writes and the agent mounts read-only. The shape the driver builds is admitted, and the policy
 * refuses what widens it.
 */
describe('a protected checkout', () => {
    const SOURCE_ROOT = '99999999-9999-4999-8999-999999999999';
    const config = loadDriverConfig({
        EXECUTOR: 'kubernetes',
        K8S_NAMESPACE: 'factory',
        RUNNER_CREDENTIALS_SECRET: RENDERED_CREDENTIALS,
        RUNNER_CLASSES: JSON.stringify({ standard: {} }),
        RUNNER_DEFAULT_CLASS: 'standard',
    });
    const pods = renderedPods({ standard: '' }, []);
    const subtask = (): BoardJob =>
        ({
            ...job,
            ...SUPERVISED,
            repo: 'acme/widgets',
            masterPrompt: 'Factory execution contract',
            sourceVolume: { rootJobId: SOURCE_ROOT, repo: null, volume: `factory-task-${SOURCE_ROOT}-3`, beside: true },
        }) as BoardJob;
    type Mount = { name: string; readOnly?: boolean; subPath?: string };
    type Pod = {
        spec: {
            volumes: { name: string; emptyDir?: object; persistentVolumeClaim?: object }[];
            containers: { name: string; volumeMounts: Mount[] }[];
            initContainers?: { name: string; volumeMounts?: Mount[] }[];
        };
    };
    const build = (edit: (pod: Pod) => void = () => {}) => {
        const spec = JSON.parse(JSON.stringify(runnerJobSpec(config, subtask(), { id: SESSION, resume: false })));
        edit(spec.spec.template);
        return spec;
    };
    const refusedOf = (spec: unknown) => refusals(pods, spec, { kind: { kind: 'Job' } });
    const mountsOf = (t: Pod, name: string) => t.spec.containers.find((c) => c.name === name)!.volumeMounts;
    const WHAT = 'a driver-specced pod holds its protected checkout only as an emptyDir';
    const WHO =
        'a driver-specced pod mounts its protected checkout writable in the supervisor and read-only in the agent, and nowhere else';

    it('is built as an emptyDir, writable in the supervisor and read-only in the agent, and admitted', () => {
        const { template } = build().spec;
        expect(template.spec.volumes).toContainEqual({ name: 'ctl-checkout', emptyDir: {} });
        expect(mountsOf(template, 'supervisor')).toContainEqual({
            name: 'ctl-checkout',
            mountPath: '/factory/checkout',
        });
        expect(mountsOf(template, AGENT_CONTAINER)).toContainEqual({
            name: 'ctl-checkout',
            mountPath: '/factory/checkout',
            readOnly: true,
        });
        expect(refusedOf(build())).toEqual([]);
    });

    it('is refused as anything but an emptyDir', () => {
        const claim = build((t) => {
            const v = t.spec.volumes.find((x) => x.name === 'ctl-checkout')!;
            delete v.emptyDir;
            v.persistentVolumeClaim = { claimName: `factory-task-${SOURCE_ROOT}-3` };
        });
        expect(refusedOf(claim)).toContain(WHAT);
    });

    it('is refused when the agent mounts it writable or at a subpath, or any other container mounts it', () => {
        for (const edit of [
            (t: Pod) => {
                mountsOf(t, AGENT_CONTAINER).find((m) => m.name === 'ctl-checkout')!.readOnly = false;
            },
            (t: Pod) => {
                delete mountsOf(t, AGENT_CONTAINER).find((m) => m.name === 'ctl-checkout')!.readOnly;
            },
            (t: Pod) => {
                mountsOf(t, AGENT_CONTAINER).find((m) => m.name === 'ctl-checkout')!.subPath = 'x';
            },
            (t: Pod) => {
                t.spec.containers
                    .find((c) => c.name !== AGENT_CONTAINER && c.name !== 'supervisor')!
                    .volumeMounts.push({ name: 'ctl-checkout', readOnly: true });
            },
        ]) {
            expect(refusedOf(build(edit))).toContain(WHO);
        }
    });

    it('is a mount no run without one has: a repository task’s own subtask is admitted without it', () => {
        const plain = JSON.parse(
            JSON.stringify(
                runnerJobSpec(
                    config,
                    { ...subtask(), sourceVolume: { ...subtask().sourceVolume!, repo: 'acme/widgets' } } as BoardJob,
                    { id: SESSION, resume: false }
                )
            )
        );
        expect(plain.spec.template.spec.volumes.some((v: { name: string }) => v.name === 'ctl-checkout')).toBe(false);
        expect(refusedOf(plain)).toEqual([]);
    });
});
