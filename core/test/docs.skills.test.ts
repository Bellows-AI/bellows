import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The workspace-over-repo skill rule in docs/skills.md: a pinned workspace skill the checkout also holds is listed once,
 * and the one residual race is a stated limit. Whitespace-sensitive: each pin is one sentence of the doc.
 */

const doc = readFileSync(new URL('../../docs/skills.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');

describe('the pinned workspace skill rule', () => {
    it('states the one-copy invariant and the narrowed opencode limit', () => {
        expect(doc).toContain(
            'A pinned workspace skill the checkout also holds is listed once, the workspace copy, on both CLIs'
        );
        expect(doc).toContain(
            "Stated limit: on opencode, a same-name skill under the checkout's `.opencode/skill` or `.opencode/skills` still races the workspace copy, with no warning."
        );
    });

    it('no longer states the retired claude and opencode limits', () => {
        expect(doc).not.toContain('it ranks below the repo');
        expect(doc).not.toContain('is a race that load decides');
    });
});

/**
 * The pinned-skills lane offers a built-in to the model and looks for its description in the request. A sentinel that no
 * longer prefixes the skill's description fails the lane on both CLIs for a reason that has nothing to do with delivery,
 * so the two are pinned together.
 */
describe('the pinned-skills lane’s built-in sentinels', () => {
    const lane = readFileSync(new URL('../../scripts/lanes/jobs/pinned-skills.sh', import.meta.url), 'utf8');
    const descriptionOf = (skill: string): string => {
        const text = readFileSync(new URL(`../../docker/skills/${skill}/SKILL.md`, import.meta.url), 'utf8');
        return /^description: (.*)$/m.exec(text)?.[1] ?? '';
    };
    const sentinel = (name: string): string => new RegExp(`^${name}='([^']*)'`, 'm').exec(lane)?.[1] ?? '';

    it.each([
        ['PS_FIX_DESC', 'factory-fix'],
        ['PS_JIRA_DESC', 'factory-jira'],
    ])('%s occurs in the description of %s, and holds no comma', (name, skill) => {
        expect(sentinel(name)).not.toBe('');
        expect(descriptionOf(skill)).toContain(sentinel(name));
        expect(sentinel(name)).not.toContain(',');
    });
});

describe('the antislop skill', () => {
    const at = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
    const SKILL = '.claude/skills/antislop/SKILL.md';

    it('is required wherever a UI change starts or is reviewed', () => {
        for (const path of [
            'AGENTS.md',
            'docs/design-system.md',
            '.claude/skills/ui-fix/SKILL.md',
            '.claude/skills/ui-verify/SKILL.md',
        ]) {
            expect(at(path), path).toContain(SKILL);
        }
        expect(at('AGENTS.md')).toContain('**Every UI change follows the `antislop` skill**');
    });

    it('keeps its ten checks, numbered', () => {
        const rows = at(SKILL).match(/^\| \d+ \| /gm) ?? [];
        expect(rows).toEqual(Array.from({ length: 10 }, (_, i) => `| ${i + 1} | `));
    });
});
