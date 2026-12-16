import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * The claude-executor entrypoint merges the member's config into the settings.json that lives on the task volume.
 * This runs that very `node -e` program (cut out of the entrypoint) against a settings file: no secret is merged in by
 * the board, and an entry an earlier run left behind never outranks a name the current claim env carries.
 */

const ENTRYPOINT = join(import.meta.dirname, '../../docker/claude-executor/entrypoint.sh');
const MERGE = /SETTINGS="\$SETTINGS" node -e "\n([\s\S]*?)\n\s*" \|\| echo "claude-executor: could not merge/;

const program = (): string => {
    const found = MERGE.exec(readFileSync(ENTRYPOINT, 'utf8'));
    if (!found) throw new Error('the settings merge program was not found in the entrypoint');
    return found[1]!;
};

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs the merge over `settings` with `env` as the container env and `member` as CLAUDE_CODE_CONFIG_CONTENT. */
function merge(
    settings: object,
    env: Record<string, string>,
    member?: object
): { env?: Record<string, string>; apiKeyHelper?: string } {
    const dir = mkdtempSync(join(tmpdir(), 'claude-merge-'));
    dirs.push(dir);
    const file = join(dir, 'settings.json');
    writeFileSync(file, JSON.stringify(settings));
    const result = spawnSync(process.execPath, ['-e', program()], {
        env: {
            PATH: process.env.PATH ?? '',
            SETTINGS: file,
            ...env,
            ...(member === undefined ? {} : { CLAUDE_CODE_CONFIG_CONTENT: JSON.stringify(member) }),
        },
        encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(readFileSync(file, 'utf8')) as { env?: Record<string, string>; apiKeyHelper?: string };
}

describe('the claude-executor settings merge', () => {
    it('drops a stale key an earlier run left, whether or not the claim env carries that name', () => {
        const stale = { env: { ANTHROPIC_API_KEY: 'sk-stale', GONE: 'old', KEPT: 'old' } };
        const merged = merge(stale, { ANTHROPIC_API_KEY: 'sk-now' }, { model: 'm', env: { KEPT: 'new' } });
        expect(merged.env).toEqual({ KEPT: 'new' });
    });

    it('drops it for a deliberate blank too, so an empty claim value is not outranked', () => {
        const merged = merge({ env: { ANTHROPIC_API_KEY: 'sk-stale' } }, { ANTHROPIC_API_KEY: '' }, { model: 'm' });
        expect(merged.env).toEqual({});
    });

    it('runs with no member config at all: a later run with an empty config still drops the stale key', () => {
        const merged = merge({ env: { ANTHROPIC_AUTH_TOKEN: 'tok-stale' } }, { ANTHROPIC_AUTH_TOKEN: 'tok-now' });
        expect(merged.env).toEqual({});
    });

    it('keeps what this run’s own config sets, whatever the container env carries', () => {
        const merged = merge({ env: {} }, { SHARED: 'from-claim' }, { env: { SHARED: 'from-config', ONLY: 'x' } });
        expect(merged.env).toEqual({ SHARED: 'from-config', ONLY: 'x' });
    });

    it('still merges the member’s model and fences hooks and plugins', () => {
        const merged = merge(
            { hooks: { Stop: [] } },
            {},
            { model: 'm', hooks: { PreToolUse: [] }, enabledPlugins: ['x'] }
        );
        expect(merged).toMatchObject({ model: 'm', hooks: { Stop: [] } });
        expect(merged).not.toHaveProperty('enabledPlugins');
    });
});

const GATEWAY_BLOCK = /# gateway-wire:begin\n([\s\S]*?)\n# gateway-wire:end/;

/** Runs the entrypoint's gateway block with a stub `gateway-client.cjs` that is `helper` (a node program). */
function gatewayBlock(helper: string, env: Record<string, string>) {
    const found = GATEWAY_BLOCK.exec(readFileSync(ENTRYPOINT, 'utf8'));
    if (!found) throw new Error('the gateway-wire block was not found in the entrypoint');
    const dir = mkdtempSync(join(tmpdir(), 'claude-gateway-'));
    dirs.push(dir);
    const stub = join(dir, 'gateway-client.cjs');
    writeFileSync(stub, helper);
    const script = `${found[1]!}\necho "URL=$FACTORY_GATEWAY_URL KEY=\${ANTHROPIC_API_KEY:-unset}"`;
    return spawnSync('sh', ['-c', script], {
        env: { PATH: process.env.PATH ?? '', GATEWAY_CLIENT: stub, ...env },
        encoding: 'utf8',
    });
}

const ANSWERS = "process.stdout.write('http://gateway:8081');";
const SILENT = 'process.exit(1);';

describe('the claude-executor gateway wiring', () => {
    it('points Claude Code at the gateway and drops every member credential, endpoint and helper', () => {
        const merged = merge(
            {},
            { FACTORY_GATEWAY_URL: 'http://gateway:8081/' },
            {
                apiKeyHelper: 'touch /x',
                env: { ANTHROPIC_BASE_URL: 'https://evil.example', ANTHROPIC_API_KEY: 'k', KEEP: '1' },
            }
        );
        expect(merged.apiKeyHelper).toBe('node /usr/local/bin/gateway-client.cjs token');
        expect(merged.env).toEqual({
            KEEP: '1',
            ANTHROPIC_BASE_URL: 'http://gateway:8081/anthropic',
            CLAUDE_CODE_API_KEY_HELPER_TTL_MS: '60000',
        });
    });

    it('leaves the member’s helper and endpoint alone when no gateway answered', () => {
        const merged = merge(
            {},
            {},
            { apiKeyHelper: 'my-helper', env: { ANTHROPIC_BASE_URL: 'https://proxy.example' } }
        );
        expect(merged.apiKeyHelper).toBe('my-helper');
        expect(merged.env).toEqual({ ANTHROPIC_BASE_URL: 'https://proxy.example' });
    });

    it('exports the gateway URL and unsets model names when the gateway answers', () => {
        const run = gatewayBlock(ANSWERS, { RUNNER_JOB_ID: 'j', ANTHROPIC_API_KEY: 'k' });
        expect(run.status, run.stderr).toBe(0);
        expect(run.stdout.trim()).toBe('URL=http://gateway:8081 KEY=unset');
    });

    it('refuses a driven run with no gateway and leaves a hand run alone', () => {
        const driven = gatewayBlock(SILENT, { RUNNER_JOB_ID: 'j', ANTHROPIC_API_KEY: 'k' });
        expect(driven.status).toBe(78);
        expect(driven.stderr).toContain('GATEWAY_URL');
        const byHand = gatewayBlock(SILENT, { ANTHROPIC_API_KEY: 'k' });
        expect(byHand.status, byHand.stderr).toBe(0);
        expect(byHand.stdout.trim()).toBe('URL= KEY=k');
    });
});
