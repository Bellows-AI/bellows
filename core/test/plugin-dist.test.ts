import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * scripts/plugin-dist.sh builds the `bellows-ai` marketplace that Bellows-AI/dev-toolkit serves:
 * every plugins/<dir> with a manifest, the release version stamped in, the marketplace entries read
 * from the manifests. The source tree carries no marketplace of its own and no version.
 */

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'plugin-dist.sh');
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const dist = (...args: string[]) => spawnSync('sh', [SCRIPT, ...args], { encoding: 'utf8' });
const fresh = (): string => join(mkdtempSync(join(tmpdir(), 'plugin-dist-')), 'out');
const pluginDirs = readdirSync(join(ROOT, 'plugins')).filter((dir) =>
    existsSync(join(ROOT, 'plugins', dir, '.claude-plugin', 'plugin.json'))
);

describe('plugin-dist.sh', () => {
    it('builds a marketplace of every plugin at the given version', () => {
        const out = fresh();
        const run = dist(out, '1.2.3');
        expect(run.status, run.stderr).toBe(0);

        const marketplace = json(join(out, '.claude-plugin', 'marketplace.json'));
        expect(marketplace.name).toBe('bellows-ai');
        expect(marketplace.plugins.map((entry: { source: string }) => entry.source).sort()).toEqual(
            pluginDirs.map((dir) => `./plugins/${dir}`).sort()
        );
        for (const entry of marketplace.plugins) {
            const manifest = json(join(out, entry.source, '.claude-plugin', 'plugin.json'));
            expect(manifest.version, entry.name).toBe('1.2.3');
            expect(entry, entry.name).toEqual({
                name: manifest.name,
                source: entry.source,
                description: manifest.description,
                version: '1.2.3',
            });
        }
        const dt = marketplace.plugins.find((entry: { name: string }) => entry.name === 'dt');
        expect(dt.source).toBe('./plugins/dev-toolkit');
        // The plugin manifest exists, so the marketplace default (strict) applies: no `strict: false`.
        expect(dt.strict).toBeUndefined();
        expect(existsSync(join(out, 'plugins', 'dev-toolkit', 'skills', 'fix', 'SKILL.md'))).toBe(true);
        expect(readFileSync(join(out, 'README.md'), 'utf8')).toBe(
            readFileSync(join(ROOT, 'plugins', 'README.md'), 'utf8')
        );
    });

    it('leaves the source manifests at 0.0.0', () => {
        dist(fresh(), '1.2.3');
        for (const dir of pluginDirs) {
            expect(json(join(ROOT, 'plugins', dir, '.claude-plugin', 'plugin.json')).version, dir).toBe('0.0.0');
        }
    });

    it('refuses an rc or malformed version, an existing out dir, and a wrong argument count', () => {
        for (const version of ['1.2.3-rc', 'v1.2.3', '1.2', '']) {
            const run = dist(fresh(), version);
            expect(run.status, version).toBe(2);
            expect(run.stderr).toContain('version must be X.Y.Z');
        }
        const out = fresh();
        expect(dist(out, '1.2.3').status).toBe(0);
        const again = dist(out, '1.2.3');
        expect(again.status).toBe(2);
        expect(again.stderr).toContain('already exists');
        expect(dist(fresh()).status).toBe(2);
    });

    // The README is the marketplace's front page: it lists every plugin, skill and agent under every
    // name a harness calls it by, and the installer for the harnesses that are not Claude Code.
    it('the marketplace README names every plugin, skill and agent', () => {
        const readme = readFileSync(join(ROOT, 'plugins', 'README.md'), 'utf8');
        for (const dir of pluginDirs) {
            const name = JSON.parse(
                readFileSync(join(ROOT, 'plugins', dir, '.claude-plugin', 'plugin.json'), 'utf8')
            ).name;
            expect(readme, name).toContain(`| \`${name}\` |`);
        }
        const toolkit = join(ROOT, 'plugins', 'dev-toolkit');
        for (const skill of readdirSync(join(toolkit, 'skills'))) {
            expect(readme, skill).toContain(`/dt:${skill}`);
            expect(readme, skill).toContain(`\`dt-${skill}\``);
            expect(readme, skill).toContain(`### \`${skill}\``);
        }
        for (const agent of readdirSync(join(toolkit, 'agents'))) {
            expect(readme, agent).toContain(`| \`${agent.replace(/\.md$/, '')}\` |`);
        }
        expect(readme).toContain('install.sh --harness opencode');
    });

    it('this repository serves no marketplace of its own', () => {
        expect(existsSync(join(ROOT, '.claude-plugin', 'marketplace.json'))).toBe(false);
    });
});
