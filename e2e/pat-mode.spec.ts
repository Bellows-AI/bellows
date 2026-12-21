import { expect, type Page, test } from '@playwright/test';

/**
 * PAT demo mode, as the browser shows it. The e2e board holds no GitHub credential at all
 * (`server/dist/offline.js`), so this spec serves the session as a PAT board would — the real
 * `/api/auth/me` body with `githubCredential: 'pat'` — and asserts the banner every shell page carries.
 * The server's side of the mode is pinned by the server suites.
 */
async function servePatBoard(page: Page): Promise<void> {
    await page.route('**/api/auth/me', async (route) => {
        const response = await route.fetch();
        const me = (await response.json()) as Record<string, unknown>;
        await route.fulfill({ response, json: { ...me, githubCredential: 'pat' } });
    });
}

// The SPA re-reads `/api/auth/me` on its own schedule; dropping the handler lets an in-flight
// `route.fetch()` settle instead of throwing into the finished test (as e2e/batches-disabled.spec.ts does).
test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
});

for (const path of ['/', '/tasks', '/settings/workspace']) {
    test(`${path} carries the demo-mode banner on a PAT board`, async ({ page }) => {
        await servePatBoard(page);
        await page.goto(path);
        const banner = page.getByRole('region', { name: 'Demo mode' });
        await expect(banner).toBeVisible();
        await expect(banner).toContainText('This board runs on a GitHub personal access token (demo mode)');
        await expect(banner.getByRole('link', { name: 'Read the limits' })).toHaveAttribute(
            'href',
            'https://docs.bellows.cloud/self-host/configuration'
        );
    });
}

test('a board without a PAT shows no demo-mode banner', async ({ page }) => {
    await page.goto('/tasks');
    await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Demo mode' })).toHaveCount(0);
});
