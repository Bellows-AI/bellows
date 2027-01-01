import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { ADMIN_ROLE, MEMBER_ROLE } from '@factory-ai/core/contract';
import { setRole } from './roles.js';
import { throughSignIn } from './signin.js';

/**
 * Settings → Subagents end to end, on the `auth` board: the stub member is the installation's first member, so admin
 * until a spec says otherwise. The name is unique per run, as the database is shared with the other auth specs.
 */

const SHOTS = 'artifacts/ui';
const NAME = `e2e-${Date.now().toString(36)}`;
const VIEWPORTS = { '1440': { width: 1440, height: 900 }, '390': { width: 390, height: 844 } };

const file = (body: string) => `---\nname: ${NAME}\ndescription: An end to end subagent.\n---\n\n${body}\n`;
const rowOf = (page: Page) => page.getByRole('row').filter({ hasText: NAME });
const opener = (page: Page) => rowOf(page).getByRole('button', { name: NAME, exact: true });

async function openSubagents(page: Page) {
    await page.goto('/settings/subagents');
    await expect(page.getByRole('heading', { level: 1, name: 'Subagents' })).toBeVisible();
}

async function shots(page: Page, state: string) {
    for (const [size, viewport] of Object.entries(VIEWPORTS)) {
        for (const scheme of ['light', 'dark'] as const) {
            await page.setViewportSize(viewport);
            await page.emulateMedia({ colorScheme: scheme });
            await expect(page.getByText(NAME).first()).toBeVisible();
            await page.screenshot({
                path: `${SHOTS}/settings-subagents_${state}_${scheme}_${size}.png`,
                fullPage: true,
            });
        }
    }
    await page.setViewportSize(VIEWPORTS['1440']);
}

test.describe('settings subagents', () => {
    test.beforeEach(async ({ page }) => {
        await throughSignIn(page);
        await setRole(ADMIN_ROLE);
    });
    test.afterEach(async () => {
        await setRole(ADMIN_ROLE);
    });

    test('an admin creates, edits and deletes a subagent, and a member reads it', async ({ page }) => {
        await openSubagents(page);
        await page.getByRole('button', { name: 'New subagent' }).click();
        await page.getByLabel('Agent file').fill(file('First text.'));
        await page.getByRole('button', { name: 'Create subagent' }).click();
        await expect(rowOf(page)).toBeVisible();

        await opener(page).click();
        await page.getByLabel('Agent file').fill(file('Second text.'));
        await shots(page, 'edit');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(page.getByText(`Saved “${NAME}”.`)).toBeVisible();

        await setRole(MEMBER_ROLE);
        await openSubagents(page);
        await expect(page.getByRole('button', { name: 'New subagent' })).toHaveCount(0);
        await opener(page).click();
        await expect(page.getByText('Second text.')).toBeVisible();
        await expect(page.getByLabel('Agent file')).toHaveCount(0);
        await shots(page, 'member');

        await setRole(ADMIN_ROLE);
        await openSubagents(page);
        await page.getByRole('button', { name: `Actions for ${NAME}` }).click();
        await page.getByRole('menuitem', { name: 'Delete' }).click();
        await page.getByRole('button', { name: 'Delete subagent' }).click();
        await expect(page.getByText(`Deleted “${NAME}”.`)).toBeVisible();
        await expect(rowOf(page)).toHaveCount(0);
    });
});
