import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { FORBIDDEN, useTheme, watchConsole } from './page-health.js';
import { COMPOSER_SHOT, DASHBOARD_SHOT, ENTRY_SHOTS, INBOX_SHOT, SETTINGS_SHOTS, SLOW, type Shot } from './routes.js';
import { THEMES } from './screenshot-matrix.js';
import { controlsOutsideViewport, noHorizontalOverflow } from './viewport.js';

/**
 * The route × state × theme × width regression matrix, read from the DOM (no screenshots, no
 * baselines). matrix.spec.ts walks overflow per width in one theme and the assistive passes;
 * the org page's states are org-states.spec.ts's. This file fills what none of them assert:
 *
 *  - every major open-board route in the LIGHT theme as well, at desktop and phone width, with the
 *    same fit contract (no page overflow, no control past the viewport, no NaN/undefined text) and
 *    a clean console;
 *  - the loading and error states of the routes whose read can be held or refused: loading is
 *    never an alert, an error is always one (a refused read never passes for an empty page), and
 *    both fit the viewport.
 *
 * Tagged `@nightly` (about five minutes for the matrix): `npm run verify:ui:nightly` runs it.
 *
 * Every id comes from the board or a fixture; the forced failures are the only console errors
 * expected, and each cell names them.
 */

const WIDTHS = [1440, 390] as const;
const HEIGHT = 900;

/** What every settled cell must satisfy, whatever its state. */
async function assertFits(page: Page, width: number): Promise<void> {
    await noHorizontalOverflow(page);
    expect(await controlsOutsideViewport(page, width), 'controls past the viewport').toEqual([]);
    const text = await page.locator('main').innerText();
    for (const token of FORBIDDEN) expect(text, `page contains ${token}`).not.toContain(token);
}

/** A refused read the test forced on purpose logs a failed-resource console error; nothing else may. */
const unexpected = (problems: string[]) =>
    problems.filter((problem) => !/Failed to load resource: the server responded with a status of 500/.test(problem));

interface Cell {
    label: string;
    shot: Shot;
}

async function walk(page: Page, cell: Cell, width: number, theme: (typeof THEMES)[number]) {
    await page.setViewportSize({ width, height: HEIGHT });
    const ready = await cell.shot.open(page);
    await expect(ready).toBeVisible({ timeout: SLOW });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.evaluate(() => document.fonts.ready);
    await assertFits(page, width);
}

/** Settled pages, both themes. The anonymous entry pages need no sign-in; the signed-in account does. */
const SETTLED: readonly Cell[] = [
    DASHBOARD_SHOT,
    INBOX_SHOT,
    COMPOSER_SHOT,
    ...SETTINGS_SHOTS,
    ...ENTRY_SHOTS.filter((shot) => shot.route !== 'account'),
].map((shot) => ({ label: `${shot.route}/${shot.state}`, shot }));

/** A route whose primary read the matrix can hold (loading) or refuse (error). */
interface Held {
    route: string;
    path: string;
    read: RegExp;
    /** The polite status the held read shows while it waits, when the page holds a skeleton. */
    loading?: string;
}

const HELD: readonly Held[] = [
    { route: 'dashboard', path: '/', read: /\/api\/stats/ },
    { route: 'inbox', path: '/tasks', read: /\/api\/tasks/, loading: 'Loading tasks…' },
    { route: 'settings-repos', path: '/settings/repos', read: /\/api\/repos/, loading: 'Loading environment…' },
    { route: 'settings-workspace', path: '/settings/workspace', read: /\/api\/env/, loading: 'Loading environment…' },
    {
        route: 'settings-providers',
        path: '/settings/providers',
        read: /\/api\/workspace(\?|$)/,
        loading: 'Loading providers and executors…',
    },
    {
        route: 'settings-integrations',
        path: '/settings/integrations',
        read: /\/api\/connections/,
        loading: 'Loading integrations…',
    },
    {
        route: 'settings-organization',
        path: '/settings/organization',
        read: /\/api\/env/,
        loading: 'Loading environment…',
    },
];

for (const theme of THEMES) {
    test.describe(`settled routes, ${theme}`, { tag: '@nightly' }, () => {
        test.beforeEach(async ({ page }) => {
            await useTheme(page, theme);
        });

        for (const cell of SETTLED) {
            test(`${cell.label} fits at desktop and phone width with a clean console`, async ({ page }) => {
                const problems = watchConsole(page);
                for (const width of WIDTHS) {
                    await page.unrouteAll({ behavior: 'ignoreErrors' });
                    await walk(page, cell, width, theme);
                }
                expect(problems).toEqual([]);
            });
        }
    });

    test.describe(`held and refused reads, ${theme}`, { tag: '@nightly' }, () => {
        test.beforeEach(async ({ page }) => {
            await useTheme(page, theme);
        });

        for (const held of HELD) {
            test(`${held.route}: a held read is never an alert, a refused one always is`, async ({ page }) => {
                const problems = watchConsole(page);
                for (const width of WIDTHS) {
                    await page.setViewportSize({ width, height: HEIGHT });

                    // Loading: the read never answers, so the page must hold its place without alarming.
                    await page.unrouteAll({ behavior: 'ignoreErrors' });
                    await page.route(held.read, () => new Promise(() => {}));
                    await page.goto(held.path);
                    await expect(page.locator('main')).toBeVisible({ timeout: SLOW });
                    await expect(page.getByRole('alert'), 'loading is not an error').toHaveCount(0);
                    if (held.loading !== undefined) {
                        await expect(
                            page.getByRole('status').filter({ hasText: held.loading }),
                            'a held read is a polite status'
                        ).toHaveCount(1, { timeout: SLOW });
                    }
                    await assertFits(page, width);

                    // Error: the read is refused, so the page must say so — an error never reads as empty.
                    await page.unrouteAll({ behavior: 'ignoreErrors' });
                    await page.route(held.read, (route) =>
                        route.fulfill({ status: 500, json: { error: 'Matrix refusal' } })
                    );
                    await page.goto(held.path);
                    await expect(page.getByRole('alert').first(), 'a refused read is announced').toBeVisible({
                        timeout: SLOW,
                    });
                    await assertFits(page, width);
                }
                expect(unexpected(problems)).toEqual([]);
            });
        }
    });
}
