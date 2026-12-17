import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { envFileBody, runnerClaimEnv } from '../src/claim.js';
import { loadDriverConfig } from '../src/config.js';
import { dockerArgs } from '../src/docker/docker.js';
import { gateCreateArgs, reviewerCreateArgs } from '../src/docker/docker-group.js';
import { runnerJobSpec, secretBody } from '../src/k8s/k8s-podspec.js';
import { boardJob } from './fixtures/board-job.js';
import { upstreamHostsIn } from './fixtures/upstream-hosts.js';

/*
 * The credential gateway fronts the model providers, GitHub, Jira and Linear. Nothing the driver builds for a
 * task container may name one of those hosts: the container reaches them by the gateway URL alone. The network
 * cannot enforce that without a destination allowlist (docs/kubernetes-limits.md), so this pin holds the part
 * that configuration decides.
 */
const SESSION = { id: '33333333-3333-4333-8333-333333333333', resume: false };
const GATEWAY_URL = 'http://gateway.test:8081';
const TYPES: BoardJob['executorType'][] = ['claude-code', 'opencode'];
const dockerCfg = loadDriverConfig({ GATEWAY_URL });
const k8sCfg = loadDriverConfig({
    GATEWAY_URL,
    EXECUTOR: 'kubernetes',
    RUNNER_CREDENTIALS_SECRET: 'runner-credentials',
});

const ROOT_ID = '55555555-5555-4555-8555-555555555555';
const USER = '44444444-4444-4444-8444-444444444444';
const jobOf = (executorType: BoardJob['executorType']): BoardJob => ({
    ...boardJob(),
    id: ROOT_ID,
    rootJobId: ROOT_ID,
    leaseToken: '22222222-2222-4222-8222-222222222222',
    userId: USER,
    workspacePath: `bellows/${USER}`,
    executorType,
    masterPrompt: 'Factory execution contract (factory-master-prompt/v1)',
    repo: 'example-org/example-repo',
    gates: { image: 'node:24', gates: [{ name: 'test', command: 'npm test' }] },
    reviewerProfiles: ['security'],
});
/** Claude Code runs every job as a session; OpenCode refuses a minted one. */
const sessionOf = (job: BoardJob) => (job.executorType === 'opencode' ? null : SESSION);

/** The `NAME=value` words a docker argv passes with `-e`; the scripts a gate carries as arguments are not env. */
const dashE = (argv: string[]): string => argv.filter((_arg, i) => argv[i - 1] === '-e').join('\n');

describe('the hosts the gateway fronts, in what the driver builds for a task container', () => {
    it.each(TYPES)('names none in the docker agent, reviewer and gate of a %s job', (type) => {
        const job = jobOf(type);
        const built = {
            agentArgs: dashE(dockerArgs(dockerCfg, job, sessionOf(job), { envFile: '/tmp/env-file' })),
            agentEnvFile: envFileBody(job, dockerCfg),
            reviewer: dashE(reviewerCreateArgs(dockerCfg, job)),
            gate: dashE(gateCreateArgs(dockerCfg, job, 'node:24')),
        };
        for (const [surface, text] of Object.entries(built)) {
            expect(upstreamHostsIn(text), surface).toEqual([]);
        }
    });

    it.each(TYPES)('names none in the kubernetes pod spec of a %s job', (type) => {
        const job = jobOf(type);
        const spec = runnerJobSpec(k8sCfg, job, sessionOf(job)).spec.template.spec;
        const env = [...spec.containers, ...(spec.initContainers ?? [])].flatMap((container) =>
            (container.env ?? []).map((entry) => `${entry.name}=${entry.value ?? ''}`)
        );
        expect(upstreamHostsIn(env.join('\n'))).toEqual([]);
        // The claim env rides the attempt Secret, so its values are inspected where the driver builds them.
        const claim = secretBody(job, 'attempt-env', runnerClaimEnv(job)).stringData;
        expect(
            upstreamHostsIn(
                Object.entries(claim)
                    .map(([name, value]) => `${name}=${value}`)
                    .join('\n')
            )
        ).toEqual([]);
    });
});

describe('the upstream host finder', () => {
    it('finds a host, a subdomain and an ssh remote, and none in the gateway URL or a lookalike', () => {
        expect(upstreamHostsIn('https://api.anthropic.com/v1')).toEqual(['anthropic.com']);
        expect(upstreamHostsIn('https://acme.atlassian.net/wiki')).toEqual(['atlassian.net']);
        expect(upstreamHostsIn('git@github.com:example-org/example-repo.git')).toEqual(['github.com']);
        expect(upstreamHostsIn(`REMOTE=https://api.linear.app/graphql ${GATEWAY_URL}`)).toEqual(['linear.app']);
        expect(
            upstreamHostsIn(`${GATEWAY_URL}/anthropic https://notgithub.com https://github-com.example.test`)
        ).toEqual([]);
    });
});
