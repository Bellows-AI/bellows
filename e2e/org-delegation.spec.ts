import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { ADMIN_ROLE, MEMBER_ROLE, type Role } from '@factory-ai/core/contract';
import { FORBIDDEN, watchConsole } from './page-health.js';
import { noHorizontalOverflow } from './viewport.js';

/**
 * The task delegation section of Settings → Organization → Variables: an administrator's switch writes the setting, a
 * member reads it without the control, and a failed read says so instead of "on" or "off". The session and the setting
 * are served by `page.route` because the open board has no role to switch; names here are minted for the test.
 */

const STAMP = '2026-01-01T00:00:00.000Z';
const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

function session(role: Role) {
    return {
        authenticated: true,
        user: { id: 'u-self', login: 'delegation-user', name: null, githubUserId: 4243, avatarUrl: null },
        role,
        membership: { invitedAt: STAMP, claimedAt: STAMP },
        account: { createdAt: STAMP, lastLoginAt: STAMP },
        organization: { id: 'org-e2e', name: 'Delegation Org' },
        organizations: [{ id: 'org-e2e', name: 'Delegation Org' }],
        mode: 'github',
        mcp: false,
    };
}

/** Serves the setting; `writes` collects what a PUT carried. */
async function serve(page: Page, role: Role, state: { enabled: boolean; readFails?: boolean }, writes: unknown[] = []) {
    await page.route('**/api/auth/me', (route) => route.fulfill(json(session(role))));
    await page.route('**/api/org/delegation', (route) => {
        if (route.request().method() === 'PUT') {
            const body = route.request().postDataJSON() as { enabled: boolean };
            writes.push(body);
            state.enabled = body.enabled;
            return route.fulfill(json({ enabled: state.enabled }));
        }
        return route.fulfill(
            state.readFails ? json({ error: 'database down' }, 503) : json({ enabled: state.enabled })
        );
    });
}

const sectionOf = (page: Page) => page.getByRole('region', { name: 'Task delegation' });

test('an administrator turns delegation off and on', async ({ page }) => {
    const problems = watchConsole(page);
    const writes: unknown[] = [];
    await serve(page, ADMIN_ROLE, { enabled: true }, writes);
    await page.goto('/settings/organization/variables');
    const toggle = sectionOf(page).getByRole('switch', { name: /may start and steer other tasks/ });
    await expect(toggle).toBeChecked();
    await expect(sectionOf(page)).toContainText('Read-only subtasks are always allowed');
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    expect(writes).toEqual([{ enabled: false }, { enabled: true }]);
    await noHorizontalOverflow(page);
    const text = await page.locator('main').innerText();
    for (const token of FORBIDDEN) expect(text, `page contains ${token}`).not.toContain(token);
    expect(problems).toEqual([]);
});

test('a member reads the value without the control', async ({ page }) => {
    await serve(page, MEMBER_ROLE, { enabled: false });
    await page.goto('/settings/organization/variables');
    await expect(sectionOf(page).getByText('Repository-free tasks may not start or steer other tasks.')).toBeVisible();
    await expect(sectionOf(page).getByRole('switch')).toHaveCount(0);
});

test('a failed read is an error, never on or off', async ({ page }) => {
    await serve(page, ADMIN_ROLE, { enabled: true, readFails: true });
    await page.goto('/settings/organization/variables');
    await expect(sectionOf(page).getByRole('alert')).toContainText('database down');
    await expect(sectionOf(page).getByRole('switch')).toHaveCount(0);
    await expect(sectionOf(page).getByText(/Repository-free tasks may/)).toHaveCount(0);
});
