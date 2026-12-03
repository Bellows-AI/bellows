import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The dev-toolkit plugin (plugins/dev-toolkit) is the environment-agnostic half of the fix
 * workflow: the claude executor's factory-fix skill wraps it, and both runner images bake it at
 * /usr/local/share/bellows-toolkit. The plugin names no Bellows platform surface and no single
 * repository's commands, resolves every path it names, and this repository enables it from its own
 * marketplace with its fix rules in the overlay the core reads.
 */

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const PLUGIN_DIR = join(ROOT, 'plugins', 'dev-toolkit');
const PLUGIN = 'plugins/dev-toolkit';
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
const files = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string): void => {
        for (const entry of readdirSync(dir)) {
            const path = join(dir, entry);
            if (statSync(path).isDirectory()) walk(path);
            else out.push(path);
        }
    };
    walk(PLUGIN_DIR);
    return out;
};
const rel = (file: string): string => file.slice(PLUGIN_DIR.length + 1);

describe('the dev-toolkit plugin', () => {
    it('the marketplace serves dev-toolkit from plugins/dev-toolkit and has no factory-fix entry', () => {
        const marketplace = JSON.parse(read('.claude-plugin/marketplace.json'));
        const entry = marketplace.plugins.find((plugin: { name: string }) => plugin.name === 'dev-toolkit');
        expect(entry.source).toEqual('./plugins/dev-toolkit');
        // The plugin manifest exists, so the marketplace default (strict) applies: no `strict: false`.
        expect(entry.strict).toBeUndefined();
        expect(marketplace.plugins.some((plugin: { name: string }) => plugin.name === 'factory-fix')).toBe(false);
    });

    it('the plugin manifest names dev-toolkit and ships fix with its three agents', () => {
        const manifest = JSON.parse(read(`${PLUGIN}/.claude-plugin/plugin.json`));
        expect(manifest.name).toEqual('dev-toolkit');
        expect(read(`${PLUGIN}/skills/fix/SKILL.md`).startsWith('---\nname: fix\n')).toBe(true);
        for (const agent of ['fix-planner', 'implementer', 'reviewer']) {
            expect(read(`${PLUGIN}/agents/${agent}.md`).startsWith(`---\nname: ${agent}\n`)).toBe(true);
        }
    });

    it('this repository enables dev-toolkit from its own marketplace', () => {
        const settings = JSON.parse(read('.claude/settings.json'));
        expect(settings.extraKnownMarketplaces['bellows-ai'].source).toEqual({
            source: 'github',
            repo: 'Bellows-AI/bellows',
        });
        expect(settings.enabledPlugins['dev-toolkit@bellows-ai']).toEqual(true);
        expect(settings.enabledPlugins['factory-fix@bellows-ai']).toBeUndefined();
    });

    it('names no Bellows platform surface anywhere in the plugin', () => {
        const skillDirs = readdirSync(join(ROOT, 'docker', 'skills'));
        const banned: Array<[RegExp, string]> = [
            [/factory-gate/i, 'factory-gate'],
            [/factory-exec/i, 'factory-exec'],
            [/factory-control/i, 'factory-control'],
            ...skillDirs.map((dir) => [new RegExp(dir.replaceAll('-', '\\-'), 'i'), dir] as [RegExp, string]),
            [/\/usr\/local\/share\//i, '/usr/local/share/'],
            [/\bthe (?:driver|board)\b/i, 'the driver / the board'],
            [/\.bellows\.yaml/i, '.bellows.yaml'],
            [/~\/\.claude\/skills/i, '~/.claude/skills/'],
            [/\$home\/\.claude\/skills/i, '$HOME/.claude/skills'],
            [/build -w core/i, 'build -w core'],
            [/test:jobs/i, 'test:jobs'],
            [/test:k8s/i, 'test:k8s'],
            [/test:changed/i, 'test:changed'],
            [/verify:ui/i, 'verify:ui'],
            [/lint:changed/i, 'lint:changed'],
            [/vitest\.spawn/i, 'vitest.spawn'],
            [/@factory-ai/i, '@factory-ai'],
            [/\.claude\/skills\/fix/i, '.claude/skills/fix'],
            [/review bots/i, 'review bots'],
            [/make runners/i, 'make runners'],
        ];
        for (const file of files()) {
            const text = readFileSync(file, 'utf8');
            for (const [pattern, token] of banned) expect(text, `${rel(file)}: ${token}`).not.toMatch(pattern);
        }
    });

    it('the fix core and the agents ship no command specific to one repository', () => {
        const banned = [
            'build -w core',
            'test:jobs',
            'test:k8s',
            'verify:ui',
            'lint:changed',
            'npm test',
            'npm run',
            'npx vitest',
            'vitest.spawn',
            'biome',
            '@factory-ai',
            'review bots',
            '.claude/skills/fix',
        ];
        for (const file of files()) {
            const under = rel(file);
            if (!under.startsWith('skills/fix/') && !under.startsWith('agents/')) continue;
            const text = readFileSync(file, 'utf8').toLowerCase();
            for (const token of banned) expect(text, `${under}: ${token}`).not.toContain(token);
        }
    });

    it('the pr-land core reproduces checks with the repository\'s own commands and names no factory- tool', () => {
        const core = read(`${PLUGIN}/skills/pr-land/SKILL.md`);
        expect(core.startsWith('---\nname: pr-land\n')).toBe(true);
        // The helper ships inside the plugin, reached through its root, never a baked path.
        expect(core).toContain('${CLAUDE_PLUGIN_ROOT}/skills/pr-land/pr-status.sh');
        expect(core).not.toContain('/usr/local/share/');
        // A red check is reproduced with the repository's own commands, where the fix core reads
        // them from; the platform's gates stay the wrapper's business.
        expect(core).toContain('from the overlay, else AGENTS.md / CLAUDE.md');
        expect(core).not.toMatch(/factory-/);
    });

    it('github-review-fix runs baseline before it fans out the fix agents', () => {
        const skill = read(`${PLUGIN}/skills/github-review-fix/SKILL.md`);
        const baseline = skill.indexOf('pr-review-gate.sh" baseline');
        // The baseline must sit inside step 5, ahead of the `Agent` calls it precedes: without it
        // `ship` refuses ("no baseline for this run") and a literal reading of the skill dead-ends.
        expect(baseline).toBeGreaterThan(-1);
        expect(skill.indexOf('One `Agent` call')).toBeGreaterThan(baseline);
    });

    it('resolves every ${CLAUDE_PLUGIN_ROOT} path to a file the plugin ships', () => {
        for (const file of files()) {
            const text = readFileSync(file, 'utf8');
            for (const match of text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([A-Za-z0-9_./-]+)/g)) {
                const path = match[1]!;
                expect(existsSync(join(PLUGIN_DIR, path)), `${rel(file)}: ${path}`).toBe(true);
            }
        }
    });

    it("keeps this repository's fix rules in its overlay", () => {
        const overlay = read('.claude/dev-toolkit.md');
        expect(overlay).toContain('npm run build -w core');
        expect(overlay).toContain('sh HEAVY --exclusive');
        expect(overlay).toContain('npm run test:jobs -- --changed origin/main');
        expect(overlay).toContain('A failed lane is not rerun to find its cause');
        expect(read(`${PLUGIN}/skills/fix/practice.md`)).toContain('`<repo root>/.claude/dev-toolkit.md`');
        expect(existsSync(join(ROOT, '.claude', 'factory-fix.md'))).toBe(false);
    });
});
