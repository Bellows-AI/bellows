import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { loadDriverConfig } from '../src/config.js';
import { dockerArgs } from '../src/docker/docker.js';
import { reviewerCreateArgs } from '../src/docker/docker-group.js';
import { runnerJobSpec } from '../src/k8s/k8s-podspec.js';
import { gatedOf, job, opencodeJob, SESSION, SUPERVISED } from './fixtures/k8s-suite.js';

const MODEL_NAMES = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'OPENAI_API_KEY',
    'OPENROUTER_API_KEY',
    'OPENAI_COMPATIBLE_API_KEY',
];
const RUNS = [
    { label: 'claude-code', base: job, session: { id: SESSION, resume: false } },
    { label: 'opencode', base: opencodeJob, session: null },
];

describe.each(RUNS)('a $label run holds no model credential', ({ base, session }) => {
    const reviewing: BoardJob = { ...gatedOf(base), ...SUPERVISED, reviewerProfiles: ['security'] };

    it('names none in the docker agent and reviewer argv', () => {
        const configured = loadDriverConfig({});
        const argv = [
            ...dockerArgs(configured, reviewing, session, { envFile: '/tmp/env-file' }),
            ...reviewerCreateArgs(configured, reviewing),
        ].join(' ');
        for (const name of MODEL_NAMES) expect(argv).not.toContain(name);
    });

    it('names none in the kubernetes agent and reviewer containers', () => {
        const configured = loadDriverConfig({
            EXECUTOR: 'kubernetes',
            RUNNER_CREDENTIALS_SECRET: 'runner-credentials',
        });
        const pod = JSON.stringify(runnerJobSpec(configured, reviewing, session).spec.template.spec);
        for (const name of MODEL_NAMES) expect(pod).not.toContain(name);
    });
});

const SECRET = 'claude-credentials';
const dockerNames = (line: string[]) => line.flatMap((arg, i) => (line[i - 1] === '-e' ? [arg.split('=')[0]] : []));
const secretNames = (env: { name: string; valueFrom?: { secretKeyRef?: { name: string } } }[] | undefined) =>
    (env ?? []).filter((entry) => entry.valueFrom?.secretKeyRef?.name === SECRET).map((entry) => entry.name);

describe.each(RUNS)('a $label run still forwards a driver name that is no model name', ({ base, session }) => {
    const reviewing: BoardJob = { ...gatedOf(base), ...SUPERVISED, reviewerProfiles: ['security'] };

    it('docker: by name, to the agent and the reviewer', () => {
        const configured = loadDriverConfig({ RUNNER_ENV: 'KEEP_ME' });
        const agent = dockerNames(dockerArgs(configured, reviewing, session, { envFile: '/tmp/env-file' }));
        const reviewer = dockerNames(reviewerCreateArgs(configured, reviewing));
        for (const names of [agent, reviewer]) {
            expect(names).toContain('KEEP_ME');
            expect(names.filter((name) => MODEL_NAMES.includes(name as string))).toEqual([]);
        }
    });

    it('kubernetes: by Secret reference, to the agent and the reviewer', () => {
        const configured = loadDriverConfig({
            EXECUTOR: 'kubernetes',
            RUNNER_CREDENTIALS_SECRET: SECRET,
            RUNNER_ENV: 'KEEP_ME',
        });
        const pod = runnerJobSpec(configured, reviewing, session).spec.template.spec;
        const agent = secretNames(pod?.containers.find((c) => c.name === 'agent')?.env);
        const reviewer = secretNames(pod?.initContainers?.find((c) => c.name === 'reviewer')?.env);
        for (const names of [agent, reviewer]) {
            expect(names).toContain('KEEP_ME');
            expect(names.filter((name) => MODEL_NAMES.includes(name))).toEqual([]);
        }
    });
});
