import { describe, expect, it } from 'vitest';
import { loadDriverConfig } from '../../src/config.js';
import { AGENT_CONTAINER, GATE_CONTAINER } from '../../src/supervisor-contract.js';
import { gateRequests } from '../../src/k8s/k8s-podfields.js';
import { runnerJobSpec } from '../../src/k8s/k8s-podspec.js';
import { job, POD_NAMES, everyPodSpec, gatedOf, SESSION } from '../fixtures/k8s-suite.js';
import { DOCKER_CLASS_SIZING, oneClass } from '../fixtures/runner-classes.js';

// A private registry is the normal case in a cluster, and every pod this driver specs pulls on its
// own: the runner, each aux Job (sync shown — they all share `auxJobSpec`) and each service pod.
describe('RUNNER_IMAGE_PULL_SECRETS', () => {
    it.each(POD_NAMES)('names every configured secret on %s', (name) => {
        const { pod } = everyPodSpec({ RUNNER_IMAGE_PULL_SECRETS: 'regcred, mirror ,' })[name]();
        expect(pod.imagePullSecrets).toEqual([{ name: 'regcred' }, { name: 'mirror' }]);
    });

    it.each(POD_NAMES)('leaves the field off %s entirely when none are configured', (name) => {
        expect(everyPodSpec()[name]().pod).not.toHaveProperty('imagePullSecrets');
    });
});

// Two classes on one driver: a claim names one, or none for the default. Everything about where a
// run lands and what it is sized at is that class's, and the pod says which class it is.
describe('RUNNER_CLASSES', () => {
    const SANDBOX = {
        runtimeClassName: 'kata',
        nodeSelector: { pool: 'sandbox' },
        tolerations: [{ key: 'pool', operator: 'Equal', value: 'sandbox', effect: 'NoSchedule' }],
        resources: { requests: { cpu: '1', memory: '2Gi' }, limits: { cpu: '4', memory: '8Gi' } },
        gateResources: { requests: { cpu: '3', memory: '4Gi' } },
        docker: true,
        dockerStorage: DOCKER_CLASS_SIZING.dockerStorage,
        dockerResources: DOCKER_CLASS_SIZING.dockerResources,
    };
    const classes = loadDriverConfig({
        EXECUTOR: 'kubernetes',
        RUNNER_CLASSES: JSON.stringify({
            standard: { resources: { requests: { cpu: '500m', memory: '1Gi' } } },
            sandbox: SANDBOX,
        }),
        RUNNER_DEFAULT_CLASS: 'standard',
        RUNNER_DOCKER_IMAGE: `docker:27-dind@sha256:${'0'.repeat(64)}`,
    });
    const podOf = (runnerClass: string | null) =>
        runnerJobSpec(classes, { ...gatedOf(job), runnerClass }, { id: SESSION, resume: false }).spec.template;

    it('a job naming the sandbox class runs under its RuntimeClass and node pool; one naming none runs in the default', () => {
        const sandbox = podOf('sandbox');
        expect(sandbox.metadata.labels['factory.runner-class']).toBe('sandbox');
        expect(sandbox.spec.runtimeClassName).toBe('kata');
        expect(sandbox.spec.nodeSelector).toEqual({ pool: 'sandbox' });
        expect(sandbox.spec.tolerations).toEqual(SANDBOX.tolerations);
        expect(sandbox.spec.containers.find((c) => c.name === AGENT_CONTAINER)?.resources).toEqual(SANDBOX.resources);
        // The gate starts idle, under the class's limits, and is resized to the class's gate requests.
        expect(sandbox.spec.initContainers?.find((c) => c.name === GATE_CONTAINER)?.resources).toEqual({
            requests: { cpu: '100m', memory: '128Mi' },
            limits: SANDBOX.resources.limits,
        });
        const sandboxClass = classes.runnerClasses.sandbox!;
        expect(gateRequests(sandboxClass, 'idle')).toEqual({ cpu: '100m', memory: '128Mi' });
        expect(gateRequests(sandboxClass, 'verify')).toEqual({ cpu: '3', memory: '4Gi' });

        const standard = podOf(null);
        expect(standard.metadata.labels['factory.runner-class']).toBe('standard');
        expect(standard.spec).not.toHaveProperty('runtimeClassName');
        expect(standard.spec).not.toHaveProperty('nodeSelector');
        expect(standard.spec).not.toHaveProperty('tolerations');
        expect(standard.spec.containers.find((c) => c.name === AGENT_CONTAINER)?.resources).toEqual({
            requests: { cpu: '500m', memory: '1Gi' },
        });
        expect(gateRequests(classes.runnerClasses.standard!, 'verify')).toEqual({ cpu: '500m', memory: '1Gi' });
    });

    it.each(POD_NAMES)('labels %s with its runner class', (name) => {
        expect(everyPodSpec()[name]().meta.labels).toMatchObject({ 'factory.runner-class': 'default' });
    });
});

