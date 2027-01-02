import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { ADMIN_ROLE } from '@factory-ai/core/contract';
import type { AgentView } from '@factory-ai/core/contract';
import { failedGateThread } from './fixtures/threads.js';
import { wrappedButtons } from './page-health.js';
import { setRole } from './roles.js';
import { throughSignIn } from './signin.js';

/**
 * The workspace section of Settings, the repositories section that lists the tracked repositories,
 * and the one failure that shows up only in production.
 *
 * On the `auth` project, because every route here needs a signed-in member — and because the
 * `chromium` project is the visual regression check for the dashboard and should not churn over
 * this.
 *
 * The server here is the offline entry, with no GitHub App credential; the stored fallback
 * reports the seed's one repository (SEED_REPO, scoped to the caller's org) as the tracked list.
 * The board keeps no checkouts, so neither page carries checkout state. The repositories page's
 * Configure is web/test/repository-selection.dom.test.tsx's and the executor dialog is
 * web/test/executor-dialog.dom.test.tsx's.
 */

const SHOTS = 'artifacts/ui';

const PHONE_AGENT: AgentView = {
    id: 'phone-agent',
    slug: 'triage',
    name: 'Triage',
    description: 'Looks at a new issue and files the first reply.',
    promptTemplate: 'Look at {{param.issue}}',
    params: [{ name: 'issue', type: 'string', required: true, untrusted: false }],
    repos: ['acme/web'],
    repo: 'acme/web',
    baseBranch: null,
    executor: 'e2e-org-executor',
    skills: [],
    model: null,
    botUserId: null,
    access: 'write',
    enabled: true,
    createdBy: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
};

async function signedIn(page: Page) {
    // The shared helper: through the selection screen on the run's first sign-in, straight in
    // after it (the stored choice is the choice).
    await throughSignIn(page);
}

