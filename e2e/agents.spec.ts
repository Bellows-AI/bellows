import { type AgentView, CLAUDE_CODE } from '@factory-ai/core/contract';
import { expect, type Page, test } from '@playwright/test';
import { E2E_REPO, trackRepos } from './executor.js';
import { watchConsole } from './page-health.js';

/**
 * Settings → Agents end to end on the open board (the local caller is the seeded admin). The agents API, the tracked
 * repositories, the organization executor and the skills list are faked at the browser boundary, as `trackRepos` and
 * `stubLaunch` do: the routes' real answers belong to the server suites.
 */

const SHOTS = 'artifacts/ui';
const PHONE = { width: 390, height: 844 };
const EXECUTOR = 'e2e-org-executor';
const AGENT_ROUTE = /\/api\/agents(\/[^/?]+)?$/;

type AgentBody = Omit<AgentView, 'workflow' | 'botUserId' | 'createdBy' | 'createdAt' | 'updatedAt' | 'id'> & {
    workflowId: string | null;
};

const viewOf = (id: string, body: AgentBody): AgentView => ({
    ...body,
    id,
    workflow: null,
    botUserId: null,
    createdBy: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
});

/** Opens a form picker from where it sits and chooses an option: a list near the viewport's foot opens upward. */
async function choose(page: Page, field: RegExp, option: string): Promise<void> {
    const trigger = page.getByRole('button', { name: field });
    await trigger.click();
    await page.getByRole('option', { name: option }).click();
}

/** The organization workflow the read-only case picks. */
const WORKFLOW = { id: 'wf-e2e', name: 'Triage flow', scope: 'org', params: [] };

async function stubBoard(page: Page): Promise<AgentView[]> {
    await trackRepos(page, [E2E_REPO]);
    await page.route('**/api/workspace', async (route) => {
        let response: Awaited<ReturnType<typeof route.fetch>>;
        try {
            response = await route.fetch();
        } catch (error) {
            if (/Test ended|has been closed/.test(String(error))) return;
            throw error;
        }
        const body = (await response.json()) as Record<string, unknown>;
        await route.fulfill({
            response,
            json: {
                ...body,
                orgExecutors: [
                    {
                        id: 'e2e-org-row',
                        name: EXECUTOR,
                        type: CLAUDE_CODE,
                        createdAt: '2026-01-01T00:00:00.000Z',
                        suspended: false,
                        runnerClass: null,
                        providerConnectionId: null,
                        model: null,
                    },
                ],
            },
        });
    });
    await page.route('**/api/repos/acme/web/skills*', (route) =>
        route.fulfill({
            json: {
                skills: [{ name: 'factory-fix', description: 'Fix an issue', source: 'builtin' }],
                repoError: null,
                unreadable: [],
            },
        })
    );
    await page.route('**/api/workflows*', (route) => route.fulfill({ json: { workflows: [] } }));
    const held: AgentView[] = [];
    await page.route(AGENT_ROUTE, async (route) => {
        const request = route.request();
        const id = new URL(request.url()).pathname.split('/')[3];
        const method = request.method();
        const found = held.find((row) => row.id === id);
        if (method === 'GET') {
            await route.fulfill({ json: id === undefined ? { agents: held } : (found ?? { error: 'Unknown agent' }) });
        } else if (method === 'POST') {
            const created = viewOf(
                `00000000-0000-4000-8000-${String(held.length + 1).padStart(12, '0')}`,
                request.postDataJSON() as AgentBody
            );
            held.push(created);
            await route.fulfill({ status: 201, json: created });
        } else if (method === 'PUT' && found) {
            const body = request.postDataJSON() as AgentBody;
            // As the board answers it: the workflow a body names, or none.
            Object.assign(found, body, {
                workflow: body.workflowId === null ? null : { id: body.workflowId, name: WORKFLOW.name },
            });
            await route.fulfill({ json: found });
        } else if (method === 'PATCH' && found) {
            found.enabled = (request.postDataJSON() as { enabled: boolean }).enabled;
            await route.fulfill({ json: found });
        } else if (method === 'DELETE' && found) {
            held.splice(held.indexOf(found), 1);
            await route.fulfill({ json: { id, removed: true } });
        } else {
            await route.fulfill({ status: 404, json: { error: 'Unknown agent' } });
        }
    });
    return held;
}

