import { expect, test } from '@playwright/test';
import type { ConsoleMessage, Page } from '@playwright/test';
import {
    addExecutorViaDialog,
    contextChip,
    countLaunches,
    E2E_EXECUTOR,
    E2E_REPO,
    mockExecutors,
    stubLaunch,
    trackRepos,
    withExecutor,
} from './executor.js';
import { queuedThread, routeTreeBudget } from './fixtures/threads.js';
import { stubAttachments } from './fixtures/attachments.js';
import { dragFiles, gradientPng } from './fixtures/files.js';

const SHOTS = 'artifacts/ui';

function watchConsole(page: Page): string[] {
    const problems: string[] = [];
    page.on('console', (msg: ConsoleMessage) => {
        if (msg.type() === 'error') problems.push(`console: ${msg.text()}`);
    });
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('requestfailed', (r) => {
        // A poll the app cancelled itself reports net::ERR_ABORTED: leaving a settings route
        // unmounts its pollers, and `useWorkspace` aborts their fetches through an AbortSignal.
        // That is the cleanup working, not something a member would ever see. The reason is
        // carried on every other failure so the next one reads as itself rather than a bare URL.
        const reason = r.failure()?.errorText ?? 'unknown';
        if (reason === 'net::ERR_ABORTED') return;
        problems.push(`requestfailed: ${r.url()} (${reason})`);
    });
    return problems;
}

/**
 * Open one of the context chips the way a member on a short screen does: scroll it up first. The
 * menu is downward-only (issue 224) and fixed-positioned, so opened near the bottom of a short
 * viewport it lands below the fold.
 */
async function openSelector(page: Page, label: 'Repository' | 'Executor') {
    const trigger = contextChip(page, label);
    await trigger.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await trigger.click();
}

/**
 * Away to Settings through the app's own navigation, and landed. The router renders a navigation as
 * a transition — the URL moves at once, the page later — so a return before Settings is on screen
 * leaves the composer mounted, and nothing re-polls the workspace.
 */