test('reloading /settings/workspace directly serves the app rather than a 404', async ({ page }) => {
    /*
     * THE reason this file exists.
     *
     * A client-side route only breaks on a real server: Vite has its own history fallback, so this
     * would pass in `npm run dev` and fail in the baked image, where the API serves the SPA. The
     * document must also be open — the wall is on /api/*, never on index.html — which is why the
     * status is asserted before anything renders.
     */
    // Signed out first — a fresh context has no session: the deep link gets the gate, not a 404.
    const anonymous = await page.goto('/settings/workspace');
    expect(anonymous?.status()).toBe(200);
    await expect(page.locator('.login-gate')).toBeVisible();

    await signedIn(page);

    const response = await page.goto('/settings/workspace');
    expect(response?.status()).toBe(200);
    // The 200 + shell is the deep-link contract; the heading proves the route resolved to the
    // workspace section and not the catch-all. exact: the section's own h2 ("Workspace variables")
    // would otherwise match alongside the page h1 (issue 190).
    await expect(page.getByRole('heading', { name: 'Workspace', exact: true })).toBeVisible();
    await expect(page.locator('.sidenav')).toBeVisible();
});
test('the workspace page carries no checkout state; the repositories page lists what the board tracks', async ({
    page,
}) => {
    await signedIn(page);
    await page.goto('/settings/workspace');
    await expect(page.getByRole('heading', { name: 'Workspace', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Workspace variables' }).first()).toBeVisible({ timeout: 60_000 });
    const workspaceText = await page.locator('main').innerText();
    for (const gone of ['Manage repository checkouts', 'Nothing checked out', 'workspace root', 'ORG_WORKSPACE_ROOT']) {
        expect(workspaceText, gone).not.toContain(gone);
    }
    await page.screenshot({ path: `${SHOTS}/settings-workspace.png`, fullPage: true });

    await page.goto('/settings/repos');
    const tracked = page.getByRole('region', { name: 'Tracked repositories' });
    await expect(tracked).toBeVisible();
    await expect(tracked.locator('.row-link-target').first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole('button', { name: 'Save selection' })).toHaveCount(0);
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    const reposText = await page.locator('main').innerText();
    for (const gone of ['Checkout status', 'Last commit', 'ORG_WORKSPACE_ROOT', 'Not checked out']) {
        expect(reposText, gone).not.toContain(gone);
    }
    // The compact table keeps its cells in the sans face: branch and the repository name never inherit the
    // monospace the shared table once gave non-first cells.
    const firstRow = tracked.locator('tbody tr').first();
    for (const target of [firstRow.locator('td[data-label="Branch"]'), firstRow.locator('.row-link-target')]) {
        expect(await target.evaluate((node) => getComputedStyle(node).fontFamily)).not.toMatch(
            /IBM Plex Mono|monospace/
        );
    }
    // The name starts on its column header's text edge, and a hovered row paints no second box behind it.
    const name = firstRow.locator('.row-link-target');
    const textEdge = (node: Element) =>
        node.getBoundingClientRect().left + parseFloat(getComputedStyle(node).paddingLeft);
    const header = await tracked.locator('thead th').first().evaluate(textEdge);
    expect(Math.abs((await name.evaluate(textEdge)) - header)).toBeLessThanOrEqual(1);
    await name.hover();
    await expect(name).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await page.screenshot({ path: `${SHOTS}/settings-repos-tracked.png`, fullPage: true });
});

test('no settings action word wraps at 1024px', async ({ page }) => {
    // The acceptance (issue 282, PLAN §7.4): at a 1024px window, every button in the page region
    // keeps its label on one line — a wrapped "Config / ure" reads as two words and a broken row.
    await signedIn(page);
    await page.setViewportSize({ width: 1024, height: 800 });

    /** Labels whose text runs over more than one line box, among the visible buttons in main. */
    const wrapped = () =>
        page.locator('main').evaluate((main) =>
            // Tabs pair a label with a count pill, two boxes whose tops differ by design; a row's name is a name, not an action word.
            [...main.querySelectorAll<HTMLButtonElement>('button:not([role="tab"]):not(.row-link-target)')]
                .filter((button) => button.offsetParent !== null && button.textContent?.trim())
                .filter((button) => {
                    const range = document.createRange();
                    range.selectNodeContents(button);
                    const tops = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top)));
                    return tops.size > 1;
                })
                .map((button) => button.textContent?.trim())
        );

    for (const [path, ready] of [
        ['/settings/organization/variables', 'Organization variables'],
        ['/settings/workspace', 'Workspace variables'],
        ['/settings/providers', 'Providers and executors'],
    ] as const) {
        await page.goto(path);
        await expect(page.getByRole('heading', { name: ready }).first()).toBeVisible({ timeout: 60_000 });
        expect(await wrapped(), path).toEqual([]);
    }

    // The repositories page with its detail open: the table's repository name and the repository
    // editor's footer share the narrowed width.
    await page.goto('/settings/repos');
    await page.locator('.repo-table .row-link-target').first().click();
    const detailHeading = page.getByRole('heading', { name: /^Selected repository:/ });
    await expect(detailHeading).toBeVisible({ timeout: 60_000 });
    await expect(detailHeading).toBeFocused();
    // The repository's variables editor sits under the heading, titled by the repository.
    await expect(page.locator('section.env-editor')).toHaveCount(1);
    expect(await wrapped(), '/settings/repos').toEqual([]);
    await page.screenshot({ path: `${SHOTS}/settings-repos-1024.png`, fullPage: true });
});

test('the workspace section renders nothing malformed', async ({ page }) => {
    // The null-not-zero contract, in the browser this time: no page may render a placeholder that
    // leaked out of a formatter.
    const errors: string[] = [];
    page.on('console', (message) => {
        // Nothing is exempt, including the pre-sign-in session probe: /api/auth/me answers
        // 200 {authenticated: false} for nobody precisely so the browser logs no error for it.
        if (message.type() === 'error') errors.push(message.text());
    });

    await signedIn(page);
    await page.goto('/settings/workspace');
    await expect(page.getByRole('heading', { name: 'Workspace', exact: true })).toBeVisible();

    const text = (await page.locator('main').innerText()) || '';
    for (const token of ['NaN', 'undefined', 'Infinity', '[object Object]']) {
        expect(text, token).not.toContain(token);
    }
    expect(errors).toEqual([]);

    await page.screenshot({ path: `${SHOTS}/settings-workspace-env.png`, fullPage: true });
});

