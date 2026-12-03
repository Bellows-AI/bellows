import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The factory-fix skill ships as a Claude Code plugin from docker/skills/factory-fix: SKILL.md is
 * the Bellows-task playbook, local.md adds the developer-machine flow, and this repository's own
 * fix rules live in an overlay file the skill reads when it exists.
 */

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const FACTORY_FIX = join(fileURLToPath(import.meta.url), '..', '..', '..', 'docker', 'skills', 'factory-fix');
const files = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string): void => {
        for (const entry of readdirSync(dir)) {
            const path = join(dir, entry);
            if (statSync(path).isDirectory()) walk(path);
            else out.push(path);
        }
    };
    walk(FACTORY_FIX);
    return out;
};

describe('the factory-fix skill', () => {
    it('routes a developer machine to local.md and keeps a Bellows task on the task branch', () => {
        const skill = read('docker/skills/factory-fix/SKILL.md');
        expect(skill).toContain('`command -v factory-gate`');
        expect(skill).toContain('${CLAUDE_PLUGIN_ROOT}/factory-fix/local.md');
        expect(skill).toContain('/usr/local/share/factory-skills/factory-fix/local.md');
        expect(skill).toContain('Stay on the task branch the checkout is on');
    });

    it('names the agents for a claude-run task', () => {
        const skill = read('docker/skills/factory-fix/SKILL.md');
        expect(skill).toContain('`subagent_type: fix-planner`');
        expect(skill).toContain('`subagent_type: reviewer`');
        expect(skill).toContain('On opencode, skip this.');
        expect(skill).toContain('`reviewer` when listed');
    });

    it('keeps worktrees, heavy.sh and cleanup.sh out of the cloud path', () => {
        const skill = read('docker/skills/factory-fix/SKILL.md');
        expect(skill).not.toMatch(/(?<!never `)git worktree add|cp -cR/);
        for (const line of skill.split('\n')) {
            if (line.includes('heavy.sh') || line.includes('cleanup.sh')) expect(line).toContain('LOCAL');
        }
    });

    it('ships no command specific to one repository', () => {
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
            const text = readFileSync(file, 'utf8').toLowerCase();
            for (const token of banned) expect(text, `${file}: ${token}`).not.toContain(token);
        }
    });

    it("keeps this repository's fix rules in its overlay", () => {
        const overlay = read('.claude/factory-fix.md');
        expect(overlay).toContain('npm run build -w core');
        expect(overlay).toContain('sh HEAVY --exclusive');
        expect(overlay).toContain('npm run test:jobs -- --changed origin/main');
        expect(overlay).toContain('A failed lane is not rerun to find its cause');
        expect(read('docker/skills/factory-fix/SKILL.md')).toContain('`<repo root>/.claude/factory-fix.md`');
    });

    it('the marketplace serves factory-fix from docker/skills with its three agents', () => {
        const marketplace = JSON.parse(read('.claude-plugin/marketplace.json'));
        const entry = marketplace.plugins.find((plugin: { name: string }) => plugin.name === 'factory-fix');
        expect(entry.source).toEqual('./docker/skills');
        expect(entry.strict).toEqual(false);
        expect(entry.skills).toEqual(['./factory-fix']);
        expect(entry.agents).toEqual([
            './factory-fix/agents/fix-planner.md',
            './factory-fix/agents/implementer.md',
            './factory-fix/agents/reviewer.md',
        ]);
        for (const p of [...entry.skills, ...entry.agents]) {
            expect(existsSync(new URL(`../../docker/skills/${p.slice(2)}`, import.meta.url))).toBe(true);
        }
    });

    it('this repository enables factory-fix from its own marketplace', () => {
        const settings = JSON.parse(read('.claude/settings.json'));
        expect(settings.extraKnownMarketplaces['bellows-ai'].source).toEqual({
            source: 'github',
            repo: 'Bellows-AI/bellows',
        });
        expect(settings.enabledPlugins['factory-fix@bellows-ai']).toEqual(true);
    });
});
