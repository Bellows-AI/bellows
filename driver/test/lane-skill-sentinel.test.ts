import { describe, expect, it } from 'vitest';
import { readRepoFile } from './fixtures/repo-files.js';

/*
 * The pinned-skills lane tells the scripted model the factory-fix built-in was offered by looking for
 * PS_FIX_DESC in what the CLI sends — a verbatim substring of that skill's description. The
 * description was rewritten once and the lane's "offered" checks failed on the stale text, so this
 * pin fails the moment the sentinel and the description drift apart again.
 */
describe('the pinned-skills lane sentinel for the factory-fix built-in', () => {
    it('occurs in the description the factory-fix skill offers the model', () => {
        const line = readRepoFile('scripts/lanes/jobs/pinned-skills.sh')
            .split('\n')
            .find((l) => l.startsWith('PS_FIX_DESC='));
        expect(line, 'PS_FIX_DESC is defined in scripts/lanes/jobs/pinned-skills.sh').toBeDefined();
        const quoted = (line ?? '').slice('PS_FIX_DESC='.length);
        const value = quoted.match(/^(?:'(.*)'|"(.*)")$/);
        expect(value, `PS_FIX_DESC is a quoted literal, got: ${quoted}`).not.toBeNull();
        const description = readRepoFile('docker/skills/factory-fix/SKILL.md')
            .split('\n')
            .find((l) => l.startsWith('description:'));
        expect(description, 'a description: line in docker/skills/factory-fix/SKILL.md').toBeDefined();
        expect(description).toContain(value?.[1] ?? value?.[2]);
    });
});
