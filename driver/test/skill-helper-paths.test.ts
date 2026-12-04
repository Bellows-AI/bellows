import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Issue #1006: the claude executor's CLAUDE_CONFIG_DIR is 0700 and node-owned, while the agent's
 * shell runs as the tool uid. A skill helper invoked through the config directory is EACCES
 * there, so every helper under docker/skills/ is installed at a fixed root-owned path in both
 * images and its SKILL.md names that path.
 */
const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SKILLS = join(ROOT, 'docker', 'skills');
const TOOLKIT_SRC = join(ROOT, 'plugins', 'dev-toolkit');
const FIXED_ROOT = '/usr/local/share/factory-skills';
const PRIVATE_DIRS = ['/home/node/.claude', '/home/node/.config/opencode'];
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

const helpers = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string): void => {
        for (const entry of readdirSync(dir)) {
            const path = join(dir, entry);
            if (statSync(path).isDirectory()) walk(path);
            else if (entry !== 'SKILL.md') out.push(relative(SKILLS, path));
        }
    };
    walk(SKILLS);
    return out;
};

// The dev-toolkit plugin's helper files, relative to the plugin root: they bake at
// /usr/local/share/bellows-toolkit/<helper>, so a wrapper names them by that path.
const toolkitHelpers = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string): void => {
        for (const entry of readdirSync(dir)) {
            const path = join(dir, entry);
            if (statSync(path).isDirectory()) walk(path);
            else if (entry !== 'SKILL.md') out.push(relative(TOOLKIT_SRC, path));
        }
    };
    walk(TOOLKIT_SRC);
    return out;
};

describe('skill helper scripts reach the tool uid', () => {
    it('there is at least one helper to check', () => {
        expect(helpers()).toContain('factory-jira/jira.cjs');
        expect(helpers()).toContain('factory-linear/linear.cjs');
        expect(toolkitHelpers()).toContain('skills/pr-land/pr-status.sh');
    });

    it.each(['docker/claude-executor/Dockerfile', 'docker/opencode-executor/Dockerfile'])(
        '%s installs docker/skills root-owned and world-readable outside the config directory',
        (dockerfile) => {
            const text = read(dockerfile);
            expect(text).toContain(`COPY --from=skills --chown=root:root . ${FIXED_ROOT}/\n`);
            expect(text).toContain(`RUN chmod -R u=rwX,go=rX ${FIXED_ROOT}\n`);
            for (const dir of PRIVATE_DIRS) expect(FIXED_ROOT.startsWith(dir)).toBe(false);
        }
    );

    it('every helper is referenced by its fixed path, never through the skill directory', () => {
        for (const helper of helpers()) {
            const skill = read(`docker/skills/${helper.split('/')[0]}/SKILL.md`);
            expect(skill, helper).toContain(`${FIXED_ROOT}/${helper}`);
            expect(skill, helper).not.toMatch(/<this skill directory>|next to this file/);
        }
    });

    // The dev-toolkit plugin bakes beside the built-in skills at its own root. Its helpers must
    // reach the tool uid the same way: root-owned, world-readable, outside both config homes —
    // even opencode's, which it never lists as a skill.
    const TOOLKIT_ROOT = '/usr/local/share/bellows-toolkit';

    it.each(['docker/claude-executor/Dockerfile', 'docker/opencode-executor/Dockerfile'])(
        '%s installs plugins/dev-toolkit root-owned and world-readable outside the config directory',
        (dockerfile) => {
            const text = read(dockerfile);
            expect(text).toContain(`COPY --from=toolkit --chown=root:root . ${TOOLKIT_ROOT}/\n`);
            expect(text).toContain(`RUN chmod -R u=rwX,go=rX ${TOOLKIT_ROOT}\n`);
            for (const dir of PRIVATE_DIRS) expect(TOOLKIT_ROOT.startsWith(dir)).toBe(false);
        }
    );

    it('the fix skill names its helpers under ${CLAUDE_PLUGIN_ROOT}, never the skill directory', () => {
        const skill = read('plugins/dev-toolkit/skills/fix/SKILL.md');
        for (const helper of ['scripts/heavy.sh', 'scripts/cleanup.sh', 'review-codex.md']) {
            expect(skill, helper).toContain(`\${CLAUDE_PLUGIN_ROOT}/skills/fix/${helper}`);
        }
        for (const helper of [
            'trackers/detect.sh',
            'trackers/github/fetch.sh',
            'trackers/github/followup.sh',
            'trackers/github/README.md',
            'trackers/linear/fetch.sh',
            'trackers/linear/followup.sh',
            'trackers/linear/README.md',
            'trackers/jira/fetch.sh',
            'trackers/jira/followup.sh',
            'trackers/jira/README.md',
        ]) {
            expect(skill, helper).toContain(`\${CLAUDE_PLUGIN_ROOT}/${helper}`);
        }
        expect(skill).not.toMatch(/<this skill directory>|next to this file/);
    });

    it('every toolkit helper a wrapper names is named by its baked path', () => {
        for (const helper of toolkitHelpers()) {
            const base = helper.slice(helper.lastIndexOf('/') + 1);
            for (const dir of readdirSync(SKILLS)) {
                const skill = join(SKILLS, dir, 'SKILL.md');
                if (!existsSync(skill)) continue;
                const text = readFileSync(skill, 'utf8');
                if (!text.includes(base)) continue;
                expect(text, `${dir} names ${helper}`).toContain(`${TOOLKIT_ROOT}/${helper}`);
            }
        }
    });
});
