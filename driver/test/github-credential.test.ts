import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { envFileBody, runnerClaimEnv } from '../src/claim.js';
import * as claim from '../src/claim.js';
import { loadDriverConfig } from '../src/config.js';
import { dockerArgs } from '../src/docker/docker.js';
import { runnerJobSpec } from '../src/k8s/k8s-podspec.js';
import { REPO_ROOT as ROOT } from './fixtures/repo-files.js';

const JOB = '11111111-1111-4111-8111-111111111111';
const LEASE = '22222222-2222-4222-8222-222222222222';

const run = promisify(execFile);

describe('the gh wrapper in both images', () => {
    const IMAGES = ['docker/claude-executor', 'docker/opencode-executor'];
    const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

    it('ships no GitHub token helper in either image', () => {
        const files = [...IMAGES.map((dir) => `${dir}/Dockerfile`), ...IMAGES.map((dir) => `${dir}/entrypoint.sh`)];
        for (const file of files) expect(read(file), file).not.toContain('github-credential');
        for (const dir of IMAGES) {
            expect(read(`${dir}/entrypoint.sh`), dir).not.toContain('GITHUB_CREDENTIAL');
            expect(read(`${dir}/entrypoint.sh`), dir).not.toContain('node "$1" clear');
        }
        expect(existsSync(join(ROOT, 'docker/executor-common/github-credential.cjs'))).toBe(false);
    });

    it('both images install the relay beside the wrapper', () => {
        for (const dir of IMAGES) {
            const dockerfile = read(`${dir}/Dockerfile`);
            expect(
                dockerfile.match(/^COPY --from=common gh-relay\.cjs \/usr\/local\/bin\/gh-relay\.cjs$/gm),
                dir
            ).toHaveLength(1);
            expect(dockerfile).toMatch(/chmod 0755 [^\n]*\/usr\/local\/bin\/gh-relay\.cjs/);
        }
        expect(read('driver/test/tool-broker.test.ts')).toContain("'docker/executor-common/gh-relay.cjs'");
    });

    it.each(IMAGES)('%s installs the real gh in libexec and the wrapper as /usr/local/bin/gh', (dir) => {
        const dockerfile = read(`${dir}/Dockerfile`);
        expect(dockerfile).toMatch(/mv "[^"]*\/bin\/gh" \/usr\/local\/libexec\/gh/);
        expect(dockerfile).toMatch(/^COPY --from=common gh-wrapper\.sh \/usr\/local\/bin\/gh$/m);
        expect(dockerfile).toMatch(/chmod 0755 \/usr\/local\/bin\/gh /);
    });

    it('always runs gh through the relay unless one is already around it', async () => {
        const wrapper = read('docker/executor-common/gh-wrapper.sh');
        expect(wrapper).toMatch(
            /^if \[ -n "\$\{GH_ENTERPRISE_TOKEN:-\}" \]; then\n {4}exec \/usr\/local\/libexec\/gh "\$@"\nfi\n/m
        );
        expect(wrapper.trimEnd().split('\n').at(-1)).toBe(
            'exec node /usr/local/bin/gh-relay.cjs /usr/local/libexec/gh "$@"'
        );
        const code = wrapper
            .split('\n')
            .filter((line) => !line.startsWith('#'))
            .join('\n');
        for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'github-credential']) expect(code).not.toContain(name);
        // POSIX sh: the images ship dash.
        await expect(run('sh', ['-n', join(ROOT, 'docker/executor-common/gh-wrapper.sh')])).resolves.toBeDefined();
    });
});

describe('the runner env, on both executors', () => {
    const USER = '44444444-4444-4444-8444-444444444444';
    const MEMBER_TOKEN = 'ghp_member_value_never_forwarded';
    const runnerJob = {
        id: JOB,
        command: 'push the fix',
        rootCommand: 'push the fix',
        attempts: 1,
        maxAttempts: 1,
        lastAttempt: false,
        claimSeq: 1,
        leaseToken: LEASE,
        ingestToken: '33333333-3333-4333-8333-333333333333',
        leaseExpiresAt: '2026-10-16T12:05:00.000Z',
        executorType: 'claude-code',
        executorRefusal: null,
        providerKeyFromConnection: false,
        planRefusal: null,
        skillRefusal: null,
        masterPrompt:
            'Factory execution contract (factory-master-prompt/v1)\n\nFactory execution context\n- Mode: standalone',
        resumeSessionId: null,
        followUp: false,
        ownSession: false,
        continuesInterrupted: false,
        userId: USER,
        workspacePath: `bellows/${USER}`,
        repo: 'Bellows-AI/bellows',
        // A board that still sent one: both names are reserved, so neither may reach a runner.
        env: { GITHUB_TOKEN: MEMBER_TOKEN, GH_TOKEN: MEMBER_TOKEN, MEMBER_VAR: 'member' },
    } as BoardJob;
    const SESSION = { id: '33333333-3333-4333-8333-333333333333', resume: false };

    it('docker carries no GitHub token and mounts no credential cache in the agent container', () => {
        const args = dockerArgs(loadDriverConfig({}), runnerJob, SESSION, { envFile: '/tmp/agent.env' });
        expect(args).not.toContain('--tmpfs');
        expect(args.join(' ')).not.toContain('/run/factory-credentials');
        expect(args.join(' ')).not.toContain(MEMBER_TOKEN);
        expect(envFileBody(runnerJob, loadDriverConfig({}))).not.toMatch(/^(GITHUB_TOKEN|GH_TOKEN)=/m);
    });

    it('kubernetes carries no GitHub token and no credential cache volume or mount', () => {
        const spec = runnerJobSpec(loadDriverConfig({ EXECUTOR: 'kubernetes' }), runnerJob, SESSION).spec.template.spec;
        expect(spec.volumes.map((volume) => volume.name)).not.toContain('credential-cache');
        expect(JSON.stringify(spec)).not.toContain('/run/factory-credentials');
        expect(JSON.stringify(spec)).not.toContain(MEMBER_TOKEN);
        expect(runnerClaimEnv(runnerJob)).toEqual({ MEMBER_VAR: 'member' });
    });

    it('the driver exports no credential cache constant', () => {
        expect(Object.keys(claim)).not.toContain('CREDENTIAL_CACHE_DIR');
        expect(Object.keys(claim)).not.toContain('CREDENTIAL_CACHE_SIZE');
    });

    it('the docs name no credential cache', () => {
        const docs = readFileSync(join(ROOT, 'docs/connections.md'), 'utf8');
        expect(docs).not.toContain('CREDENTIAL_CACHE_DIR');
        expect(docs).not.toContain('/run/factory-credentials');
        expect(readFileSync(join(ROOT, 'site/self-host/security.mdx'), 'utf8')).not.toContain('token cache');
    });
});

describe('the stated limit of a gate environment’s token', () => {
    it('is in docs/connections.md: no GitHub token in a gate env, gh through the relay with the gateway pair, git through the gateway', () => {
        const docs = readFileSync(join(ROOT, 'docs/connections.md'), 'utf8').replace(/\s+/g, ' ');
        expect(docs).toContain(
            "A gate gets no `GITHUB_TOKEN`/`GH_TOKEN` in its env: gh runs through the relay with the attempt's gateway pair, git goes through the gateway with the attempt's gateway token in the request env (`GIT_CONFIG_*`), and a gate script reading `$GITHUB_TOKEN` itself gets nothing."
        );
        expect(docs).toContain(
            'A gate asks through its mailbox, answered only while its step runs under the live lease; an unanswered ask is no verdict, never an empty token.'
        );
    });
});
