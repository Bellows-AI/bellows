import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { passEnvFor } from '../src/claim.js';
import { loadDriverConfig } from '../src/config.js';
import { dockerArgs } from '../src/docker/docker.js';
import { reviewerCreateArgs } from '../src/docker/docker-group.js';
import { runnerJobSpec } from '../src/k8s/k8s-podspec.js';
import { job, opencodeJob, SESSION } from './fixtures/docker-suite.js';
import { gatedOf, SUPERVISED } from './fixtures/k8s-suite.js';

const SESSION_REF = { id: SESSION, resume: false };
const SECRET = 'claude-credentials';
const configured = loadDriverConfig({
    RUNNER_ENV: 'ANTHROPIC_API_KEY,CLAUDE_CODE_OAUTH_TOKEN,KEEP_ME',
    EXECUTOR: 'kubernetes',
    RUNNER_CREDENTIALS_SECRET: SECRET,
});
const dockerConfigured = loadDriverConfig({ RUNNER_ENV: 'ANTHROPIC_API_KEY,CLAUDE_CODE_OAUTH_TOKEN,KEEP_ME' });

const dockerNames = (line: string[]) => line.flatMap((arg, i) => (line[i - 1] === '-e' ? [arg.split('=')[0]!] : []));
const secretNames = (env: { name: string; valueFrom?: { secretKeyRef?: { name: string } } }[] | undefined) =>
    (env ?? []).filter((e) => e.valueFrom?.secretKeyRef?.name === SECRET).map((e) => e.name);

describe('the driver-forwarded Claude Code model names', () => {
    it('drops the model names of both executors from the forwarded RUNNER_ENV, for every container', () => {
        const config = loadDriverConfig({
            RUNNER_ENV: 'ANTHROPIC_API_KEY,CLAUDE_CODE_OAUTH_TOKEN,ANTHROPIC_BASE_URL,KEEP_ME',
        });
        expect(passEnvFor(config, job)).toEqual(['KEEP_ME']);
        expect(passEnvFor(config, opencodeJob)).toEqual(['ANTHROPIC_BASE_URL', 'KEEP_ME']);
    });

    it('names no model credential in the docker argv or the pod env of an agent container', () => {
        const session = SESSION_REF;
        const claude = dockerNames(dockerArgs(dockerConfigured, job, session, { envFile: '/tmp/env' }));
        expect(claude).toContain('KEEP_ME');
        expect(claude).not.toContain('ANTHROPIC_API_KEY');
        expect(claude).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');
        const opencode = dockerNames(dockerArgs(dockerConfigured, opencodeJob, null, { envFile: '/tmp/env' }));
        expect(opencode).toContain('KEEP_ME');
        expect(opencode).not.toContain('ANTHROPIC_API_KEY');

        const agentOf = (of: BoardJob) =>
            runnerJobSpec(
                configured,
                of,
                of.executorType === 'opencode' ? null : session
            ).spec.template.spec?.containers.find((c) => c.name === 'agent');
        expect(secretNames(agentOf({ ...job, ...SUPERVISED })?.env)).toEqual(['KEEP_ME']);
        expect(secretNames(agentOf({ ...opencodeJob, ...SUPERVISED })?.env)).toEqual(['KEEP_ME']);
    });

    it('forwards no Claude Code model name to the reviewer container', () => {
        const argv = reviewerCreateArgs(dockerConfigured, { ...job, reviewerProfiles: ['security'] });
        const names = dockerNames(argv);
        expect(names).toContain('KEEP_ME');
        expect(names).not.toContain('ANTHROPIC_API_KEY');
        expect(names).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');

        const reviewing: BoardJob = { ...gatedOf(job), ...SUPERVISED, reviewerProfiles: ['security'] };
        const pod = runnerJobSpec(configured, reviewing, SESSION_REF).spec.template.spec;
        const reviewer = pod?.initContainers?.find((c) => c.name === 'reviewer');
        const reviewerNames = secretNames(reviewer?.env);
        expect(reviewerNames).toContain('KEEP_ME');
        expect(reviewerNames).not.toContain('ANTHROPIC_API_KEY');
        expect(reviewerNames).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');
    });
});

const MODEL_NAMES = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'OPENROUTER_API_KEY',
    'OPENAI_API_KEY',
    'OPENAI_COMPATIBLE_API_KEY',
];
const sessionOf = (of: BoardJob) => (of.executorType === 'opencode' ? null : SESSION_REF);
const FORWARDED = [...MODEL_NAMES, 'KEEP_ME'].join(',');

describe('no container the driver starts receives a model name', () => {
    it.each([job, opencodeJob])(
        'docker: no agent or reviewer container receives a model name, for either executor',
        (of) => {
            const config = loadDriverConfig({ RUNNER_ENV: FORWARDED });
            const argvs = [
                dockerArgs(config, of, sessionOf(of), { envFile: '/tmp/env-file' }),
                reviewerCreateArgs(config, { ...of, reviewerProfiles: ['security'] }),
            ];
            for (const argv of argvs) {
                const names = dockerNames(argv);
                expect(names.filter((name) => MODEL_NAMES.includes(name))).toEqual([]);
                expect(names).toContain('KEEP_ME');
            }
        }
    );

    it.each([job, opencodeJob])(
        'kubernetes: no agent or reviewer container references a model name, for either executor',
        (of) => {
            const config = loadDriverConfig({
                EXECUTOR: 'kubernetes',
                RUNNER_CREDENTIALS_SECRET: SECRET,
                RUNNER_ENV: FORWARDED,
            });
            const reviewing: BoardJob = { ...gatedOf(of), ...SUPERVISED, reviewerProfiles: ['security'] };
            const pod = runnerJobSpec(config, reviewing, sessionOf(of)).spec.template.spec;
            const agent = secretNames(pod?.containers.find((c) => c.name === 'agent')?.env);
            const reviewer = secretNames(pod?.initContainers?.find((c) => c.name === 'reviewer')?.env);
            for (const names of [agent, reviewer]) {
                expect(names.filter((name) => MODEL_NAMES.includes(name))).toEqual([]);
                expect(names).toContain('KEEP_ME');
            }
        }
    );
});
