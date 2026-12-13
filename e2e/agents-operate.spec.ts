import type { AgentView } from '@factory-ai/core/contract';
import { expect, type Page, test } from '@playwright/test';
import { missingSummaryThread, routeThread } from './fixtures/threads.js';
import { useTheme, watchConsole } from './page-health.js';
import { THEMES } from './screenshot-matrix.js';

/**
 * The agent operate pages end to end on the open board (the local caller is the seeded admin): tokens, Run now, the
 * task's provenance line and the invocation history. The agent API and the thread are faked at the browser boundary,
 * as agents.spec.ts does: the routes' real answers belong to the server suites.
 */

const SHOTS = 'artifacts/ui';
const AT = '2026-12-01T00:00:00.000Z';

const AGENT: AgentView = {
    id: 'a1',
    slug: 'triage',
    name: 'Triage',
    description: '',
    promptTemplate: 'Look at {{param.issue}}',
    params: [{ name: 'issue', type: 'string', required: true, untrusted: false }],
    workflow: null,
    paramMap: null,
    repos: ['acme/web'],
    repo: 'acme/web',
    baseBranch: null,
    executor: 'e2e-org-executor',
    skills: [],
    model: null,
    botUserId: null,
    enabled: true,
    createdBy: null,
    createdAt: AT,
    updatedAt: AT,
};

const THREAD = missingSummaryThread.map((job) => ({
    ...job,
    agent: { id: 'a1', name: 'Triage', invocationId: 'i1', source: 'ui' as const, sourceRef: null, replyTarget: null },
}));
const TASK_ID = THREAD[0]!.id;

const INVOCATION = {
    invocation_id: 'i1',
    agent_id: 'a1',
    status: 'running',
    source: 'ui',
    source_ref: null,
    task_id: TASK_ID,
    url: null,
    summary: null,
    pr_url: null,
    reply: null,
    created_at: AT,
};

const TRIGGER = {
    id: 't1',
    agentId: 'a1',
    kind: 'github_comment',
    on: 'both',
    repos: ['acme/web'],
    command: `a-long-command-${'x'.repeat(48)}`,
    minPermission: 'maintain',
    enabled: true,
    createdAt: AT,
    updatedAt: AT,
};

async function stubBoard(page: Page): Promise<{ invoked: unknown[] }> {
    const invoked: unknown[] = [];
    const tokens: object[] = [];
    await page.route('**/api/agents/a1', (route) => route.fulfill({ json: AGENT }));
    await page.route('**/api/agents/a1/tokens', async (route) => {
        const request = route.request();
        if (request.method() === 'GET') {
            await route.fulfill({ json: { tokens } });
            return;
        }
        const { label } = request.postDataJSON() as { label: string };
        tokens.push({
            id: 'k1',
            agentId: 'a1',
            label,
            createdBy: null,
            createdAt: AT,
            lastUsedAt: null,
            expiresAt: null,
            revokedAt: null,
        });
        await route.fulfill({
            status: 201,
            json: { id: 'k1', token: 'agt_e2e_secret', agentId: 'a1', label, expiresAt: null, createdAt: AT },
        });
    });
    await page.route('**/api/agents/a1/invoke', async (route) => {
        invoked.push(route.request().postDataJSON());
        await route.fulfill({ status: 202, json: { invocation_id: 'i1', task_id: TASK_ID, url: null } });
    });
    await page.route('**/api/agents/a1/invocations*', (route) =>
        route.fulfill({ json: { invocations: [INVOCATION], next_before: null } })
    );
    await page.route('**/api/agents/a1/triggers', (route) => route.fulfill({ json: { triggers: [TRIGGER] } }));
    await routeThread(page, THREAD);
    return { invoked };
}

const fitsViewport = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test('an admin issues a token, runs the agent and finds the task in the history', async ({ page }) => {
    const problems = watchConsole(page);
    const { invoked } = await stubBoard(page);
    await page.goto('/settings/agents/a1/tokens');
    await expect(page.getByRole('heading', { name: 'Triage' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Tokens' })).toHaveAttribute('aria-current', 'page');

    // The empty list renders a second New token button, so the header's is picked by its panel.
    await page.locator('.panel-head').getByRole('button', { name: 'New token', exact: true }).click();
    await page.getByLabel('Label').fill('ci');
    await page.getByRole('button', { name: 'Create token' }).click();
    await expect(page.getByText('Token created: ci')).toBeVisible();
    await expect(page.getByText('agt_e2e_secret')).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/agent-token.png`, fullPage: true });
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByText('agt_e2e_secret')).toBeHidden();
    await expect(page.getByRole('cell', { name: 'ci', exact: true })).toBeVisible();

    await page.locator('.page-header-actions').getByRole('button', { name: 'Run now' }).click();
    const dialog = page.getByRole('dialog', { name: 'Run Triage now' });
    await dialog.getByLabel('issue').fill('42');
    await dialog.getByRole('button', { name: 'Run now' }).click();
    await expect.poll(() => invoked.length).toBe(1);
    expect(invoked[0]).toEqual({ input: { issue: '42' }, dedupe_key: expect.stringMatching(/^ui-/) });
    await expect(page).toHaveURL(/\/tasks\//);
    await expect(page.getByText('Agent Triage via Dashboard')).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/agent-task.png`, fullPage: true });

    await page.goto('/settings/agents/a1/invocations');
    const row = page.getByRole('row').filter({ hasText: 'Dashboard' });
    await expect(row).toContainText('Running');
    await expect(row.getByRole('link', { name: 'Open task' })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/agent-invocations.png`, fullPage: true });
    expect(problems).toEqual([]);
});

test('keeps the agent tabs within a 390px viewport', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stubBoard(page);
    await page.goto('/settings/agents/a1/invocations');
    await expect(page.getByRole('table', { name: 'Invocations' })).toBeVisible();
    expect(await fitsViewport(page)).toBe(true);
    await page.goto('/settings/agents/a1/triggers');
    await expect(page.getByRole('table', { name: 'Triggers' })).toBeVisible();
    await expect(page.getByText(TRIGGER.command)).toBeVisible();
    expect(await fitsViewport(page)).toBe(true);
});

for (const theme of THEMES) {
    test(`renders the invocation history and the triggers in the ${theme} theme`, async ({ page }) => {
        await useTheme(page, theme);
        await stubBoard(page);
        await page.goto('/settings/agents/a1/invocations');
        await expect(page.getByRole('table', { name: 'Invocations' })).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/agent-invocations-${theme}.png`, fullPage: true });
        await page.goto('/settings/agents/a1/triggers');
        await expect(page.getByRole('table', { name: 'Triggers' })).toBeVisible();
        expect(await fitsViewport(page)).toBe(true);
        await page.screenshot({ path: `${SHOTS}/agent-triggers-${theme}.png`, fullPage: true });
    });
}
