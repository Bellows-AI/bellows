import { expect, test } from '@playwright/test';

/**
 * The Integrations page for the local caller on the open board (AUTH_MODE=none): one list of GitHub, Jira and
 * Linear, and Jira says it is not configured on a board that has no Atlassian application, offering no Connect.
 * The connect flow itself is jira-connections.spec.ts's.
 */

test('the page is one list of GitHub, Jira and Linear, with no Browse', async ({ page }) => {
    await page.goto('/settings/integrations');
    await expect(page.getByRole('heading', { level: 1, name: 'Integrations' })).toBeVisible();
    const list = page.getByRole('list', { name: 'Integrations' });
    await expect(list.getByRole('listitem')).toHaveCount(3);
    await expect(page.getByRole('listitem', { name: 'GitHub' })).toBeVisible();
    await expect(page.getByRole('link', { name: /Browse/ })).toHaveCount(0);
});

test('Jira says it is not configured here and offers no Connect', async ({ page }) => {
    await page.goto('/settings/integrations');
    const jira = page.getByRole('listitem', { name: 'Jira' });
    await expect(jira.getByText('Not configured on this deployment')).toBeVisible();
    await expect(jira.getByRole('button', { name: /Connect/ })).toHaveCount(0);
});
