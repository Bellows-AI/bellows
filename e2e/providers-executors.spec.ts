import { ADMIN_ROLE } from '@factory-ai/core/contract';
import { expect, type Page, test } from '@playwright/test';
import { setRole } from './roles.js';
import { throughSignIn } from './signin.js';

/**
 * Settings → Providers and executors end to end, on the `auth` board's real routes and store (the signed-in member is an
 * admin, as in the other auth specs): one list grouped by provider, the defaults strip and filter, the row actions, the
 * dialogs, and the page at both widths. Only the provider itself is stubbed — the key check and the live model read
 * would reach a real provider — so no key leaves the machine.
 *
 * Everything this spec creates carries the `E2E PX` prefix and is removed through the routes, defaults first and
 * executors before the providers they run on.
 */

const SHOTS = 'artifacts/ui';
const PREFIX = 'E2E PX';
const NAMES = {
    org: `${PREFIX} Anthropic`,
    personal: `${PREFIX} OpenAI`,
    custom: `${PREFIX} Gateway`,
    spare: `${PREFIX} Spare`,
};
const EXEC = {
    sonnet: `${PREFIX} Sonnet`,
    opus: `${PREFIX} Opus`,
    extra: `${PREFIX} Extra`,
    mine: `${PREFIX} Mine`,
};
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

async function stubProvider(page: Page): Promise<void> {
    await page.route('**/api/provider-connections/verify', (route) =>
        route.fulfill({ json: { ok: true, models: ['model-e2e-a', 'model-e2e-b'] } })
    );
    await page.route('**/api/provider-connections/*/models', (route) =>
        route.fulfill({ json: { state: 'listed', models: ['listed-e2e-one', 'listed-e2e-two'] } })
    );
}

async function asAdmin(page: Page) {
    await throughSignIn(page);
    await setRole(ADMIN_ROLE);
}

type Connection = { scope: 'org' | 'personal'; name: string; provider: string; baseUrl?: string; key?: string };

async function createConnection(page: Page, input: Connection): Promise<string> {
    const response = await page.request.post('/api/provider-connections', { data: { key: 'sk-e2e-px', ...input } });
    expect(response.status(), `create ${input.name}`).toBe(201);
    return ((await response.json()) as { id: string }).id;
}

async function createOrgExecutor(
    page: Page,
    input: { name: string; connectionId: string; runnerClass?: string; gateFixRounds?: number }
) {
    const response = await page.request.post('/api/org/executors', {
        data: {
            name: input.name,
            type: 'claude-code',
            config: { model: 'claude-sonnet-5-5', permissions: { allow: ['Bash(npm test:*)'] } },
            gateFixRounds: input.gateFixRounds ?? 3,
            runnerClass: input.runnerClass ?? null,
            providerConnectionId: input.connectionId,
        },
    });
    expect(response.status(), `create ${input.name}`).toBe(201);
}

/** Removes what the spec made: the defaults first (a selected executor is never deleted silently), then executors, then providers. */
async function cleanUp(page: Page) {
    await page.request.delete('/api/workspace/executors/default');
    await page.request.delete('/api/org/executors/default');
    const mine = (await (await page.request.get('/api/workspace/executors')).json()) as {
        executors: { id: string; name: string }[];
    };
    for (const row of mine.executors.filter((r) => r.name.startsWith(PREFIX))) {
        await page.request.delete(`/api/workspace/executors/${row.id}`);
    }
    const org = (await (await page.request.get('/api/org/executors')).json()) as {
        executors: { id: string; name: string }[];
    };
    for (const row of org.executors.filter((r) => r.name.startsWith(PREFIX))) {
        await page.request.delete(`/api/org/executors/${row.id}`);
    }
    const listed = (await (await page.request.get('/api/provider-connections')).json()) as {
        connections: { id: string; name: string }[];
    };
    for (const row of listed.connections.filter((r) => r.name.startsWith(PREFIX))) {
        await page.request.delete(`/api/provider-connections/${row.id}`);
    }
}

const card = (page: Page, name: string) =>
    page.getByRole('region', { name: new RegExp(`^${name} \\((organization|personal)\\) provider$`) });
const row = (page: Page, provider: string, executor: string) =>
    card(page, provider).getByRole('row').filter({ hasText: executor });
