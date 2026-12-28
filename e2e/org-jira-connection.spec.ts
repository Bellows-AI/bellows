import { expect, type Page, test } from '@playwright/test';

/**
 * The organization's Jira connection under Settings → Integrations, as the open board's admin (the local caller). The
 * connection routes are faked at the browser boundary: the e2e board has no Atlassian service account to check a token
 * against. The rules' real answers are the server suites'.
 */
const SHOTS = 'artifacts/ui';
const AT = '2026-12-01T00:00:00.000Z';
const SITE = 'corp-example.atlassian.net';

const orgRow = (needsReconnect: boolean) => ({
    id: 'eeeeeeee-0000-4000-8000-000000000001',
    provider: 'jira',
    site: SITE,
    account: 'svc-bot@example.com',
    access: 'write',
    status: 'active',
    needsReconnect,
    createdAt: AT,
    ownership: 'organization',
    credential: 'service_account',
    createdBy: { login: 'admin-a', name: 'Admin A' },
});

async function serveConnections(page: Page, rows: unknown[]): Promise<{ posted: unknown[] }> {
    const posted: unknown[] = [];
    await page.route('**/api/connections', (route) => route.fulfill({ json: { connections: rows } }));
    await page.route('**/api/connections/organization', async (route) => {
        posted.push(route.request().postDataJSON());
        rows.push(orgRow(false));
        await route.fulfill({ status: 201, json: {} });
    });
    return { posted };
}

// The SPA re-reads on its own schedule; dropping the handlers lets an in-flight read settle (as e2e/pat-mode.spec.ts does).
test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('an admin adds the organization Jira connection and sees it as its own row', async ({ page }) => {
    const { posted } = await serveConnections(page, []);
    await page.goto('/settings/integrations');
    await page.getByRole('button', { name: 'Actions for Jira', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Connect for the whole organization' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add organization Jira connection' });
    await dialog.getByLabel('Jira site').fill(SITE);
    await dialog.getByLabel('Service account email').fill('svc-bot@example.com');
    await dialog.getByLabel('API token').fill('stub-token-1');
    await dialog.getByRole('button', { name: 'Save connection' }).click();
    await expect(dialog).toHaveCount(0);
    const section = page.getByRole('listitem', { name: new RegExp(`Jira ${SITE}`) });
    await expect(section).toContainText(SITE);
    await expect(section).toContainText('Connected for the organization');
    expect(posted).toEqual([{ provider: 'jira', site: SITE, email: 'svc-bot@example.com', token: 'stub-token-1' }]);
    await expect(page.locator('body')).not.toContainText('stub-token-1');
    await section.screenshot({ path: `${SHOTS}/org-jira-connection.png` });
});

test('an organization connection whose token Jira rejected says Needs attention', async ({ page }) => {
    await serveConnections(page, [orgRow(true)]);
    await page.goto('/settings/integrations');
    const section = page.getByRole('listitem', { name: new RegExp(`Jira ${SITE}`) });
    await expect(section).toContainText('Needs attention');
    await expect(section).toContainText('Jira rejected the token. Replace it to resume tasks.');
    await section.screenshot({ path: `${SHOTS}/org-jira-connection-needs-attention.png` });
});
