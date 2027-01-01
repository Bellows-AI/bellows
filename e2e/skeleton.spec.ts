import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { useTheme } from './page-health.js';
import { THEMES } from './screenshot-matrix.js';

const SHOTS = 'artifacts/ui';

/** Holds `pattern` (after letting the first `skip` reads through) until `release()`, so the first read's skeleton is on screen for as long as the test needs. */
async function hold(page: Page, pattern: RegExp, skip = 0): Promise<() => void> {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });
    let seen = 0;
    await page.route(pattern, async (route) => {
        if (seen++ >= skip) await held;
        await route.fallback();
    });
    return release;
}

const top = async (locator: Locator) => (await locator.boundingBox())!.y;

for (const theme of THEMES) {
    test.describe(`skeleton, ${theme}`, () => {
        test.beforeEach(({ page }) => useTheme(page, theme));

        test('a held list read draws full-width list rows, and the list lands where they were', async ({ page }) => {
            const release = await hold(page, /\/api\/tasks(\?|$)/);
            await page.goto('/tasks');
            const row = page.locator('.skeleton-row-list').first();
            await expect(row).toBeVisible();
            const box = (await row.boundingBox())!;
            const main = (await page.locator('main').boundingBox())!;
            expect(box.width, 'the row is as wide as its page, not collapsed').toBeGreaterThan(main.width * 0.6);
            expect(box.height).toBeCloseTo(64, 0);
            await page.screenshot({ path: `${SHOTS}/skeleton-inbox-${theme}.png`, fullPage: true });
            const before = await top(page.locator('.skeleton').first());

            release();
            await page.locator('.inbox-row, .inbox-empty').first().waitFor();
            const after = await top(page.locator('.inbox-list, .inbox-empty').first());
            expect(Math.abs(after - before), 'the content did not move when the read landed').toBeLessThanOrEqual(2);
        });

        test('a held shell session read holds the composer at its page height, and the composer lands in its place', async ({
            page,
        }) => {
            const release = await hold(page, /\/api\/auth\/me/, 1);
            await page.goto('/tasks/new');
            const card = page.locator('.skeleton-card').first();
            await expect(card).toBeVisible();
            const viewport = page.viewportSize()!;
            expect((await card.boundingBox())!.height).toBeCloseTo(viewport.height * 0.6, 0);
            await page.screenshot({ path: `${SHOTS}/skeleton-composer-${theme}.png`, fullPage: true });
            const before = await top(page.locator('.skeleton').first());

            release();
            await page.locator('.composer.task-compose').waitFor();
            const after = await top(page.locator('.composer.task-compose'));
            expect(Math.abs(after - before), 'the composer did not move when the session landed').toBeLessThanOrEqual(
                2
            );
        });

        test('the repositories skeleton stands below the search field, and a later search never moves the field', async ({
            page,
        }) => {
            const search = page.getByLabel('Search repositories');
            const releaseFirst = await hold(page, /\/api\/repos(\?|$)/);
            await page.goto('/settings/repos');
            const skeleton = page.locator('.skeleton-row').first();
            await expect(skeleton).toBeVisible();
            const field = (await search.boundingBox())!;
            expect((await skeleton.boundingBox())!.y, 'the rows stand below the field').toBeGreaterThan(
                field.y + field.height
            );
            await page.screenshot({ path: `${SHOTS}/skeleton-repos-${theme}.png`, fullPage: true });

            releaseFirst();
            await expect(page.locator('.skeleton')).toHaveCount(0);
            const settled = await top(search);
            expect(
                Math.abs(settled - field.y),
                'the field did not move when the first read landed'
            ).toBeLessThanOrEqual(2);

            const releaseSearch = await hold(page, /\/api\/repos\?.*q=/);
            const asked = page.waitForRequest(/\/api\/repos\?.*q=/);
            await search.fill('zz');
            await asked;
            expect(
                Math.abs((await top(search)) - settled),
                'the field did not move while the search ran'
            ).toBeLessThanOrEqual(2);
            expect(await page.locator('.skeleton').count(), 'a later search draws no skeleton').toBe(0);
            releaseSearch();
            await page.getByText(/No repositories match/).waitFor();
            expect(
                Math.abs((await top(search)) - settled),
                'the field did not move when the search ended'
            ).toBeLessThanOrEqual(2);
        });

        test("Ready's draft skeleton is as tall as the empty inline composer, so the actions below stay put", async ({
            page,
        }) => {
            const release = await hold(page, /\/api\/auth\/me/, 1);
            await page.goto('/onboarding/ready');
            await expect(page.locator('.skeleton-card-inline')).toBeVisible();
            const actions = page.locator('.setup-actions');
            const before = await top(actions);
            await page.screenshot({ path: `${SHOTS}/skeleton-ready-${theme}.png`, fullPage: true });

            release();
            await page.locator('.composer.task-compose-inline').waitFor();
            expect(
                Math.abs((await top(actions)) - before),
                `the actions did not jump when the composer landed (was ${before})`
            ).toBeLessThanOrEqual(2);
        });
    });
}

/** Every frame from now on that draws a skeleton block: a block waiting for its time has its place and no paint. */
const watchBlocks = (page: Page) =>
    page.evaluate(() => {
        const seen = { drawn: 0, empty: 0 };
        (window as never as { __blocks: typeof seen }).__blocks = seen;
        const tick = () => {
            const blocks = [...document.querySelectorAll('.skeleton-row, .skeleton-card')];
            if (blocks.some((block) => getComputedStyle(block).visibility === 'visible')) seen.drawn++;
            if (blocks.length > 0) seen.empty++;
            requestAnimationFrame(tick);
        };
        tick();
    });
const blocksSeen = (page: Page) =>
    page.evaluate(() => (window as never as { __blocks: { drawn: number; empty: number } }).__blocks);

test('switching pages never flashes: a quick first read draws no block, and a page opened again has its content at once', async ({
    page,
}) => {
    await page.route('**/api/**', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        await route.continue().catch(() => undefined);
    });
    await page.goto('/tasks');
    const rows = page.locator('.inbox-row');
    await rows.first().waitFor();
    const nav = page.getByRole('navigation', { name: 'Primary' });

    await watchBlocks(page);
    await nav.getByRole('link', { name: 'Dashboard' }).click();
    await expect(page.locator('main h1')).not.toHaveText('Tasks');
    await page.locator('.usage-summary, .usage-empty').first().waitFor();
    await expect(page.locator('.skeleton')).toHaveCount(0);
    expect((await blocksSeen(page)).drawn, 'the first visit drew no block').toBe(0);

    await watchBlocks(page);
    await nav.getByRole('link', { name: /^Tasks/ }).click();
    await rows.first().waitFor();
    // The read takes at least 100ms, six frames: fewer means the rows were there before it answered.
    expect((await blocksSeen(page)).empty, 'the second visit had its rows from the start').toBeLessThanOrEqual(2);
});