const trigger = (page: Page, owner: string) => page.getByRole('button', { name: `Actions for ${owner}`, exact: true });
const executorTrigger = (page: Page, name: string) => trigger(page, `executor ${name}`);

/** Opens `owner`'s menu and picks `action`. The menu opens below its trigger, so the row comes to the middle first. */
async function menuAction(page: Page, owner: string, action: string) {
    await trigger(page, owner).evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await trigger(page, owner).click();
    await page.getByRole('menu').getByRole('menuitem', { name: action, exact: true }).click();
}

const defaults = (page: Page, which: 'Your default' | 'Organization default') =>
    page.getByRole('group', { name: which });

test('Add provider creates the provider and its executor as one card, and the filter narrows the list', async ({
    page,
}) => {
    test.setTimeout(120_000);
    await stubProvider(page);
    await asAdmin(page);
    await cleanUp(page);
    try {
        await createConnection(page, { scope: 'personal', name: NAMES.personal, provider: 'openai' });
        await page.goto('/settings/providers');
        await expect(card(page, NAMES.personal)).toBeVisible();

        // The two parts onboarding runs, in a dialog: the connection, then an executor on it.
        await page.getByRole('button', { name: 'Add provider' }).first().click();
        const dialog = page.getByRole('dialog', { name: 'Add provider' });
        await dialog.getByRole('radio', { name: /^Anthropic/ }).check();
        await dialog.getByRole('button', { name: 'Next' }).click();
        await dialog.getByLabel('API key').fill('sk-ant-api03-e2e-px');
        await expect(dialog.getByRole('status', { name: 'Key check' })).toContainText('✓', { timeout: 10_000 });
        await dialog.getByLabel('Connection name').fill(NAMES.org);
        await dialog.getByRole('radio', { name: /^Everyone in/ }).check();
        await dialog.getByRole('button', { name: 'Next' }).click();
        await dialog.getByLabel('Executor name').fill(EXEC.sonnet);
        await page.screenshot({ path: `${SHOTS}/settings-providers-add-provider.png` });
        await dialog.getByRole('button', { name: 'Create' }).click();
        await expect(dialog).toHaveCount(0);

        await expect(card(page, NAMES.org).getByRole('row').filter({ hasText: EXEC.sonnet })).toBeVisible();
        await expect(card(page, NAMES.org)).toContainText('Organization');
        await expect(card(page, NAMES.org)).toContainText('key stored');

        // A personal executor on the personal provider, from the card's own footer.
        await page.getByRole('button', { name: `Add executor on ${NAMES.personal}`, exact: true }).click();
        const add = page.getByRole('dialog', { name: 'Add executor' });
        await add.getByLabel('Executor name').fill(EXEC.mine);
        await add.getByRole('button', { name: 'Add executor' }).click();
        await expect(add).toHaveCount(0);
        await expect(row(page, NAMES.personal, EXEC.mine)).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/settings-providers-list.png`, fullPage: true });

        // The filter: Organization keeps the org provider, Personal the member's own; All brings both back.
        const show = page.getByRole('radiogroup', { name: 'Show' });
        await show.getByRole('radio', { name: 'Personal' }).click();
        await expect(card(page, NAMES.personal)).toBeVisible();
        await expect(card(page, NAMES.org)).toHaveCount(0);
        await show.getByRole('radio', { name: 'Organization' }).click();
        await expect(card(page, NAMES.org)).toBeVisible();
        await expect(card(page, NAMES.personal)).toHaveCount(0);
        await show.getByRole('radio', { name: 'All' }).click();
        await expect(card(page, NAMES.personal)).toBeVisible();

        // Everything is what the board stored.
        await page.reload();
        await expect(row(page, NAMES.org, EXEC.sonnet)).toBeVisible();
        await expect(row(page, NAMES.personal, EXEC.mine)).toBeVisible();
    } finally {
        await cleanUp(page);
    }
});

test('Add provider is a three-step wizard that never scrolls the dialog', async ({ page }) => {
    test.setTimeout(120_000);
    await stubProvider(page);
    await asAdmin(page);
    await cleanUp(page);
    try {
        await page.goto('/settings/providers');
        await page.getByRole('button', { name: 'Add provider' }).first().click();
        const dialog = page.getByRole('dialog', { name: 'Add provider' });
        await expect(dialog.getByRole('heading', { name: 'Add provider' })).toBeVisible();
        const fits = () => page.locator('.dialog').evaluate((el) => el.scrollHeight <= el.clientHeight);
        expect(await fits()).toBe(true);
        await dialog.getByRole('radio', { name: /^Anthropic/ }).check();
        await dialog.getByRole('button', { name: 'Next' }).click();
        expect(await fits()).toBe(true);
        await dialog.getByLabel('API key').fill('sk-ant-api03-e2e-px');
        await expect(dialog.getByRole('status', { name: 'Key check' })).toContainText('✓', { timeout: 10_000 });
        await dialog.getByRole('button', { name: 'Next' }).click();
        expect(await fits()).toBe(true);
        // Change lives on the Connection step's strip: back from the executor, then to the cards.
        await dialog.getByRole('button', { name: 'Back' }).click();
        await dialog.getByRole('button', { name: 'Change provider' }).click();
        await dialog.getByRole('radio', { name: /^OpenAI-compatible/ }).check();
        await dialog.getByRole('button', { name: 'Next' }).click();
        expect(await fits()).toBe(true);
        await page.screenshot({ path: `${SHOTS}/settings-providers-add-provider-wizard.png` });
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await expect(dialog).toHaveCount(0);
    } finally {
        await cleanUp(page);
    }
});

test('defaults, Suspend and Remove: a default cannot be removed, and an executor that is not one can', async ({
    page,
}) => {
    test.setTimeout(120_000);
    await stubProvider(page);
    await asAdmin(page);
    await cleanUp(page);
    try {
        const id = await createConnection(page, { scope: 'org', name: NAMES.org, provider: 'anthropic' });
        for (const name of [EXEC.sonnet, EXEC.opus, EXEC.extra])
            await createOrgExecutor(page, { name, connectionId: id });
        await page.goto('/settings/providers');

        // The organization default, from the row's menu; then the admin's own default.
        await menuAction(page, `executor ${EXEC.sonnet}`, 'Make organization default');
        await expect(defaults(page, 'Organization default')).toContainText(EXEC.sonnet);
        await menuAction(page, `executor ${EXEC.opus}`, 'Make my default');
        await expect(defaults(page, 'Your default')).toContainText(EXEC.opus);
        await page.screenshot({ path: `${SHOTS}/settings-providers-defaults.png`, fullPage: true });

        // A default is not removed from under the tasks that name no executor.
        await menuAction(page, `executor ${EXEC.opus}`, 'Remove');
        const notice = page.getByRole('dialog');
        await expect(notice).toContainText('Make another executor the default first');
        await notice.getByRole('button', { name: 'OK' }).click();
        await expect(notice).toHaveCount(0);
        await expect(row(page, NAMES.org, EXEC.opus)).toBeVisible();

        // "Use the organization default instead" gives the choice back.
        await defaults(page, 'Your default')
            .getByRole('button', { name: 'Use the organization default instead' })
            .click();
        await expect(defaults(page, 'Your default')).toContainText('None');

        // Suspend withholds the default actions; Resume brings them back.
        await menuAction(page, `executor ${EXEC.extra}`, 'Suspend');
        await expect(row(page, NAMES.org, EXEC.extra)).toContainText('Suspended');
        await executorTrigger(page, EXEC.extra).click();
        const menu = page.getByRole('menu');
        await expect(menu.getByRole('menuitem', { name: 'Make my default' })).toHaveCount(0);
        await expect(menu.getByRole('menuitem', { name: 'Resume' })).toBeVisible();
        await page.keyboard.press('Escape');
        await menuAction(page, `executor ${EXEC.extra}`, 'Resume');
        await expect(row(page, NAMES.org, EXEC.extra)).not.toContainText('Suspended');

        // An executor that is no default is removed after a confirmation naming it.
        await menuAction(page, `executor ${EXEC.extra}`, 'Remove');
        const confirm = page.getByRole('dialog');
        await expect(confirm.getByRole('heading', { name: `Delete “${EXEC.extra}”?` })).toBeVisible();
        await confirm.getByRole('button', { name: 'Delete profile' }).click();
        await expect(confirm).toHaveCount(0);
        await expect(row(page, NAMES.org, EXEC.extra)).toHaveCount(0);
    } finally {
        await cleanUp(page);
    }
});

test('a provider with executors offers to move them and stays on Cancel; one with none is removed after a confirmation', async ({
    page,
}) => {
    test.setTimeout(120_000);
    await stubProvider(page);
    await asAdmin(page);
    await cleanUp(page);
    try {
        const used = await createConnection(page, { scope: 'org', name: NAMES.org, provider: 'anthropic' });
        await createOrgExecutor(page, { name: EXEC.sonnet, connectionId: used });
        await createConnection(page, { scope: 'org', name: NAMES.spare, provider: 'openrouter' });
        await page.goto('/settings/providers');

        await menuAction(page, `provider ${NAMES.org}`, 'Remove');
        const refused = page.getByRole('dialog');
        await expect(refused).toContainText('Every executor needs a provider, so move them first');
        await expect(refused).toContainText(EXEC.sonnet);
        await expect(refused.getByRole('button', { name: 'Remove provider' })).toHaveCount(0);
        await page.screenshot({ path: `${SHOTS}/settings-providers-remove-refused.png` });
        await refused.getByRole('button', { name: 'Cancel' }).click();
        await expect(card(page, NAMES.org)).toBeVisible();

        await menuAction(page, `provider ${NAMES.spare}`, 'Remove');
        const confirm = page.getByRole('dialog');
        await confirm.getByRole('button', { name: 'Remove provider' }).click();
        await expect(confirm).toHaveCount(0);
        await expect(card(page, NAMES.spare)).toHaveCount(0);
        await expect(page.getByRole('status').filter({ hasText: `Removed “${NAMES.spare}”.` })).toBeVisible();
    } finally {
        await cleanUp(page);
    }
});

test('an edit sends an organization executor’s runner class, gate repair and configuration back unchanged', async ({
    page,
}) => {
    test.setTimeout(120_000);
    await stubProvider(page);
    await asAdmin(page);
    await cleanUp(page);
    try {
        const id = await createConnection(page, { scope: 'org', name: NAMES.org, provider: 'anthropic' });
        await createOrgExecutor(page, { name: EXEC.sonnet, connectionId: id, runnerClass: 'builds', gateFixRounds: 2 });
        await page.goto('/settings/providers');

        await row(page, NAMES.org, EXEC.sonnet).getByRole('button', { name: 'Edit' }).click();
        const dialog = page.getByRole('dialog', { name: `Edit ${EXEC.sonnet}` });
        const name = dialog.getByLabel('Executor name');
        await expect(name).toHaveValue(EXEC.sonnet);
        await name.fill(EXEC.opus);
        // Advanced holds the stored configuration as JSON, extra keys included.
        await dialog.getByText('Advanced', { exact: true }).click();
        await expect(dialog.getByLabel('Configuration JSON')).toHaveValue(/Bash\(npm test:\*\)/);
        await page.screenshot({ path: `${SHOTS}/settings-providers-edit-executor.png` });
        await dialog.getByRole('button', { name: 'Save changes' }).click();
        await expect(dialog).toHaveCount(0);
        await expect(row(page, NAMES.org, EXEC.opus)).toBeVisible();

        const stored = (await (await page.request.get('/api/org/executors')).json()) as {
            executors: { name: string; runnerClass: string | null; gateFixRounds: number; config: object }[];
        };
        expect(stored.executors.find((r) => r.name === EXEC.opus)).toMatchObject({
            runnerClass: 'builds',
            gateFixRounds: 2,
            config: { model: 'claude-sonnet-5-5', permissions: { allow: ['Bash(npm test:*)'] } },
        });
    } finally {
        await cleanUp(page);
    }
});

test('Advanced shows the applied configuration with names; an own key round-trips and the reference is never stored', async ({
    page,
}) => {
    test.setTimeout(120_000);
    await stubProvider(page);
    await asAdmin(page);
    await cleanUp(page);
    try {
        const id = await createConnection(page, { scope: 'org', name: NAMES.org, provider: 'anthropic' });
        await createOrgExecutor(page, { name: EXEC.sonnet, connectionId: id });
        await page.goto('/settings/providers');

        const open = async () => {
            await row(page, NAMES.org, EXEC.sonnet).getByRole('button', { name: 'Edit' }).click();
            const dialog = page.getByRole('dialog', { name: `Edit ${EXEC.sonnet}` });
            await dialog.getByText('Advanced', { exact: true }).click();
            return dialog;
        };
        const dialog = await open();
        const json = dialog.getByLabel('Configuration JSON');
        await expect(json).toHaveValue(new RegExp(`\\{provider:${NAMES.org}\\}`));
        await expect(dialog.getByRole('list', { name: 'Names used' })).toContainText('provider key');

        const applied = JSON.parse(await json.inputValue()) as Record<string, unknown>;
        const env = applied.env as Record<string, string>;
        await json.fill(JSON.stringify({ ...applied, env: { ...env, E2E_TOKEN: '{env:E2E_MISSING_NAME}' } }));
        await expect(dialog.getByRole('list', { name: 'Names used' })).toContainText(
            'not set: add it in Workspace or Organization variables'
        );
        const list = dialog.getByRole('list', { name: 'Names used' });
        await list.scrollIntoViewIfNeeded();
        for (const theme of ['dark', 'light']) {
            await page.evaluate((next) => {
                document.documentElement.dataset.theme = next;
            }, theme);
            await page.screenshot({ path: `${SHOTS}/settings-providers-advanced-names-${theme}.png` });
        }
        await dialog.getByRole('button', { name: 'Save changes' }).click();
        await expect(dialog).toHaveCount(0);

        const stored = (await (await page.request.get('/api/org/executors')).json()) as {
            executors: { name: string; config: Record<string, unknown> }[];
        };
        const config = stored.executors.find((r) => r.name === EXEC.sonnet)?.config;
        expect(config).toMatchObject({ env: { E2E_TOKEN: '{env:E2E_MISSING_NAME}' } });
        expect(JSON.stringify(config)).not.toContain('{provider:');

        const reopened = await open();
        await expect(reopened.getByLabel('Configuration JSON')).toHaveValue(/E2E_MISSING_NAME/);
        await reopened.getByRole('button', { name: 'Reset to generated' }).click();
        await expect(reopened.getByLabel('Configuration JSON')).not.toHaveValue(/E2E_MISSING_NAME/);
    } finally {
        await cleanUp(page);
    }
});

test('switching the agent in Advanced rewrites the generated slot, and a save stores none of it', async ({ page }) => {
    test.setTimeout(120_000);
    await stubProvider(page);
    await asAdmin(page);
    await cleanUp(page);
    try {
        const id = await createConnection(page, { scope: 'org', name: NAMES.org, provider: 'anthropic' });
        await createOrgExecutor(page, { name: EXEC.sonnet, connectionId: id });
        await page.goto('/settings/providers');
        await row(page, NAMES.org, EXEC.sonnet).getByRole('button', { name: 'Edit' }).click();
        const reopened = page.getByRole('dialog', { name: `Edit ${EXEC.sonnet}` });
        await reopened.getByText('Advanced', { exact: true }).click();
        await reopened.getByRole('button', { name: /^Agent: / }).click();
        await page.getByRole('combobox', { name: 'Search agent' }).fill('OpenCode');
        await page.keyboard.press('Enter');
        await expect(reopened.getByLabel('Configuration JSON')).toHaveValue(/"provider"/);
        await expect(reopened.getByLabel('Configuration JSON')).not.toHaveValue(/ANTHROPIC_API_KEY/);
        await reopened.getByRole('button', { name: 'Save changes' }).click();
        await expect(reopened).toHaveCount(0);
        const switched = (await (await page.request.get('/api/org/executors')).json()) as {
            executors: { name: string; type: string; config: Record<string, unknown> }[];
        };
        const after = switched.executors.find((r) => r.name === EXEC.sonnet);
        expect(after?.type).toBe('opencode');
        expect(JSON.stringify(after?.config)).not.toContain('{provider:');
    } finally {
        await cleanUp(page);
    }
});

test('a custom endpoint says where it points; Edit provider renames it and Replace key rotates the key', async ({
    page,
}) => {
    test.setTimeout(120_000);
    await stubProvider(page);
    await asAdmin(page);
    await cleanUp(page);
    try {
        await createConnection(page, {
            scope: 'org',
            name: NAMES.custom,
            provider: 'openai-compatible',
            baseUrl: 'https://models.example.test/v1',
        });
        await page.goto('/settings/providers');
        await expect(card(page, NAMES.custom)).toContainText('models.example.test/v1');

        await card(page, NAMES.custom).getByRole('button', { name: 'Edit', exact: true }).click();
        const edit = page.getByRole('dialog', { name: `Edit ${NAMES.custom}` });
        await expect(edit.getByLabel('Key')).toHaveValue('Key stored');
        await edit.getByLabel('Name').fill(`${NAMES.custom} 2`);
        await edit.getByRole('button', { name: 'Save' }).click();
        await expect(edit).toHaveCount(0);
        await expect(card(page, `${NAMES.custom} 2`)).toBeVisible();

        await menuAction(page, `provider ${NAMES.custom} 2`, 'Replace key');
        const rotate = page.getByRole('dialog', { name: 'Replace key' });
        await rotate.getByLabel('API key').fill('sk-e2e-px-rotated');
        await expect(rotate.getByRole('status', { name: 'Key check' })).toContainText('✓', { timeout: 10_000 });
        await rotate.getByRole('button', { name: 'Replace key' }).click();
        await expect(rotate).toHaveCount(0);
        await expect(
            page.getByRole('status').filter({ hasText: `Replaced the key for “${NAMES.custom} 2”.` })
        ).toBeVisible();
    } finally {
        await cleanUp(page);
    }
});

test('the page fits a phone: no horizontal scroll, and the row controls are finger targets', async ({ page }) => {
    test.setTimeout(120_000);
    await stubProvider(page);
    await asAdmin(page);
    await cleanUp(page);
    try {
        const id = await createConnection(page, { scope: 'org', name: NAMES.org, provider: 'anthropic' });
        await createOrgExecutor(page, { name: EXEC.sonnet, connectionId: id });
        // Your own default shows "Use the organization default instead".
        const orgRows = (await (await page.request.get('/api/org/executors')).json()) as {
            executors: { id: string; name: string }[];
        };
        const pinned = orgRows.executors.find((r) => r.name === EXEC.sonnet)!;
        await page.request.put('/api/workspace/executors/default', { data: { executorId: pinned.id } });
        await page.goto('/settings/providers');
        await expect(row(page, NAMES.org, EXEC.sonnet)).toBeVisible();
        await expect(row(page, NAMES.org, EXEC.sonnet)).toContainText('Your default');

        for (const [label, viewport] of [
            ['1440', DESKTOP],
            ['390', PHONE],
        ] as const) {
            await page.setViewportSize(viewport);
            await expect(row(page, NAMES.org, EXEC.sonnet)).toBeVisible();
            await page.screenshot({ path: `${SHOTS}/settings-providers_${label}.png`, fullPage: true });
            const overflowing = await page.evaluate(
                () => document.documentElement.scrollWidth > document.documentElement.clientWidth
            );
            expect(overflowing, `settings-providers at ${label}: horizontal scroll`).toBe(false);
        }
        for (const control of [
            row(page, NAMES.org, EXEC.sonnet).getByRole('button', { name: 'Edit' }),
            executorTrigger(page, EXEC.sonnet),
            card(page, NAMES.org).getByRole('button', { name: `Add executor on ${NAMES.org}` }),
            defaults(page, 'Your default').getByRole('button', { name: 'Use the organization default instead' }),
            ...(await page.getByRole('radiogroup', { name: 'Show' }).getByRole('radio').all()),
        ]) {
            const box = (await control.boundingBox())!;
            expect(Math.min(box.width, box.height), 'row action under 44px at 390').toBeGreaterThanOrEqual(44);
        }
    } finally {
        await page.setViewportSize(DESKTOP);
        await cleanUp(page);
    }
});

test('the page’s Retry is a finger target at phone width', async ({ page }) => {
    test.setTimeout(60_000);
    await asAdmin(page);
    await page.route('**/api/provider-connections', (route) =>
        route.request().method() === 'GET'
            ? route.fulfill({ status: 503, json: { error: 'The board is unavailable' } })
            : route.fallback()
    );
    await page.setViewportSize(PHONE);
    try {
        await page.goto('/settings/providers');
        const retry = page.getByRole('button', { name: 'Retry' });
        await expect(retry).toBeVisible();
        const box = (await retry.boundingBox())!;
        expect(Math.min(box.width, box.height), 'Retry under 44px at 390').toBeGreaterThanOrEqual(44);
    } finally {
        await page.setViewportSize(DESKTOP);
    }
});

test('deactivate → can’t run → reactivate: the card, the rows and the default say so, and the key is kept', async ({
    page,
}) => {
    test.setTimeout(120_000);
    await stubProvider(page);
    await asAdmin(page);
    await cleanUp(page);
    try {
        const id = await createConnection(page, { scope: 'org', name: NAMES.org, provider: 'anthropic' });
        for (const name of [EXEC.sonnet, EXEC.opus]) await createOrgExecutor(page, { name, connectionId: id });
        await page.goto('/settings/providers');
        await menuAction(page, `executor ${EXEC.sonnet}`, 'Make organization default');
        await expect(defaults(page, 'Organization default')).toContainText(EXEC.sonnet);

        // The confirmation names what stops and warns about the default.
        await menuAction(page, `provider ${NAMES.org}`, 'Deactivate');
        const confirm = page.getByRole('dialog');
        await expect(confirm).toContainText(EXEC.sonnet);
        await expect(confirm).toContainText(EXEC.opus);
        await expect(confirm).toContainText('A default executor is on it');
        await confirm.getByRole('button', { name: 'Deactivate' }).click();
        await expect(confirm).toHaveCount(0);

        const provider = card(page, NAMES.org);
        await expect(provider).toContainText('Deactivated');
        await expect(provider).toContainText('The key is kept');
        // The card says why once; the executor row is only dimmed.
        await expect(row(page, NAMES.org, EXEC.opus)).not.toContainText('Can’t run');
        await expect(defaults(page, 'Organization default')).toContainText(
            `Can’t run: provider ${NAMES.org} is deactivated.`
        );
        for (const theme of ['light', 'dark']) {
            await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
            await page.screenshot({ path: `${SHOTS}/settings-providers-deactivated-${theme}.png`, fullPage: true });
        }
        await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));

        // Its executors cannot be made a default: listed, disabled, with the reason.
        await trigger(page, `executor ${EXEC.opus}`).evaluate((element) => element.scrollIntoView({ block: 'center' }));
        await trigger(page, `executor ${EXEC.opus}`).click();
        const item = page.getByRole('menu').getByRole('menuitem', { name: /^Make my default/ });
        await expect(item).toHaveAttribute('aria-disabled', 'true');
        await expect(item).toContainText(`provider ${NAMES.org} is deactivated`);
        await page.keyboard.press('Escape');

        // Reactivating gives everything back; the stored state agrees after a reload.
        await provider.getByRole('button', { name: 'Reactivate' }).click();
        await expect(provider).not.toContainText('Deactivated');
        await expect(row(page, NAMES.org, EXEC.opus)).not.toContainText('Can’t run');
        await page.reload();
        await expect(row(page, NAMES.org, EXEC.opus)).toBeVisible();
        await expect(card(page, NAMES.org)).not.toContainText('Deactivated');
        await expect(defaults(page, 'Organization default')).not.toContainText('Can’t run');
    } finally {
        await cleanUp(page);
    }
});

test('a rejected key: the card, the rows and the default say so, and Replace key opens from the card', async ({
    page,
}) => {
    test.setTimeout(120_000);
    await stubProvider(page);
    await asAdmin(page);
    await cleanUp(page);
    try {
        const id = await createConnection(page, { scope: 'org', name: NAMES.org, provider: 'anthropic' });
        for (const name of [EXEC.sonnet, EXEC.opus]) await createOrgExecutor(page, { name, connectionId: id });
        await page.goto('/settings/providers');
        await menuAction(page, `executor ${EXEC.sonnet}`, 'Make organization default');
        await expect(defaults(page, 'Organization default')).toContainText(EXEC.sonnet);

        // The mark is the board's own state (a run's refusal or a live check); the page reads it from the two polls.
        const cantRun = {
            reason: 'key_rejected',
            rejectedAt: '2026-11-27T10:30:00.000Z',
            message: 'invalid x-api-key',
        };
        await page.route('**/api/provider-connections', async (route) => {
            if (route.request().method() !== 'GET') return route.fallback();
            const answer = (await (await route.fetch()).json()) as { connections: { id: string }[] };
            const connections = answer.connections.map((c) => (c.id === id ? { ...c, cantRun } : c));
            return route.fulfill({ json: { ...answer, connections } });
        });
        await page.route('**/api/workspace', async (route) => {
            const answer = (await (await route.fetch()).json()) as {
                orgExecutors: { providerConnectionId: string }[];
                defaultExecutor?: object;
            };
            const orgExecutors = answer.orgExecutors.map((r) =>
                r.providerConnectionId === id ? { ...r, cantRun } : r
            );
            const defaultExecutor = answer.defaultExecutor && {
                ...answer.defaultExecutor,
                unusable: 'provider_key_rejected',
            };
            return route.fulfill({
                json: { ...answer, orgExecutors, ...(defaultExecutor ? { defaultExecutor } : {}) },
            });
        });
        await page.reload();

        const provider = card(page, NAMES.org);
        await expect(provider).toContainText('Key rejected');
        await expect(provider).toContainText(
            'Anthropic refused this key on 2026-11-27 10:30:00 UTC: invalid x-api-key.'
        );
        // The card says why once; the executor row is only dimmed.
        await expect(row(page, NAMES.org, EXEC.opus)).not.toContainText('Can’t run');
        await expect(defaults(page, 'Organization default')).toContainText(
            `Can’t run: provider ${NAMES.org} is refusing its key.`
        );
        for (const theme of ['light', 'dark']) {
            await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
            await page.screenshot({ path: `${SHOTS}/settings-providers-key-rejected-${theme}.png`, fullPage: true });
        }
        await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));

        await provider.getByRole('button', { name: 'Replace key' }).click();
        await expect(page.getByRole('heading', { name: 'Replace key' })).toBeVisible();
    } finally {
        await cleanUp(page);
    }
});

test('Move and remove: an unreadable target is an error with Retry, then the executors move and the provider goes', async ({
    page,
}) => {
    test.setTimeout(120_000);
    await stubProvider(page);
    await asAdmin(page);
    await cleanUp(page);
    try {
        const id = await createConnection(page, { scope: 'org', name: NAMES.org, provider: 'anthropic' });
        // A subscription token has no models to read, so the real move needs no provider call.
        await createConnection(page, {
            scope: 'org',
            name: NAMES.spare,
            provider: 'subscription',
            key: 'sk-ant-oat01-e2e-px',
        });
        for (const name of [EXEC.sonnet, EXEC.opus]) await createOrgExecutor(page, { name, connectionId: id });
        await page.goto('/settings/providers');

        await menuAction(page, `provider ${NAMES.org}`, 'Remove');
        const dialog = page.getByRole('dialog');
        await expect(dialog).toContainText(EXEC.sonnet);
        await expect(dialog).toContainText(EXEC.opus);
        await expect(dialog.getByRole('button', { name: /^Move them to/ })).toContainText(NAMES.spare);
        await page.screenshot({ path: `${SHOTS}/settings-providers-move-and-remove.png` });

        // The board cannot read the target's models: nothing moved, an error, and Retry.
        await page.route('**/api/provider-connections/*/move-and-remove', (route) =>
            route.fulfill({
                status: 503,
                json: { error: 'The target’s models could not be read, so nothing was moved. Try again.' },
            })
        );
        await dialog.getByRole('button', { name: 'Move and remove' }).click();
        await expect(dialog.getByRole('alert')).toContainText('nothing was moved');
        await page.unroute('**/api/provider-connections/*/move-and-remove');
        await dialog.getByRole('button', { name: 'Retry' }).click();
        await expect(dialog).toHaveCount(0);

        await expect(card(page, NAMES.org)).toHaveCount(0);
        await expect(row(page, NAMES.spare, EXEC.sonnet)).toBeVisible();
        await expect(row(page, NAMES.spare, EXEC.opus)).toBeVisible();
        await expect(
            page.getByRole('status').filter({ hasText: `Moved 2 executors to “${NAMES.spare}”` })
        ).toBeVisible();
    } finally {
        await cleanUp(page);
    }
});
