import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { heldThread, LOCAL_AUTHOR, requirement, routeThread, type ThreadUser } from './fixtures/threads.js';
import { useTheme, watchConsole } from './page-health.js';
import { THEMES } from './screenshot-matrix.js';

/**
 * The Connect block on a task an agent's bot runs, as the open board's admin (the local caller): the bot cannot sign
 * in, so the admin picks a connection lent to it or continues without. The agent routes and the thread are faked at
 * the browser boundary; the rules' real answers are server/test-db/agent-bot-requirements.test.ts's.
 */

const SHOTS = 'artifacts/ui';
const AT = '2026-12-01T00:00:00.000Z';
const BOT: ThreadUser = {
    id: 'bbbbbbbb-0000-4000-8000-000000000001',
    login: 'agent:triage',
    name: 'Triage',
    avatarUrl: null,
};
const THREAD = heldThread(requirement()).map((job) => ({
    ...job,
    author: LOCAL_AUTHOR,
    executionUser: BOT,
    agent: { id: 'a1', name: 'Triage', invocationId: null, source: null, sourceRef: null, replyTarget: null },
}));
const TASK_ID = THREAD[0]!.id;

const board = async (page: Page): Promise<{ posted: { url: string; body: unknown }[] }> => {
    const posted: { url: string; body: unknown }[] = [];
    await routeThread(page, THREAD);
    await page.route('**/api/agents/a1/connections', (route) =>
        route.fulfill({
            json: {
                connections: [
                    {
                        connectionId: 'dddddddd-0000-4000-8000-000000000001',
                        provider: 'jira',
                        site: 'one.example.test',
                        status: 'active',
                        ownerLogin: 'admin',
                        delegatedByLogin: 'admin',
                        delegatedAt: AT,
                        bindable: true,
                    },
                ],
            },
        })
    );
    await page.route('**/api/jobs/*/connections', async (route) => {
        posted.push({ url: route.request().url(), body: route.request().postDataJSON() });
        await route.fulfill({ json: { bindingRevision: 1 } });
    });
    return { posted };
};

for (const theme of THEMES) {
    test(`an admin binds a connection lent to the bot (${theme})`, async ({ page }) => {
        const problems = watchConsole(page);
        await useTheme(page, theme);
        const { posted } = await board(page);
        await page.goto(`/tasks/${TASK_ID}`);
        const block = page.getByRole('region', { name: 'Jira connection needed' });
        await expect(block).toContainText('Use one lent to the agent');
        await expect(block.getByRole('button', { name: 'Connect Jira' })).toHaveCount(0);
        await expect(block.getByRole('button', { name: 'Continue without it' })).toBeEnabled();
        await block.getByRole('radio', { name: /one\.example\.test/ }).check();
        await block.screenshot({ path: `${SHOTS}/task-connect-bot-${theme}.png` });
        await block.getByRole('button', { name: 'Use selected connection' }).click();
        await expect.poll(() => posted.length).toBe(1);
        expect(posted[0]!.body).toMatchObject({ connectionId: 'dddddddd-0000-4000-8000-000000000001' });
        expect(problems).toEqual([]);
    });
}