test('Opening another repository with a dirty variables draft asks before switching', async ({ page }) => {
    await signedIn(page);
    // The seed tracks one repository: the repos answer gains a second so a switch exists.
    await page.route('**/api/repos', async (route) => {
        const response = await route.fetch();
        const body = (await response.json()) as { repos?: Array<Record<string, unknown>> };
        const first = body.repos?.[0];
        if (first) body.repos = [first, { ...first, name: `${String(first.name)}-second` }];
        await route.fulfill({ response, json: body });
    });
    await page.goto('/settings/repos');
    const configure = page.locator('.repo-table .row-link-target');
    await expect(configure).toHaveCount(2, { timeout: 60_000 });
    await configure.first().click();
    const editor = page.locator('section.env-editor');
    await editor.getByRole('button', { name: 'New variable' }).click();
    await editor.getByLabel('Variable name').fill('E2E_REPO_SWITCH');
    await page.keyboard.press('Enter');
    const firstTitle = await editor.getByRole('heading').first().innerText();

    await configure.last().click();
    await expect(page.getByText('Discard unsaved changes?')).toBeVisible();
    await page.getByRole('button', { name: 'Continue editing' }).click();
    await expect(editor.getByRole('heading').first()).toHaveText(firstTitle);
    await expect(editor.getByText('E2E_REPO_SWITCH')).toBeVisible();

    await configure.last().click();
    await page.getByRole('button', { name: 'Discard changes' }).click();
    await expect(editor.getByRole('heading').first()).not.toHaveText(firstTitle);
    await expect(editor.getByText('E2E_REPO_SWITCH')).toHaveCount(0);
});

test('on a phone every card and description on a settings list ends inside its panel', async ({ page }) => {
    test.setTimeout(180_000);
    await signedIn(page);
    await setRole(ADMIN_ROLE);
    await page.setViewportSize({ width: 390, height: 844 });
    const CARDS = '.table-cards tr, .skill-description, .provider-card, .repo-table tr, .recent-tasks td';
    const PREFIX = 'E2E PHONE';
    const created: { subscriptions: string[]; connection: string | null; executor: string | null } = {
        subscriptions: [],
        connection: null,
        executor: null,
    };
    // Representative rows for every page below: the lists are filled through the routes (or, for reads the spec
    // cannot write, stubbed at the browser), so each page is measured with rows on it, never with its empty state.
    const seed = async () => {
        for (const path of ['/api/org/notification-subscriptions', '/api/workspace/notification-subscriptions']) {
            const made = await page.request.post(path, {
                data: {
                    connectorKind: 'discord',
                    connectorConfig: {},
                    credential: 'https://discord.com/api/webhooks/00000000000000000/e2e-fake-token',
                    eventKinds: ['task.ready', 'task.blocked', 'task.question'],
                    repos: [`e2e-org/${'a-long-repository-name-'.repeat(3)}`],
                    enabled: true,
                },
            });
            expect(made.status(), `create ${path}`).toBe(201);
            created.subscriptions.push(`${path}/${((await made.json()) as { id: string }).id}`);
        }
        const connection = await page.request.post('/api/provider-connections', {
            data: { scope: 'org', name: `${PREFIX} Provider`, provider: 'anthropic', key: 'sk-e2e-phone' },
        });
        expect(connection.status(), 'create provider').toBe(201);
        created.connection = ((await connection.json()) as { id: string }).id;
        const executor = await page.request.post('/api/org/executors', {
            data: {
                name: `${PREFIX} Executor`,
                type: 'claude-code',
                config: { model: 'claude-sonnet-5-5' },
                gateFixRounds: 3,
                runnerClass: null,
                providerConnectionId: created.connection,
            },
        });
        expect(executor.status(), 'create executor').toBe(201);
        created.executor = ((await executor.json()) as { id: string }).id;
        await page.route('**/api/agents', (route) =>
            route.request().method() === 'GET' ? route.fulfill({ json: { agents: [PHONE_AGENT] } }) : route.continue()
        );
        await page.route('**/api/jobs?status=terminal*', (route) =>
            route.fulfill({ json: { jobs: failedGateThread.map((job) => ({ ...job, title: null })) } })
        );
    };
    const cleanUp = async () => {
        for (const url of created.subscriptions) await page.request.delete(url);
        if (created.executor) await page.request.delete(`/api/org/executors/${created.executor}`);
        if (created.connection) await page.request.delete(`/api/provider-connections/${created.connection}`);
    };
    // `populated` is a row that only exists once the list loaded: the measurement waits for it, so a page still
    // showing its skeleton cannot pass by having nothing to measure.
    let measured = 0;
    try {
        await seed();
        for (const [path, ready, populated] of [
            ['/settings/skills', 'Built-in', '.skill-description'],
            ['/settings/repos', 'Repositories', '.repo-table tbody tr'],
            ['/settings/agents', 'Agents', '.table-cards tbody tr'],
            ['/settings/providers', 'Providers and executors', '.provider-card'],
            ['/settings/workspace', 'Workspace', '.table-cards tbody tr'],
            ['/settings/organization/notifications', 'Organization', '.table-cards tbody tr'],
            ['/', 'Usage overview', '.recent-tasks tbody tr'],
        ] as const) {
            await page.goto(path);
            await expect(page.getByRole('heading', { name: ready, exact: true }).first()).toBeVisible({
                timeout: 60_000,
            });
            await expect(page.locator(populated).first()).toBeVisible({ timeout: 60_000 });
            const { escaping, count } = await page.locator('main').evaluate((main, selector) => {
                const edge = (node: Element) => node.getBoundingClientRect().right;
                const shown = [...main.querySelectorAll(selector)].filter((node) => node.getClientRects().length > 0);
                return {
                    count: shown.length,
                    escaping: shown
                        .filter((node) => {
                            const panel = node.closest('section') ?? main;
                            const bounds = node.classList.contains('provider-card') ? main : panel;
                            // A cell is also cut when its own text overflows it.
                            return edge(node) > edge(bounds) + 0.5 || node.scrollWidth > node.clientWidth + 1;
                        })
                        .map((node) => `${node.className || node.tagName}: ${node.textContent?.slice(0, 40)}`),
                };
            }, CARDS);
            expect(escaping, path).toEqual([]);
            expect(count, `${path} rows measured`).toBeGreaterThan(0);
            measured += count;
        }
    } finally {
        await cleanUp();
    }
    expect(measured, 'some cards or rows were measured').toBeGreaterThan(0);
});

