import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import postgres from 'postgres';
import { ADMIN_ROLE, MEMBER_ROLE } from '@factory-ai/core/contract';
import { AUTH_DATABASE_URL, E2E_LOGIN, IDP_PORT } from '../playwright.config.js';
import { throughSignIn } from './signin.js';

/**
 * Jira under Settings → Integrations (connect from the one Integrations page, the connection's own page) and the
 * Workspace and Organization pages that no longer have a Jira panel, through the real board's OAuth flow against the Atlassian stand-in in
 * `e2e/stub-idp.mjs` (`POST /atlassian/_control` picks the account that "consents", or denies).
 *
 * On the `auth` project: the start and callback routes need a signed-in caller. The dialogs'
 * refusals and the write confirmation are web/test/integration-detail.dom.test.tsx's and integrations-page.dom.test.tsx's.
 */

const SHOTS = 'artifacts/ui';
const SITE = 'e2e-site.atlassian.net';
// A Jira connection stores no email or name: its account label is the site host.
const ACCOUNT_A = SITE;

async function withSql<T>(run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
    const sql = postgres(AUTH_DATABASE_URL, { max: 1 });
    try {
        return await run(sql);
    } finally {
        await sql.end();
    }
}

const setRole = (role: string) =>
    withSql((sql) => sql`update org_membership set role = ${role} where github_login = ${E2E_LOGIN}`);

/** Which stub account "consents" next, and whether the consent is denied; the stub is shared by every test. */
const consentAs = (page: Page, account: 'a' | 'b', deny = false) =>
    page.request.post(`http://127.0.0.1:${IDP_PORT}/atlassian/_control`, { data: { account, deny } });

/** Disconnects every Jira connection the signed-in member holds, the way the page's Disconnect does. */
async function disconnectAll(page: Page) {
    const listed = await page.request.get('/api/connections');
    const { connections } = (await listed.json()) as { connections: Array<{ id: string }> };
    for (const row of connections) await page.request.delete(`/api/connections/${row.id}`);
}

const PAGE = '/settings/integrations';

/** The connection's own page, reached from its row on the Integrations page. */
const openDetail = async (page: Page) => {
    await page.getByRole('link', { name: new RegExp(SITE) }).click();
    await expect(page.getByRole('region', { name: 'Jira connection' })).toBeVisible();
    return page.getByRole('region', { name: 'Jira connection' });
};

/** An overflow entry (Reconnect, Disconnect): open the connection's menu, then pick; the inline action is a plain button. */
async function pickFromMenu(page: Page, name: string) {
    await page.getByRole('button', { name: /^Actions for / }).click();
    await page.getByRole('menuitem', { name }).click();
}

/** Connect from the Jira row (Connect another, in the row menu, once one exists); the consent returns to the Integrations page. */
async function connect(page: Page, options: { comments?: boolean } = {}) {
    await page.goto(PAGE);
    await expect(page.getByRole('list', { name: 'Integrations' })).toBeVisible();
    const unconnected = page.getByRole('listitem', { name: 'Jira', exact: true });
    // Settled: the unconnected row offers Connect, or a connection's row links to its page. Counting before that
    // would take the connected branch while the rows still load.
    await expect(
        unconnected
            .getByRole('button', { name: 'Connect', exact: true })
            .or(page.getByRole('link', { name: /^Jira / }))
            .first()
    ).toBeVisible();
    if ((await unconnected.count()) > 0) {
        await unconnected.getByRole('button', { name: 'Connect', exact: true }).click();
    } else {
        await page
            .getByRole('button', { name: /^Actions for Jira / })
            .first()
            .click();
        await page.getByRole('menuitem', { name: 'Connect another' }).click();
    }
    const dialog = page.getByRole('dialog', { name: 'Connect Jira' });
    if (options.comments) await dialog.getByRole('checkbox', { name: 'Allow adding comments' }).check();
    await dialog.getByRole('button', { name: 'Continue to Atlassian' }).click();
}

test.beforeEach(async ({ page }) => {
    await throughSignIn(page);
    await setRole(ADMIN_ROLE);
    await disconnectAll(page);
    await consentAs(page, 'a');
});

test.afterEach(async ({ page }) => {
    await disconnectAll(page);
    await consentAs(page, 'a');
    await setRole(ADMIN_ROLE);
});