// every pod the driver specs runs under its class's RuntimeClass, or none of them names one.
describe('a runner class runtimeClassName', () => {
    it.each(POD_NAMES)('runs %s under the configured RuntimeClass', (name) => {
        expect(everyPodSpec(oneClass({ runtimeClassName: 'kata' }))[name]().pod.runtimeClassName).toBe('kata');
    });

    it.each(POD_NAMES)('leaves runtimeClassName off %s when unset', (name) => {
        expect(everyPodSpec()[name]().pod).not.toHaveProperty('runtimeClassName');
    });
});

// Issue #361: the chart's scheduling knobs reach the chart's own pods only; these are the runner
// group's — the tainted node group agent-written code is meant to land on and nothing else. Every
// pod the driver specs carries them: the runner, each aux Job and each service pod, exactly as
// RUNNER_IMAGE_PULL_SECRETS above does.
describe('a runner class nodeSelector / tolerations / affinity', () => {
    const scheduled = oneClass({
        nodeSelector: { dedicated: 'factory-runners' },
        tolerations: [{ key: 'dedicated', operator: 'Equal', value: 'factory-runners', effect: 'NoSchedule' }],
        affinity: {
            podAntiAffinity: {
                preferredDuringSchedulingIgnoredDuringExecution: [
                    {
                        weight: 1,
                        podAffinityTerm: {
                            topologyKey: 'topology.kubernetes.io/zone',
                            labelSelector: { matchLabels: { 'app.kubernetes.io/name': 'factory' } },
                        },
                    },
                ],
            },
        },
    });

    it.each(POD_NAMES)('schedules %s onto the configured node group', (name) => {
        const { pod } = everyPodSpec(scheduled)[name]();
        expect(pod.nodeSelector).toEqual({ dedicated: 'factory-runners' });
        expect(pod.tolerations).toEqual([
            { key: 'dedicated', operator: 'Equal', value: 'factory-runners', effect: 'NoSchedule' },
        ]);
        expect(pod.affinity).toMatchObject({ podAntiAffinity: expect.anything() });
    });

    it.each(POD_NAMES)('leaves the fields off %s entirely when none are configured', (name) => {
        const { pod } = everyPodSpec()[name]();
        expect(pod).not.toHaveProperty('nodeSelector');
        expect(pod).not.toHaveProperty('tolerations');
        expect(pod).not.toHaveProperty('affinity');
    });
});

// The chart's runner NetworkPolicy selects by release, so every pod the driver specs must carry
// the release label — not only the runner Job object, which is what bulk cleanup reads.
describe('K8S_RELEASE on pod templates', () => {
    it.each(POD_NAMES)('labels %s with the release', (name) => {
        expect(everyPodSpec({ K8S_RELEASE: 'dev' })[name]().meta.labels).toMatchObject({
            'app.kubernetes.io/instance': 'dev',
        });
    });
});

// Karpenter consolidation or a cluster-autoscaler scale-down voluntarily evicts a running runner
// pod mid-job: nothing is corrupted — the lease expires, the board re-offers — but
// the work is redone, silently, visible only as a higher `attempts`. RUNNER_DO_NOT_DISRUPT is the
// opt-out from that voluntary disruption, and both annotation keys travel together: Karpenter
// reads the first, the cluster-autoscaler the second, and they are one switch. It is not a shield
// against everything: a Spot interruption or an external drain (a managed-nodegroup upgrade,
// kubectl drain) reclaims the pod regardless. Every pod the driver specs carries the annotations —
// a declared service's eviction ruins the attempt exactly like the runner's does.
describe('RUNNER_DO_NOT_DISRUPT on pod templates', () => {
    const ANNOTATIONS = {
        'karpenter.sh/do-not-disrupt': 'true',
        'cluster-autoscaler.kubernetes.io/safe-to-evict': 'false',
    };

    // The annotations name the POD: Job specs carry them on the pod template (Karpenter reads
    // pods, not Job objects).
    it.each(POD_NAMES)('annotates %s', (name) => {
        expect(everyPodSpec({ RUNNER_DO_NOT_DISRUPT: '1' })[name]().meta.annotations).toEqual(ANNOTATIONS);
    });

    // Annotating the Job object itself would be cargo cult — Karpenter reads pods. (The runner Job
    // carries its adoption marks, issue #792, and nothing of the disruption opt-out.)
    it.each(POD_NAMES)('leaves the Job object of %s without the disruption annotations', (name) => {
        const { job: jobObject } = everyPodSpec({ RUNNER_DO_NOT_DISRUPT: '1' })[name]();
        const annotations = (jobObject as { metadata: { annotations?: Record<string, string> } }).metadata.annotations;
        for (const key of Object.keys(ANNOTATIONS)) expect(annotations?.[key]).toBeUndefined();
    });

    it.each(POD_NAMES)('leaves the annotations off %s entirely when the switch is unset', (name) => {
        expect(everyPodSpec()[name]().meta).not.toHaveProperty('annotations');
    });
});