test('the repository icon sits on its name’s line, before the name', async ({ page }) => {
    await signedIn(page);
    for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto('/settings/repos');
        const name = page.locator('.repo-table tbody .repo-name').first();
        await expect(name).toBeVisible({ timeout: 60_000 });
        const geometry = await name.evaluate((button) => {
            const icon = button.querySelector('svg')!.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(button);
            const text = [...range.getClientRects()].filter((rect) => rect.width > icon.width + 1).at(-1)!;
            return {
                iconRight: icon.right,
                textLeft: text.left,
                iconMiddle: icon.top + icon.height / 2,
                textMiddle: text.top + text.height / 2,
            };
        });
        expect(geometry.iconRight, `${width}px: icon before the name`).toBeLessThanOrEqual(geometry.textLeft + 1);
        expect(Math.abs(geometry.iconMiddle - geometry.textMiddle), `${width}px: icon on the name's line`).toBeLessThan(
            6
        );
    }
});

test('the account page names the role once, and its header buttons keep one line on a phone', async ({ page }) => {
    await signedIn(page);
    await setRole(ADMIN_ROLE);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/account');
    await expect(page.getByRole('heading', { name: 'Account', exact: true }).first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(/(Administrator|Member) of this organization/)).toBeVisible();
    await expect(page.locator('dt', { hasText: /^Role$/ })).toHaveCount(0);
    const tokens = await wrappedButtons(page, '.panel-head > button');
    expect(tokens.measured, 'account header buttons measured').toBeGreaterThan(0);
    expect(tokens.wrapped, 'account buttons that wrap').toEqual([]);

    await page.goto('/settings/organization/members');
    await expect(page.getByRole('button', { name: 'Copy invite link' })).toBeVisible({ timeout: 60_000 });
    const members = await wrappedButtons(page, '.panel-head > button');
    expect(members.wrapped, 'members buttons that wrap').toEqual([]);
});