test('with no skills to pick, the form says so in one muted line and draws no empty list', async ({ page }) => {
    await stubBoard(page);
    // Registered after the board's own, so it answers first: the read succeeds and finds nothing.
    await page.route('**/api/repos/acme/web/skills*', (route) =>
        route.fulfill({ json: { skills: [], repoError: null, unreadable: [] } })
    );
    await page.goto('/settings/agents/new');
    await expect(page.getByRole('heading', { name: 'New agent' })).toBeVisible();
    await choose(page, /^Add repository: /, 'acme/web');
    await choose(page, /^Default repository: /, 'acme/web');
    await choose(page, /^Executor: /, EXECUTOR);
    const skills = page.locator('fieldset', { has: page.locator('legend', { hasText: /^Skills$/ }) });
    await expect(skills.getByText('No skills yet.')).toBeVisible();
    await expect(skills.locator('.agent-checklist')).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/agents-form-no-skills.png`, fullPage: true });
});

test('an admin creates, edits, disables and deletes an agent', async ({ page }) => {
    const problems = watchConsole(page);
    const held = await stubBoard(page);
    await page.goto('/settings/agents');
    await expect(page.getByRole('heading', { name: 'Agents' })).toBeVisible();
    await expect(page.getByText('No agents yet')).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/agents-empty.png`, fullPage: true });

    await page.getByRole('button', { name: 'New agent' }).click();
    await expect(page.getByRole('heading', { name: 'New agent' })).toBeVisible();
    await page.getByLabel('Name', { exact: true }).fill('Triage issues');
    await expect(page.getByLabel('Slug')).toHaveValue('triage-issues');
    await page.getByRole('button', { name: 'Add parameter' }).click();
    await page.getByLabel('Parameter name').fill('issue');
    await page.locator('details.picker-advanced', { hasText: 'Untrusted text' }).locator('summary').click();
    await page.getByRole('checkbox', { name: 'Untrusted text' }).check();
    await page.getByLabel('Prompt template').fill('Triage {{param.issue}} and report.');
    await expect(page.getByLabel('Rendered prompt, sample values')).toContainText(
        'Triage [untrusted context: issue] and report.'
    );
    await expect(page.getByRole('heading', { name: 'Untrusted context' })).toBeVisible();
    await choose(page, /^Add repository: /, 'acme/web');
    await choose(page, /^Default repository: /, 'acme/web');
    await choose(page, /^Executor: /, EXECUTOR);
    await expect(page.getByText('Claude Code').first()).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/agents-form.png`, fullPage: true });
    await page.getByRole('button', { name: 'Save agent' }).click();
    await expect(page).toHaveURL(/\/settings\/agents$/);
    await expect(page.getByRole('row').filter({ hasText: 'Triage issues' })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/agents-list.png`, fullPage: true });

    const toggle = page.getByRole('switch', { name: 'Enable Triage issues' });
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect.poll(() => held[0]?.enabled).toBe(false);

    // The whole row opens the agent; the switch and the menu keep their own clicks.
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    await expect(page).toHaveURL(/\/settings\/agents$/);
    await page.getByRole('button', { name: 'Actions for Triage issues' }).click();
    await expect(page.getByRole('menuitem', { name: 'Delete' })).toBeVisible();
    await expect(page).toHaveURL(/\/settings\/agents$/);
    await page.keyboard.press('Escape');
    await page.getByRole('row').filter({ hasText: 'Triage issues' }).getByRole('cell').nth(1).click({ force: true });
    // `force`: the stretched link covers the cell, so Playwright's own hit test would refuse; the mouse still lands on it.
    await expect(page).toHaveURL(/\/settings\/agents\/[^/]+$/);
    await page.getByLabel('Name', { exact: true }).fill('Triage and label');
    await page.getByRole('button', { name: 'Save agent' }).click();
    await expect(page.getByRole('row').filter({ hasText: 'Triage and label' })).toBeVisible();

    await page.getByRole('button', { name: 'Actions for Triage and label' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Delete agent' }).click();
    await expect(page.getByText('No agents yet')).toBeVisible();
    expect(problems).toEqual([]);
});

test('a read-only agent stays read-only over a reload and has no workflow; a writable one keeps its workflow', async ({
    page,
}) => {
    const problems = watchConsole(page);
    const held = await stubBoard(page);
    await page.route('**/api/workflows*', (route) => route.fulfill({ json: { workflows: [WORKFLOW] } }));
    const saved = viewOf('00000000-0000-4000-8000-000000000001', {
        slug: 'triage',
        name: 'Triage',
        description: '',
        promptTemplate: 'Look at it',
        params: [],
        workflowId: null,
        paramMap: null,
        repos: ['acme/web'],
        repo: 'acme/web',
        baseBranch: null,
        executor: EXECUTOR,
        skills: [],
        model: null,
        enabled: true,
        access: 'write',
    });
    held.push(saved);
    const form = `/settings/agents/${saved.id}`;
    const readOnly = page.getByRole('checkbox', { name: 'Read-only' });
    const workflow = page.getByRole('button', { name: /^Workflow: / });
    const save = async () => {
        await page.getByRole('button', { name: 'Save agent' }).click();
        await expect(page).toHaveURL(/\/settings\/agents$/);
    };

    await page.goto(form);
    await expect(readOnly).not.toBeChecked();
    await choose(page, /^Workflow: /, WORKFLOW.name);
    await save();
    await page.goto(form);
    await page.reload();
    await expect(readOnly).not.toBeChecked();
    await expect(workflow).toHaveAccessibleName(`Workflow: ${WORKFLOW.name}`);

    await readOnly.check();
    await expect(workflow).toHaveCount(0);
    await save();
    expect(held[0]).toMatchObject({ access: 'read', workflow: null });
    await page.goto(form);
    await page.reload();
    await expect(readOnly).toBeChecked();
    await expect(page.getByRole('heading', { name: 'Access' })).toBeVisible();
    await expect(workflow).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/agents-read-only.png`, fullPage: true });
    expect(problems).toEqual([]);
});

test('keeps the agent form within a 390px viewport', async ({ page }) => {
    await page.setViewportSize(PHONE);
    await stubBoard(page);
    await page.goto('/settings/agents/new');
    await page.getByLabel('Prompt template').fill('word '.repeat(120));
    await page.getByRole('button', { name: 'Add parameter' }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
