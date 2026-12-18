import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

describe('the connection docs', () => {
    it('says the gateway holds the Jira token and narrows a task to the bound site', () => {
        for (const page of ['docs/connections.md', 'docs/jira-app-runbook.md', 'site/self-host/jira-app.mdx']) {
            expect(read(page), page).toMatch(/only the gateway holds/i);
        }
        expect(read('site/self-host/security.mdx')).toContain('credential gateway');
        for (const page of ['docs/connections.md', 'docs/api.md', 'site/self-host/security.mdx']) {
            expect(read(page), page).not.toMatch(/asks the broker|By brokered call/);
        }
    });
});