async function detourToSettings(page: Page) {
    await page.locator('.sidenav-link', { hasText: 'Settings' }).click();
    await expect(page).toHaveURL(/\/settings\/organization\/[a-z-]+$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Organization' })).toBeVisible();
}

test.describe('the guided task composer', () => {
    const prompt = (page: Page) => page.getByLabel('What should the agent do?');
    test.beforeEach(({ page }) => withExecutor(page));

    test("the heading starts at the composer column's left edge at every width", async ({ page }) => {
        for (const [width, height] of [
            [1440, 900],
            [390, 844],
        ] as const) {
            await page.setViewportSize({ width, height });
            await page.goto('/tasks/new');
            const heading = (await page
                .getByRole('heading', { level: 1, name: 'What should we work on?' })
                .boundingBox())!;
            const column = (await page.locator('.chat-input').boundingBox())!;
            expect(
                Math.abs(heading.x - column.x),
                `heading x ${heading.x} vs composer x ${column.x} at ${width}`
            ).toBeLessThanOrEqual(2);
        }
    });

    test('No repository launches a task with no repository, branch or workflow', async ({ page }) => {
        const problems = watchConsole(page);
        const launches = countLaunches(page);
        await stubLaunch(page);
        await page.goto('/tasks/new');

        await openSelector(page, 'Repository');
        await page.getByRole('option', { name: 'No repository' }).click();
        await expect(contextChip(page, 'Repository')).toHaveText('No repository');
        await expect(page.getByRole('button', { name: /^Base branch/ })).toHaveCount(0);
        await expect(page.getByRole('button', { name: /^Reusable workflow/ })).toHaveCount(0);

        await prompt(page).fill('plan the release across services');
        await page.screenshot({ path: `${SHOTS}/composer-no-repository.png`, fullPage: true });
        await prompt(page).press('Enter');
        await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}/);
        expect(launches.bodies).toHaveLength(1);
        expect(launches.bodies[0]).toMatchObject({
            command: 'plan the release across services',
            repo: null,
            baseBranch: null,
            workflow: null,
        });
        expect(problems.join('\n')).toBe('');
    });

    test('at 1440×900 the prompt, the chosen repository and executor, and how to send show without scrolling', async ({
        page,
    }) => {
        const problems = watchConsole(page);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto('/tasks/new');

        await expect(page.getByLabel('What should the agent do?')).toBeInViewport({ ratio: 1 });
        await expect(contextChip(page, 'Repository')).toHaveText(E2E_REPO.name);
        await expect(contextChip(page, 'Executor')).toHaveText(E2E_EXECUTOR.name);
        for (const label of ['Repository', 'Executor'] as const) {
            await expect(contextChip(page, label)).toBeInViewport({ ratio: 1 });
        }
        // The round arrow shows on a desktop screen too, and there is no keyboard hint.
        await expect(page.getByRole('button', { name: 'Start task' })).toBeInViewport({ ratio: 1 });
        await expect(page.locator('.chat-input-hint')).toHaveCount(0);
        expect(await page.evaluate(() => window.scrollY)).toBe(0);

        // On a wide screen the context chips share one row: same top, left to right.
        const boxes: { x: number; y: number }[] = [];
        for (const label of ['Repository', 'Executor'] as const) {
            const box = await contextChip(page, label).boundingBox();
            expect(box).not.toBeNull();
            boxes.push(box!);
        }
        expect(boxes[1]!.y).toBeCloseTo(boxes[0]!.y, 0);
        expect(boxes[0]!.x).toBeLessThan(boxes[1]!.x);

        // The prompt opens compact and grows with the request, up to half the viewport. Last,
        // because the growth moves the send hint below the fold.
        const prompt = page.getByLabel('What should the agent do?');
        const before = (await prompt.boundingBox())!.height;
        await prompt.fill(Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join('\n'));
        const grown = (await prompt.boundingBox())!.height;
        expect(grown).toBeGreaterThan(before);
        await prompt.fill(Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join('\n'));
        expect((await prompt.boundingBox())!.height).toBeLessThanOrEqual(900 / 2 + 1);
        expect(problems.join('\n')).toBe('');
    });

    test('at 390px the surface does not overflow the page and Start stays reachable', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 800 });
        await page.goto('/tasks/new');
        const start = page.getByRole('button', { name: 'Start task' });
        await expect(start).toBeVisible();
        // A true circle in a 44px target; return in the field is a new line, not a send.
        const box = (await start.boundingBox())!;
        expect(box.width).toBe(box.height);
        expect(box.height).toBeGreaterThanOrEqual(44);
        await prompt(page).fill('one');
        await prompt(page).press('Enter');
        await expect(prompt(page)).toHaveValue('one\n');
        await expect(page).toHaveURL(/\/tasks\/new/);
        await expect(page.locator('.chat-input')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await page.screenshot({ path: `${SHOTS}/composer-390.png`, fullPage: true });
    });

    test('with no tracked repository Start stays dark and the banner points at Repositories', async ({ page }) => {
        await trackRepos(page, []);
        await page.goto('/tasks/new');
        await page.getByLabel('What should the agent do?').fill('tidy the changelog');
        await page.getByLabel('What should the agent do?').press('Enter');

        const banner = page.locator('.composer .banner-bad');
        await expect(banner).toContainText('No repositories tracked');
        await expect(banner).toContainText('Track a repository in Settings to run a task.');
        await expect(banner.getByRole('link', { name: 'Go to Repositories' })).toHaveAttribute(
            'href',
            /^\/settings\/repos\?return=/
        );
        // Enter went nowhere, and the field names the banner as the reason.
        await expect(page).toHaveURL(/\/tasks\/new/);
        await expect(page.getByLabel('What should the agent do?')).toHaveAttribute(
            'aria-describedby',
            'composer-readiness'
        );
    });

    test('a failed repository read says so and Retry loads the list', async ({ page }) => {
        let failures = 1;
        await page.route('**/api/repos', (route) => {
            if (failures-- > 0) return route.fulfill({ status: 503, json: { error: 'Repositories unavailable' } });
            return route.fallback();
        });
        await page.goto('/tasks/new');

        await expect(page.getByText('Repositories unavailable')).toBeVisible();
        await expect(page.getByText('No repositories tracked')).toHaveCount(0);
        await page.getByRole('button', { name: 'Retry' }).click();
        await expect(contextChip(page, 'Repository')).toHaveText(E2E_REPO.name);
    });

    test('a fresh composer opens without a red banner, counts the request, and blocks it past the limit', async ({
        page,
    }) => {
        const problems = watchConsole(page);
        await page.goto('/tasks/new');

        const composer = page.locator('.composer');
        const field = prompt(page);
        await expect(composer.locator('.composer-counter')).toHaveCount(0);
        await expect(composer.locator('.banner-bad')).toHaveCount(0);
        await expect(field).toHaveAttribute('aria-describedby', 'composer-blocker');

        // The removed example and discard buttons stay gone; each chip explains itself in its open listbox.
        await expect(composer.getByRole('button', { name: 'Try an example' })).toHaveCount(0);
        await expect(composer.getByRole('button', { name: 'Discard draft' })).toHaveCount(0);
        await expect(composer.getByRole('button', { name: /^About / })).toHaveCount(0);
        await contextChip(page, 'Repository').click();
        await expect(page.getByText('The codebase the task runs in.')).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/composer-help.png`, fullPage: true });
        await page.keyboard.press('Escape');
        await expect(page.getByText('The codebase the task runs in.')).toHaveCount(0);
        await contextChip(page, 'Executor').click();
        await expect(page.getByText('The configured agent environment')).toBeVisible();
        await page.keyboard.press('Escape');

        await field.fill('x'.repeat(16_385));
        await expect(composer.locator('.composer-counter.is-over')).toHaveText('16,385 / 16,384');
        await expect(composer.locator('.banner-bad')).toContainText('Request too long');
        await expect(field).toHaveAttribute('aria-describedby', 'composer-prompt-count composer-readiness');
        await field.press('Enter');
        await expect(page).toHaveURL(/\/tasks\/new/);
        await page.screenshot({ path: `${SHOTS}/composer-too-long.png`, fullPage: true });
        expect(problems.join('\n')).toBe('');
    });

    test('the composer has no Title field', async ({ page }) => {
        await page.goto('/tasks/new');
        await expect(page.getByLabel('What should the agent do?')).toBeVisible();
        await expect(page.getByLabel('Title (optional)')).toHaveCount(0);
    });

    for (const width of [1440, 390] as const) {
        test(`at ${width} wide, focusing the prompt brightens its border without moving any box`, async ({ page }) => {
            await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
            await page.goto('/tasks/new');
            const prompt = page.getByLabel('What should the agent do?');
            await expect(prompt).toBeVisible();
            const surface = page.locator('.chat-input');
            const read = (target: typeof surface) =>
                target.evaluate((el) => {
                    const box = el.getBoundingClientRect();
                    const style = getComputedStyle(el);
                    return {
                        box: [box.x, box.y, box.width, box.height],
                        borderColor: style.borderColor,
                        borderWidth: style.borderWidth,
                        outlineStyle: style.outlineStyle,
                    };
                });

            await page.screenshot({ path: `${SHOTS}/composer-compact-idle-${width}.png` });
            const idle = { surface: await read(surface), prompt: await read(prompt) };
            await prompt.focus();
            const focused = { surface: await read(surface), prompt: await read(prompt) };
            await page.screenshot({ path: `${SHOTS}/composer-compact-focused-${width}.png` });

            expect(focused.surface.box).toEqual(idle.surface.box);
            expect(focused.prompt.box).toEqual(idle.prompt.box);
            expect(focused.prompt.borderWidth).toBe(idle.prompt.borderWidth);
            // The cue is the field's own border, a step brighter; a 1px outline drawn on that
            // border keeps a ring on the focused element for the keyboard matrix.
            expect(focused.prompt.borderColor).not.toBe(idle.prompt.borderColor);
            expect(focused.prompt.outlineStyle).toBe('solid');
            expect(idle.prompt.outlineStyle).toBe('none');
            expect(focused.surface.outlineStyle).toBe('none');
        });
    }
});

test.describe('the draft survives the configuration detour (F1)', () => {
    const prompt = (page: Page) => page.getByLabel('What should the agent do?');

    test('add an executor in Settings, come back, and launch once with everything restored', async ({ page }) => {
        const problems = watchConsole(page);
        const held = await mockExecutors(page, [], [E2E_REPO]);
        const launches = countLaunches(page);
        await stubLaunch(page);
        await page.goto('/tasks/new');

        const composer = page.locator('.composer');
        await prompt(page).fill('fix the login crash');

        // No executor: the one red banner, with the way to fix it.
        const banner = composer.locator('.banner-bad');
        await expect(banner).toContainText('No executor configured');
        await page.screenshot({ path: `${SHOTS}/composer-missing-executor.png`, fullPage: true });
        await banner.getByRole('link', { name: 'Add an executor in Settings' }).click();

        await expect(page).toHaveURL(/\/settings\/providers\?return=\/tasks\/new$/);
        await expect(page.getByText('You have a task draft in progress.')).toBeVisible();
        // Guided setup: a name alone saves the provider's first model — no JSON typed (issue 261).
        await addExecutorViaDialog(page, 'fresh-executor');
        expect(held.executors).toEqual([
            expect.objectContaining({ name: 'fresh-executor', config: { model: 'claude-sonnet-e2e' } }),
        ]);
        await expect(page.getByText('You have a task draft in progress.')).toBeVisible();
        await page.getByRole('link', { name: 'Back to new task' }).click();

        // Everything as it was left, and the new executor chosen by the composer's own autoselect.
        await expect(prompt(page)).toHaveValue('fix the login crash');
        await expect(contextChip(page, 'Executor')).toHaveText('fresh-executor');
        await expect(composer.locator('.banner-bad')).toHaveCount(0);
        // Nothing launches on its own: the return only restores.
        expect(launches.bodies).toHaveLength(0);

        await prompt(page).press('Enter');
        await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}/);
        expect(launches.bodies).toHaveLength(1);
        expect(launches.bodies[0]).toMatchObject({
            command: 'fix the login crash',
            executor: 'fresh-executor',
            repo: `${E2E_REPO.owner}/${E2E_REPO.name}`,
        });
        expect(launches.bodies[0]).toMatchObject({ workflow: null });
        expect(problems.join('\n')).toBe('');
    });

    test('Cancel in Settings comes back to the same draft', async ({ page }) => {
        await mockExecutors(page, []);
        const launches = countLaunches(page);
        await page.goto('/tasks/new');

        const composer = page.locator('.composer');
        await prompt(page).fill('tidy the changelog');

        await composer.getByRole('link', { name: 'Add an executor in Settings' }).click();
        await page
            .getByRole('button', { name: /^Add executor on / })
            .first()
            .click();
        await page.getByRole('dialog', { name: 'Add executor' }).getByRole('button', { name: 'Cancel' }).click();
        await page.getByRole('link', { name: 'Back to new task' }).click();

        await expect(prompt(page)).toHaveValue('tidy the changelog');
        await expect(composer.locator('.banner-bad')).toContainText('No executor configured');
        expect(launches.bodies).toHaveLength(0);
    });

    test('adding an executor from the composer detour keeps the existing default', async ({ page }) => {
        // Creation alone never moves the default (issue 261): the whole-list PUT carries the
        // flagged row through unchanged, and the new row arrives unflagged.
        // The dialog's config read validates each row's shape, gate-repair budget included.
        const held = await mockExecutors(page, [
            { ...E2E_EXECUTOR, gateFixRounds: 3, config: { model: 'sonnet', keep: 1 } },
        ]);
        await page.goto('/settings/providers?return=/tasks/new');
        await addExecutorViaDialog(page, 'second');
        expect(held.executors).toEqual([
            expect.objectContaining({ name: E2E_EXECUTOR.name, config: { model: 'sonnet', keep: 1 } }),
            expect.objectContaining({ name: 'second', config: { model: 'claude-sonnet-e2e' } }),
        ]);
        await expect(page.getByText('You have a task draft in progress.')).toBeVisible();
        await page.getByRole('link', { name: 'Back to new task' }).click();
        await expect(contextChip(page, 'Executor')).toHaveText(E2E_EXECUTOR.name);
    });

    test('an executor deleted while away is named in a notice, and the request text is kept', async ({ page }) => {
        const problems = watchConsole(page);
        const held = await mockExecutors(page, [
            { ...E2E_EXECUTOR, config: {} },
            {
                name: 'doomed',
                type: E2E_EXECUTOR.type,
                createdAt: E2E_EXECUTOR.createdAt,
                config: {},
            },
        ]);
        await page.goto('/tasks/new');

        await prompt(page).fill('fix the login crash');
        await openSelector(page, 'Executor');
        await page.getByRole('option', { name: 'doomed' }).click();

        // Away and back through the app's own navigation — a reload is a fresh start by design —
        // with the chosen profile deleted in between.
        await detourToSettings(page);
        held.executors = held.executors.filter((row) => row.name !== 'doomed');
        // The clamp, and the notice that names it, are driven by the workspace answer — not by the
        // return itself. Wait for the answer that has actually dropped the profile: on a slower
        // board the first one back can still carry it, and asserting before it lands races.
        const withoutDoomed = page.waitForResponse(async (response) => {
            if (new URL(response.url()).pathname !== '/api/workspace') return false;
            const body = (await response.json().catch(() => null)) as { executors?: { name: string }[] } | null;
            return body !== null && (body.executors ?? []).every((row) => row.name !== 'doomed');
        });
        await page.goBack();
        await withoutDoomed;

        const notice = page.locator('.composer-notices');
        await expect(notice).toContainText(`Executor ‘doomed’ is no longer available — ${E2E_EXECUTOR.name} selected.`);
        await expect(prompt(page)).toHaveValue('fix the login crash');
        await expect(contextChip(page, 'Executor')).toHaveText(E2E_EXECUTOR.name);
        await page.screenshot({ path: `${SHOTS}/composer-restored-notice.png`, fullPage: true });
        await notice.getByRole('button', { name: 'Dismiss' }).click();
        await expect(notice).toHaveCount(0);
        await expect(prompt(page)).toHaveValue('fix the login crash');
        expect(problems.join('\n')).toBe('');
    });

    test('a chosen executor and repository come back as chosen, before the workspace poll answers', async ({
        page,
    }) => {
        // The two choices a fresh composer would pick differently: a non-default executor and the
        // second repository. The return remounts the tasks area, so the workspace poll starts over
        // — while it is pending the page hands in an empty executor list, which must not clamp the
        // held choice away. Workflows are dormant, so no workflow list is asked for at all.
        const problems = watchConsole(page);
        await mockExecutors(
            page,
            [
                { ...E2E_EXECUTOR, config: {} },
                {
                    name: 'heavy',
                    type: E2E_EXECUTOR.type,
                    createdAt: E2E_EXECUTOR.createdAt,
                    config: {},
                },
            ],
            [
                { owner: 'acme', name: 'web' },
                { owner: 'acme', name: 'api' },
            ]
        );
        await page.goto('/tasks/new');

        await prompt(page).fill('fix the login crash');
        await openSelector(page, 'Executor');
        await page.getByRole('option', { name: 'heavy' }).click();
        await openSelector(page, 'Repository');
        await page.getByRole('option', { name: 'acme/api' }).click();
        await expect(contextChip(page, 'Repository')).toHaveText('api');

        await detourToSettings(page);
        // Hold the workspace poll back on return, so the pending window is real rather than a race.
        let releasePoll: () => void = () => {};
        const pollHeld = new Promise<void>((resolve) => {
            releasePoll = resolve;
        });
        await page.route('**/api/workspace', async (route) => {
            await pollHeld;
            await route.fallback();
        });
        const workflowReads: string[] = [];
        page.on('request', (request) => {
            const url = new URL(request.url());
            if (url.pathname === '/api/workflows') workflowReads.push(url.search);
        });
        // The pending window only exists once the remounted poll has actually asked. Waiting for
        // the request — which the route above holds — is what makes it deterministic; asserting
        // the text straight after the return races a board that answers sooner.
        const polled = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/workspace');
        await page.goBack();
        await polled;
        await expect(page.getByText('Loading your workspace…')).toBeVisible();
        releasePoll();

        await expect(prompt(page)).toHaveValue('fix the login crash');
        await expect(contextChip(page, 'Executor')).toHaveText('heavy');
        await expect(contextChip(page, 'Repository')).toHaveText('api');
        await expect(page.locator('.composer-notices')).toHaveCount(0);
        expect(workflowReads).toEqual([]);
        expect(problems.join('\n')).toBe('');
    });

    test('a return link to anywhere but the composer is ignored', async ({ page }) => {
        await page.goto('/settings/providers?return=https://evil.example');
        await expect(page.getByRole('heading', { name: 'Providers and executors' })).toBeVisible();
        await expect(page.getByText('You have a task draft in progress.')).toHaveCount(0);
    });
});

test.describe('attachments in the composer', () => {
    test.beforeEach(async ({ page }) => {
        await withExecutor(page);
        await trackRepos(page, [E2E_REPO]);
        await stubLaunch(page);
    });

    const prompt = (page: Page) => page.getByLabel('What should the agent do?');
    const chips = (page: Page) => page.getByRole('list', { name: 'Attached files' });
    const file = (name: string) => ({ name, mimeType: 'text/plain', buffer: Buffer.from('hello') });

    test('the picker, a drop and a paste each add a chip; a failed upload retries', async ({ page }) => {
        const problems = watchConsole(page);
        const board = await stubAttachments(page, { failFirst: ['flaky.txt'] });
        await page.goto('/tasks/new');
        await prompt(page).fill('use the files');

        await page.getByLabel('Attach files', { exact: true }).setInputFiles(file('picked.txt'));
        await expect(chips(page).getByText('picked.txt')).toBeVisible();

        await page.evaluate(() => {
            const data = new DataTransfer();
            data.items.add(new File(['x'], 'dropped.txt', { type: 'text/plain' }));
            document
                .querySelector('.chat-input')!
                .dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
        });
        await expect(chips(page).getByText('dropped.txt')).toBeVisible();

        await prompt(page).evaluate((box) => {
            const data = new DataTransfer();
            data.items.add(new File(['x'], 'pasted.txt', { type: 'text/plain' }));
            box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        });
        await expect(chips(page).getByText('pasted.txt')).toBeVisible();

        await page.getByLabel('Attach files', { exact: true }).setInputFiles(file('flaky.txt'));
        const blocker = page.locator('#composer-blocker');
        await expect(chips(page).getByText('Failed: Storage is busy, try again')).toBeVisible();
        await expect(blocker).toHaveText('Remove or retry the failed files to continue.');
        await page.getByRole('button', { name: 'Retry flaky.txt' }).click();
        await expect(chips(page).getByText('Ready')).toHaveCount(4);
        await expect(blocker).toHaveText('');
        expect(board.uploads.filter((name) => name === 'flaky.txt')).toHaveLength(2);
        await page.screenshot({ path: `${SHOTS}/composer-attachments.png`, fullPage: true });
        // The one 503 is the failure this test injects; anything else is a problem.
        expect(problems).toEqual([
            'console: Failed to load resource: the server responded with a status of 503 (Service Unavailable)',
        ]);
    });

    test('a chosen image shows its thumbnail, beside a text file, in both themes', async ({ page }) => {
        await stubAttachments(page);
        await page.goto('/tasks/new');
        await prompt(page).fill('look at the picture');
        await page
            .getByLabel('Attach files', { exact: true })
            .setInputFiles([
                { name: 'shot.png', mimeType: 'image/png', buffer: gradientPng() },
                file('a-rather-long-file-name-for-notes.txt'),
            ]);
        await expect(chips(page).getByText('Ready')).toHaveCount(2);
        // The thumbnail is a blob: object URL; the page's CSP must let it load.
        await expect
            .poll(() =>
                chips(page)
                    .locator('img.attachment-thumb')
                    .evaluate((i: HTMLImageElement) => i.naturalWidth)
            )
            .toBeGreaterThan(0);
        for (const theme of ['light', 'dark']) {
            await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
            await page.screenshot({ path: `${SHOTS}/composer-attachment-tiles_${theme}.png`, fullPage: true });
        }
        await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    });

    test('a drop anywhere on the page, not only the input, attaches; the overlay shows while dragging', async ({
        page,
    }) => {
        await stubAttachments(page);
        await page.goto('/tasks/new');
        const zone = page.locator('.task-compose');
        const overlay = zone.getByText('Drop files to attach');
        // The card around the input is the drop zone: a drop on the input attaches.
        const label = prompt(page);
        await expect(overlay).toHaveCount(0);
        await dragFiles(label, 'dragenter', ['card.txt']);
        await expect(overlay).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/composer-drop-overlay.png`, fullPage: true });
        await dragFiles(label, 'dragleave', ['card.txt']);
        await expect(overlay).toHaveCount(0);

        await dragFiles(label, 'dragenter', ['card.txt']);
        await dragFiles(label, 'drop', ['card.txt']);
        await expect(chips(page).getByText('card.txt')).toBeVisible();
        await expect(overlay).toHaveCount(0);
    });

    test('a file dropped outside the card, on the heading or the sidebar, neither navigates nor attaches', async ({
        page,
    }) => {
        await stubAttachments(page);
        await page.goto('/tasks/new');
        await prompt(page).fill('keep this draft');
        for (const target of [
            page.getByRole('heading', { name: 'What should we work on?' }),
            page.locator('.sidenav').first(),
        ]) {
            await dragFiles(target, 'dragover', ['stray.txt']);
            const notCancelled = await target.evaluate((node) => {
                const data = new DataTransfer();
                data.items.add(new File(['x'], 'stray.txt', { type: 'text/plain' }));
                return node.dispatchEvent(
                    new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true })
                );
            });
            expect(notCancelled).toBe(false);
        }
        await expect(page).toHaveURL(/\/tasks\/new$/);
        await expect(prompt(page)).toHaveValue('keep this draft');
        await expect(chips(page)).toHaveCount(0);
    });

    test('the Settings round trip keeps the files, and the launch carries both ids', async ({ page }) => {
        const board = await stubAttachments(page);
        const launches = countLaunches(page);
        await page.goto('/tasks/new');
        await prompt(page).fill('review these');
        await page.getByLabel('Attach files', { exact: true }).setInputFiles([file('one.txt'), file('two.txt')]);
        await expect(chips(page).getByText('Ready')).toHaveCount(2);

        await detourToSettings(page);
        await page.goBack();
        await expect(prompt(page)).toHaveValue('review these');
        await expect(chips(page).getByText('one.txt')).toBeVisible();
        await expect(chips(page).getByText('Ready')).toHaveCount(2);

        await prompt(page).press('Enter');
        await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}/);
        expect(launches.bodies).toHaveLength(1);
        expect(launches.bodies[0]).toMatchObject({
            command: 'review these',
            attachments: [board.ids.get('one.txt'), board.ids.get('two.txt')],
        });
    });
});

