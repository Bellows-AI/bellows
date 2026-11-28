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
function merge(settings: object, env: Record<string, string>, member?: object): { env?: Record<string, string> } {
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
    return JSON.parse(readFileSync(file, 'utf8')) as { env?: Record<string, string> };
}

describe('the claude-executor settings merge', () => {
    it('drops a stale key an earlier run left, when the claim env carries that name', () => {
        const merged = merge(
            { env: { ANTHROPIC_API_KEY: 'sk-stale', KEPT: 'literal' } },
            { ANTHROPIC_API_KEY: 'sk-now' },
            {
                model: 'm',
            }
        );
        expect(merged.env).toEqual({ KEPT: 'literal' });
    });

    it('drops it for a deliberate blank too, so an empty claim value is not outranked', () => {
        const merged = merge({ env: { ANTHROPIC_API_KEY: 'sk-stale' } }, { ANTHROPIC_API_KEY: '' }, { model: 'm' });
        expect(merged.env).toEqual({});
    });

    it('runs with no member config at all: a later run with an empty config still drops the stale key', () => {
        const merged = merge({ env: { ANTHROPIC_AUTH_TOKEN: 'tok-stale' } }, { ANTHROPIC_AUTH_TOKEN: 'tok-now' });
        expect(merged.env).toEqual({});
    });

    it('keeps a value this run’s own config sets, even beside the same name in the container env', () => {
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
