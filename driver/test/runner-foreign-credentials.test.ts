import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { envFileBody, foreignCredentialNames } from '../src/claim.js';
import { loadDriverConfig } from '../src/config.js';
import { dockerArgs } from '../src/docker/docker.js';
import { reviewerCreateArgs } from '../src/docker/docker-group.js';
import { runnerJobSpec } from '../src/k8s/k8s-podspec.js';
import { reviewStepEnv } from '../src/runner-plan/review-step.js';
import { REVIEWER_CONTAINER } from '../src/supervisor-contract.js';
import type { ReviewClaim } from '../src/board/board.js';
import { job, opencodeJob, SESSION } from './fixtures/docker-suite.js';
import { gatedOf, SUPERVISED } from './fixtures/k8s-suite.js';

/**
 * A run gets the model credential of its own executor type and none of the other's, whichever way it is
 * forwarded: the driver's own names (`RUNNER_ENV`) or the claim env, to the agent or the reviewer, on docker
 * and kubernetes. Table-driven over the derived list, so a name it gains is covered at once.
 */
const EXECUTORS = [
    { label: 'claude-code', job, session: { id: SESSION, resume: false } },
    { label: 'opencode', job: opencodeJob, session: null },
];
const DUMMY = 'dummy';

describe.each(EXECUTORS)('a $label run', ({ job: base, session }) => {
    const foreign = [...foreignCredentialNames(base)];
    const reviewing: BoardJob = { ...gatedOf(base), ...SUPERVISED, reviewerProfiles: ['security'] };
    const claim = Object.fromEntries(foreign.map((name) => [name, DUMMY]));
    const configured = loadDriverConfig({ RUNNER_ENV: [...foreign, 'MY_OWN'].join(',') });
    const k8s = loadDriverConfig({
        EXECUTOR: 'kubernetes',
        RUNNER_CREDENTIALS_SECRET: 'model-credentials',
        RUNNER_ENV: [...foreign, 'MY_OWN'].join(','),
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
        const reviewer = pod.initContainers?.find((container) => container.name === REVIEWER_CONTAINER);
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
