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