/** The board's branch listing, answered per `q` and `cursor`; every request is recorded. */
async function stubBranches(page: Page, failing = false): Promise<{ queries: (string | null)[] }> {
    const seen = { queries: [] as (string | null)[] };
    await page.route('**/api/repos/*/*/branches*', (route) => {
        const url = new URL(route.request().url());
        seen.queries.push(url.searchParams.get('q'));
        if (failing) return route.fulfill({ status: 503, json: { error: 'GitHub is unreachable' } });
        const q = url.searchParams.get('q');
        const cursor = url.searchParams.get('cursor');
        if (q === 'rel')
            return route.fulfill({ json: { branches: ['release/1.0'], cursor: null, defaultBranch: 'main' } });
        if (cursor === 'p2') {
            return route.fulfill({ json: { branches: ['feature/beta'], cursor: null, defaultBranch: 'main' } });
        }
        return route.fulfill({ json: { branches: ['main', 'feature/alpha'], cursor: 'p2', defaultBranch: 'main' } });
    });
    return seen;
}

const branchChip = (page: Page) => page.getByRole('button', { name: /^Base branch/ });
const branchSearch = (page: Page) => page.getByRole('combobox', { name: 'Search base branch' });

test.describe('the base branch and the skill menu', () => {
    const prompt = (page: Page) => page.getByLabel('What should the agent do?');
    test.beforeEach(({ page }) => withExecutor(page));

    test('searches, loads more and picks a non-default branch; the queued task reports it', async ({ page }) => {
        const problems = watchConsole(page);
        await stubLaunch(page);
        await page.route('**/api/jobs/*/thread*', (route) =>
            route.fulfill({
                json: { jobs: queuedThread.map((job) => ({ ...job, baseBranch: 'release/1.0' })) },
            })
        );
        await routeTreeBudget(page);
        const seen = await stubBranches(page);
        const launches = countLaunches(page);
        await page.goto('/tasks/new');

        await branchChip(page).scrollIntoViewIfNeeded();
        await branchChip(page).click();
        await expect(branchSearch(page)).toBeFocused();
        await expect(page.getByRole('option', { name: 'Default (main)' })).toBeVisible();
        await page.getByRole('option', { name: 'Load more' }).click();
        await expect(page.getByRole('option', { name: 'feature/beta' })).toBeVisible();
        await expect(page.getByRole('option', { name: 'feature/alpha' })).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/composer-branch-list.png` });

        await branchSearch(page).fill('rel');
        await expect(page.getByRole('option', { name: 'release/1.0' })).toBeVisible();
        await expect(page.getByRole('option', { name: 'feature/beta' })).toHaveCount(0);
        // Typed text is a search, never the value: nothing is committed until an option is picked.
        await page.keyboard.press('Escape');
        await expect(branchChip(page)).toHaveText('Default');
        await branchChip(page).click();
        await expect(branchSearch(page)).toHaveValue('');
        expect(seen.queries.filter((q) => q !== null)).toEqual(['rel']);

        // The reopened list is the unsearched first page, so the branch is found by searching again.
        await branchSearch(page).fill('rel');
        await page.getByRole('option', { name: 'release/1.0' }).click();
        await expect(branchChip(page)).toHaveText('release/1.0');
        await page.screenshot({ path: `${SHOTS}/composer-branch-picked.png` });

        await prompt(page).fill('ship it');
        await prompt(page).press('Enter');
        await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}/);
        expect(launches.bodies).toHaveLength(1);
        expect(launches.bodies[0]).toMatchObject({ command: 'ship it', baseBranch: 'release/1.0' });
        // The task page's Task activity tile carries it; the tile starts shut.
        await page.locator('.task-activity > summary').click();
        await expect(page.locator('.task-activity').getByText('Base branch')).toBeVisible();
        await expect(page.locator('.task-activity').getByText('release/1.0')).toBeVisible();
        expect(problems).toEqual([]);
    });

    test('/ menu inserts a skill token that stays in the prompt', async ({ page }) => {
        await stubLaunch(page);
        await page.route('**/api/repos/*/*/skills*', (route) =>
            route.fulfill({
                json: {
                    skills: [
                        { name: 'review', description: 'Review the change', source: 'builtin' },
                        { name: 'release-notes', description: 'Write the notes', source: 'repo' },
                    ],
                    repoError: null,
                    unreadable: [],
                },
            })
        );
        const launches = countLaunches(page);
        await page.goto('/tasks/new');

        await prompt(page).click();
        await page.keyboard.type('please /re');
        const menu = page.getByRole('listbox', { name: 'Skills' });
        await expect(menu.getByRole('option')).toHaveCount(2);
        await page.screenshot({ path: `${SHOTS}/composer-skill-menu.png` });

        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await expect(prompt(page)).toHaveValue('please /release-notes ');
        await expect(menu).toHaveCount(0);

        await page.keyboard.type('and /rev');
        await page.getByRole('option', { name: /^\/review/ }).click();
        await expect(prompt(page)).toHaveValue('please /release-notes and /review ');

        await prompt(page).press('Enter');
        await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}/);
        expect(launches.bodies[0]).toMatchObject({
            command: 'please /release-notes and /review ',
            skills: ['review'],
        });
    });

    test('the / menu reads the repository skills for the selected executor and re-reads when it changes', async ({
        page,
    }) => {
        await mockExecutors(page, [
            { ...E2E_EXECUTOR, config: {} },
            { name: 'other', type: E2E_EXECUTOR.type, createdAt: E2E_EXECUTOR.createdAt, config: {} },
        ]);
        const reads: URL[] = [];
        await page.route('**/api/repos/*/*/skills*', (route) => {
            reads.push(new URL(route.request().url()));
            return route.fulfill({
                json: {
                    skills: [{ name: 'review', description: 'Review the change', source: 'builtin' }],
                    repoError: null,
                    unreadable: [],
                },
            });
        });
        await page.goto('/tasks/new');
        await prompt(page).click();
        await page.keyboard.type('/re');
        await expect(page.getByRole('listbox', { name: 'Skills' }).getByRole('option')).toHaveCount(1);
        expect(reads.at(-1)?.searchParams.get('executor')).toBe(E2E_EXECUTOR.name);
        expect(reads.at(-1)?.searchParams.get('executorScope')).toBe('user');

        await page.keyboard.press('Escape');
        await prompt(page).fill('');
        await openSelector(page, 'Executor');
        await page.getByRole('option', { name: 'other' }).click();
        await prompt(page).click();
        await page.keyboard.type('/re');
        await expect(page.getByRole('listbox', { name: 'Skills' }).getByRole('option')).toHaveCount(1);
        await expect.poll(() => reads.at(-1)?.searchParams.get('executor')).toBe('other');
    });

    test('branch list failure shows an error, not an empty picker', async ({ page }) => {
        await stubBranches(page, true);
        await page.goto('/tasks/new');
        await branchChip(page).scrollIntoViewIfNeeded();
        await branchChip(page).click();
        await expect(branchSearch(page)).toBeFocused();
        await expect(page.getByRole('alert')).toHaveText('GitHub is unreachable');
        await expect(page.getByText('No matching branches')).toHaveCount(0);
        await expect(page.getByRole('option', { name: 'Retry' })).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/composer-branch-error.png` });
    });
});
