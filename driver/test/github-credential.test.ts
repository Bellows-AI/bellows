import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { envFileBody, CREDENTIAL_CACHE_DIR, runnerClaimEnv, TOOL_UID } from '../src/claim.js';
import { loadDriverConfig } from '../src/config.js';
import { dockerArgs } from '../src/docker/docker.js';
import { runnerJobSpec } from '../src/k8s/k8s-podspec.js';
import { AGENT_CONTAINER } from '../src/supervisor-contract.js';
import { REPO_ROOT as ROOT } from './fixtures/repo-files.js';

const broker = createRequire(import.meta.url)(join(ROOT, 'docker/executor-common/credential-broker.cjs')) as {
    CACHE_DIR: string;
};

const JOB = '11111111-1111-4111-8111-111111111111';
const LEASE = '22222222-2222-4222-8222-222222222222';

const run = promisify(execFile);

describe('the gh wrapper in both images', () => {
    const IMAGES = ['docker/claude-executor', 'docker/opencode-executor'];
    const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

    it('ships no GitHub token helper in either image', () => {
        const require = createRequire(import.meta.url);
        const files = [...IMAGES.map((dir) => `${dir}/Dockerfile`), ...IMAGES.map((dir) => `${dir}/entrypoint.sh`)];
        for (const file of files) expect(read(file), file).not.toContain('github-credential');
        for (const dir of IMAGES) {
            expect(read(`${dir}/entrypoint.sh`), dir).not.toContain('GITHUB_CREDENTIAL');
            expect(read(`${dir}/entrypoint.sh`), dir).not.toContain('node "$1" clear');
        }
        expect(existsSync(join(ROOT, 'docker/executor-common/github-credential.cjs'))).toBe(false);
        const library = require(join(ROOT, 'docker/executor-common/credential-broker.cjs')) as Record<string, unknown>;
        expect(library).not.toHaveProperty('clear');
        expect(library).not.toHaveProperty('revoke');
        expect(library).not.toHaveProperty('REVOKE_DEADLINE_MS');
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
        expect(dockerfile).toMatch(
            /^COPY --from=common credential-broker\.cjs \/usr\/local\/bin\/credential-broker\.cjs$/m
        );
        expect(dockerfile).toMatch(/chmod 0755 [^\n]*\/usr\/local\/bin\/credential-broker\.cjs/);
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

    it('needs no write to anything but the cache directory it is given', () => {
        // The cache path is a constant, never an env name a member could point at a shared volume.
        const source = read('docker/executor-common/credential-broker.cjs');
        expect(source).toContain("const CACHE_DIR = '/run/factory-credentials';");
        expect(source).not.toMatch(/process\.env\.[A-Z_]*DIR/);
    });
});

describe('the token cache and the runner env, on both executors', () => {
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

    it("caches where the image's helper writes", () => {
        expect(CREDENTIAL_CACHE_DIR).toBe(broker.CACHE_DIR);
    });

    it('docker mounts a 0700 memory tmpfs over the cache in the agent container', () => {
        const args = dockerArgs(loadDriverConfig({}), runnerJob, SESSION, { envFile: '/tmp/agent.env' });
        const at = args.indexOf('--tmpfs');
        // The tool uid's: git and gh run as it.
        expect(args[at + 1]).toBe(`${CREDENTIAL_CACHE_DIR}:rw,noexec,nosuid,size=1m,mode=0700,uid=${TOOL_UID}`);
        expect(args.join(' ')).not.toContain(MEMBER_TOKEN);
        expect(envFileBody(runnerJob, loadDriverConfig({}))).not.toMatch(/^(GITHUB_TOKEN|GH_TOKEN)=/m);
    });

    it('kubernetes mounts a Memory emptyDir over the cache in the agent container alone', () => {
        const spec = runnerJobSpec(loadDriverConfig({ EXECUTOR: 'kubernetes' }), runnerJob, SESSION).spec.template.spec;
        expect(spec.volumes).toContainEqual({
            name: 'credential-cache',
            emptyDir: { medium: 'Memory', sizeLimit: '1Mi' },
        });
        const mounting = spec.containers
            .filter((c) => c.volumeMounts.some((m) => m.mountPath === CREDENTIAL_CACHE_DIR))
            .map((c) => c.name);
        expect(mounting).toEqual([AGENT_CONTAINER]);
        // No GitHub value rides the pod spec or the Secret's claim half.
        expect(JSON.stringify(spec)).not.toContain(MEMBER_TOKEN);
        expect(runnerClaimEnv(runnerJob)).toEqual({ MEMBER_VAR: 'member' });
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
