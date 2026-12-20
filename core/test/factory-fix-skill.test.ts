import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The factory-fix skill is the Bellows-task wrapper: it routes a task to the dt plugin's
 * fix practice, swaps the platform pieces in — the gates, the ticket helpers, the task branch,
 * publishing — and keeps the playbook's discipline pins honest. The plugin itself is pinned by
 * core/test/dev-toolkit-plugin.test.ts.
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

const section = (text: string, heading: string): string => {
    const start = text.indexOf(heading);
    expect(start, heading).toBeGreaterThanOrEqual(0);
    const next = text.indexOf('\n## ', start + heading.length);
    return text.slice(start, next === -1 ? undefined : next);
};
const flat = (text: string): string => text.replace(/\s+/g, ' ');
const NOT_REASONS = ['"The diff is small"', '"the task said work directly"'];
const REASONS = ['no reviewer', 'review failed'];

describe('the factory-fix skill', () => {
    it('requires a review round, or a stated reason, before publishing', () => {
        const skill = read('docker/skills/factory-fix/SKILL.md');
        const bold = '**Review is the one step that does not skip.**';
        const publish = flat(section(skill, '## Step 5.13'));
        const done = flat(section(skill, '## Step 8'));
        expect(flat(skill)).toContain(bold);
        expect(publish).toContain('`## Review` section');
        expect(done).toContain('the Review section');
        for (const text of [flat(skill), done]) {
            for (const phrase of NOT_REASONS) expect(text, phrase).toContain(phrase);
        }
        expect(flat(skill)).toContain('## Review');
        for (const reason of REASONS) expect(flat(skill)).toContain(reason);
    });

    it('routes a Bellows task to the toolkit core and keeps it on the task branch', () => {
        const skill = read('docker/skills/factory-fix/SKILL.md');
        expect(skill).toContain('`command -v factory-gate`');
        expect(skill).toContain('/usr/local/share/bellows-toolkit/skills/fix/practice.md');
        expect(skill).toContain('reading `${CLAUDE_PLUGIN_ROOT}` as `/usr/local/share/bellows-toolkit`');
        expect(skill).toContain('infrastructure blocker');
        expect(skill).toContain('Stay on the task branch the checkout is on');
    });

    it('names each Bellows substitution', () => {
        const skill = read('docker/skills/factory-fix/SKILL.md');
        expect(skill).toContain('factory-gate');
        expect(skill).toContain('factory-jira');
        expect(skill).toContain('factory-linear');
        expect(skill).toContain('factory-control publish');
        expect(skill).toContain('`gh pr create`');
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
});

describe('the factory-spec-fix skill', () => {
    it('puts the Review section in the pull request body', () => {
        const wrapper = read('docker/skills/factory-spec-fix/SKILL.md');
        const bullet = flat(wrapper.slice(wrapper.indexOf("**Step 7's pull request**")));
        expect(bullet).toContain("the core's `## Review` section");
    });

    it('the factory-spec-fix wrapper names factory-gate and reads the toolkit core', () => {
        const wrapper = read('docker/skills/factory-spec-fix/SKILL.md');
        expect(wrapper).toContain('/usr/local/share/bellows-toolkit/skills/spec-fix/SKILL.md');
        expect(wrapper).toContain('`command -v factory-gate`');
        // Gates: one file per call, and never the unfiltered gate instead.
        expect(wrapper).toContain('factory-gate test --filter');
        expect(wrapper).toContain('one call per file');
        expect(wrapper).toContain('never becomes the unfiltered `factory-gate test`');
        // The task branch, and the board's publish.
        expect(wrapper).toContain('Stay on the task branch the checkout is on');
        expect(wrapper).toContain('never `git worktree add`');
        expect(wrapper).not.toMatch(/(?<!never `)git worktree add/);
        expect(wrapper).toContain('factory-control publish');
        expect(wrapper).toContain('`gh pr create`');
        // The board decides the task's base: the core's Base-branch override does not apply here.
        expect(wrapper).toContain('override does not apply');
        // The follow-up loop is factory-pr-land's, under the core's Step 7 constraints.
        expect(wrapper).toContain('factory-pr-land');
        expect(wrapper.replace(/\s+/g, ' ')).toContain(
            'owned files only, failing test first, Step 5 and Step 6 before every push'
        );
        // No marker anywhere → factory-fix: the routing sentence the counterpart keeps.
        expect(wrapper).toContain('use **factory-fix**');
    });
});