test('connecting through the stub shows the site, the account and read access', async ({ page }) => {
    await connect(page);

    await expect(page.getByText('Jira connected.')).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/settings-jira-connections-callback.png`, fullPage: true });
    await expect(page).not.toHaveURL(/result=/);
    const card = page.getByRole('link', { name: new RegExp(SITE) });
    await expect(card).toContainText(ACCOUNT_A);
    const detail = await openDetail(page);
    await expect(detail).toContainText(ACCOUNT_A);
    await expect(detail).toContainText('Tasks can look Jira up.');
    await expect(detail.getByRole('button', { name: 'Allow adding comments' })).toBeVisible();
    await expect(detail.getByRole('textbox')).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/settings-jira-connections-connected.png`, fullPage: true });
    await detail.getByRole('button', { name: /^Actions for / }).click();
    await page.screenshot({ path: `${SHOTS}/settings-jira-connections-menu.png`, fullPage: true });
    await expect(page.getByRole('menuitem', { name: 'Reconnect' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Disconnect' })).toBeVisible();
    await page.keyboard.press('Escape');
    // Disconnect (the destructive entry) asks first, then lands on the Integrations page with a one-time notice.
    await pickFromMenu(page, 'Disconnect');
    await page
        .getByRole('dialog', { name: new RegExp(`Disconnect ${SITE}`) })
        .getByRole('button', { name: 'Disconnect' })
        .click();
    await expect(page).toHaveURL(/\/settings\/integrations$/);
    await expect(page.getByText(`Disconnected ${SITE}.`)).toBeVisible();
    await expect(
        page.getByRole('listitem', { name: 'Jira', exact: true }).getByRole('button', { name: 'Connect', exact: true })
    ).toBeVisible();
});

test('reconnecting as another account is refused and the row keeps the first account', async ({ page }) => {
    await connect(page);
    await expect(page.getByText('Jira connected.')).toBeVisible();
    await openDetail(page);
    const detailUrl = page.url();

    await consentAs(page, 'b');
    await pickFromMenu(page, 'Reconnect');
    await expect(page.getByText(/not the account this connection was made with/)).toBeVisible();
    await expect(page).toHaveURL(detailUrl);
    const detail = page.getByRole('region', { name: 'Jira connection' });
    await expect(detail).toContainText(ACCOUNT_A);
    await expect(detail).not.toContainText('@example.com');
    await page.screenshot({ path: `${SHOTS}/settings-jira-connections-mismatch.png`, fullPage: true });
});

test('connecting Jira from the setup step returns to the step, shown connected', async ({ page }) => {
    await page.goto('/onboarding/tools');
    const card = page.getByRole('listitem', { name: 'Jira' });
    await expect(page.getByRole('button', { name: 'Skip for now' })).toBeVisible();
    await card.getByRole('button', { name: 'Connect Jira' }).click();

    await expect(page).toHaveURL(/\/onboarding\/tools/);
    await expect(page.getByText('Jira connected.')).toBeVisible();
    await expect(page).not.toHaveURL(/result=/);
    await expect(card).toContainText(`Connected as ${ACCOUNT_A} · ${SITE}`);
    await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/onboarding-tools-connected.png`, fullPage: true });
});

test('a denied consent says so and leaves no connection', async ({ page }) => {
    await consentAs(page, 'a', true);
    await connect(page);

    await expect(page.getByText(/consent was denied/)).toBeVisible();
    await expect(page.getByRole('link', { name: new RegExp(SITE) })).toHaveCount(0);
    await expect(
        page.getByRole('listitem', { name: 'Jira', exact: true }).getByRole('button', { name: 'Connect', exact: true })
    ).toBeVisible();
});

test('allowing adding comments reconnects and the connection shows write', async ({ page }) => {
    await connect(page);
    await expect(page.getByText('Jira connected.')).toBeVisible();
    const detail = await openDetail(page);
    await expect(detail).toContainText('Tasks can look Jira up.');

    await detail.getByRole('button', { name: 'Allow adding comments' }).click();
    const confirm = page.getByRole('dialog', { name: 'Allow adding comments' });
    await expect(confirm).toContainText('read-bound tasks of this account will be refused');
    await page.screenshot({ path: `${SHOTS}/settings-jira-connections-write-consent.png`, fullPage: true });
    await confirm.getByRole('button', { name: 'Continue to Atlassian' }).click();

    const after = page.getByRole('region', { name: 'Jira connection' });
    await expect(after).toContainText('Tasks can look Jira up and add comments.');
    await expect(after.getByRole('button', { name: 'Allow adding comments' })).toHaveCount(0);
    // Now a write row: Reconnect is its inline action.
    await expect(after.getByRole('button', { name: 'Reconnect' })).toBeVisible();
});

test('a successful return leaves a clean address and the notice does not come back on reload', async ({ page }) => {
    await connect(page);
    await expect(page.getByText('Jira connected.')).toBeVisible();

    const url = new URL(page.url());
    expect(url.pathname).toBe('/settings/integrations');
    expect(url.search).toBe('');
    await page.reload();
    await expect(page.getByRole('link', { name: new RegExp(SITE) })).toBeVisible();
    await expect(page.getByText('Jira connected.')).toHaveCount(0);
});

test('two accounts of one site are two cards with their own addresses, and each page survives a reload', async ({
    page,
}) => {
    await connect(page);
    await expect(page.getByText('Jira connected.')).toBeVisible();
    await consentAs(page, 'b');
    await connect(page);
    await expect(page.getByText('Jira connected.')).toBeVisible();

    const cards = page.getByRole('link', { name: new RegExp(SITE) });
    await expect(cards).toHaveCount(2);
    const hrefs = await cards.evaluateAll((links) => links.map((link) => link.getAttribute('href')));
    expect(new Set(hrefs).size).toBe(2);

    await page.goto(hrefs[1]!);
    const detail = page.getByRole('region', { name: 'Jira connection' });
    await expect(detail).toContainText(SITE);
    const account = await detail.textContent();
    await page.reload();
    await expect(page.getByRole('region', { name: 'Jira connection' })).toHaveText(account!);
});

test('a stale connection address says it is not found', async ({ page }) => {
    await page.goto('/settings/integrations/jira/00000000-0000-4000-8000-000000000000');
    await expect(page.getByRole('heading', { name: 'Integration not found' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Jira connection' })).toHaveCount(0);
});

const THEMES = ['light', 'dark'] as const;
const WIDTHS: ReadonlyArray<[string, number, number]> = [
    ['desktop', 1440, 900],
    ['mobile', 390, 844],
];

test('the Integrations page and the Jira page hold at mobile and desktop in both themes', async ({ page }) => {
    await connect(page);
    await expect(page.getByText('Jira connected.')).toBeVisible();
    const overview = page.url();
    const detail = await openDetail(page).then(() => page.url());
    for (const theme of THEMES) {
        await page.emulateMedia({ colorScheme: theme });
        for (const [size, width, height] of WIDTHS) {
            await page.setViewportSize({ width, height });
            for (const [name, url, title] of [
                ['integrations', overview, 'Integrations'],
                ['jira-detail', detail, 'Jira'],
            ] as const) {
                await page.goto(url);
                await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
                await expect(page.getByRole('heading', { level: 1 })).toContainText(title);
                const overflow = await page.evaluate(
                    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
                );
                expect(overflow, `${name} overflows at ${size} ${theme}`).toBeLessThanOrEqual(0);
                // No card squeezes its text beside its actions (a column a few characters wide breaks mid-word).
                const narrow = await page.evaluate(() =>
                    [...document.querySelectorAll('.integration-card-line')]
                        .filter((el) => el.getBoundingClientRect().width < 160)
                        .map((el) => el.textContent)
                );
                expect(narrow, `${name} has squeezed text at ${size} ${theme}`).toEqual([]);
                await page.screenshot({
                    path: `${SHOTS}/settings-integrations-${name}-${size}-${theme}.png`,
                    fullPage: true,
                });
            }
        }
    }
});

test('a member sees no Jira panel on the Organization or Workspace pages', async ({ page }) => {
    await setRole(MEMBER_ROLE);
    await page.goto('/settings/organization/variables');
    await expect(page.getByRole('region', { name: 'Organization variables' })).toBeVisible();
    await expect(page.getByRole('region', { name: /Jira/ })).toHaveCount(0);
    await expect(page.getByText(/Jira connection/)).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/settings-organization-no-jira.png`, fullPage: true });

    await page.goto('/settings/workspace');
    await expect(page.getByRole('heading', { level: 1, name: 'Workspace' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Jira connections' })).toHaveCount(0);

    await page.goto('/settings/integrations');
    await expect(page.getByRole('heading', { level: 1, name: 'Integrations' })).toBeVisible();
});
