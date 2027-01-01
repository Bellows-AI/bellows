import { CLAUDE_CODE } from '@factory-ai/core/contract';
import { type APIResponse, expect, type Locator, type Page } from '@playwright/test';
import { loneTreeOf, queuedThread } from './fixtures/threads.js';

/** The one executor the composer specs start tasks with. No driver runs here, so nothing resolves it. */
export const E2E_EXECUTOR = {
    name: 'e2e-executor',
    type: CLAUDE_CODE,
    createdAt: '2026-01-01T00:00:00.000Z',
};

/** The member's resolved default the poll carries (issue 391): the one executor, by scope. */
export const E2E_DEFAULT_EXECUTOR = { scope: 'user' as const, name: E2E_EXECUTOR.name };

/** The org `anthropic` connection every executor the specs create runs on (the key is never checked). */
export const E2E_CONNECTION = { name: 'e2e-anthropic', provider: 'anthropic', key: 'fake-key' };
const PROVIDER_CONNECTIONS = '/api/provider-connections';
const E2E_CONNECTION_ID = '22222222-2222-4222-8222-222222222222';

/** The org `openai-compatible` connection the guided OpenAI-compatible executor spec selects (a placeholder endpoint, never called). */
export const E2E_OPENAI_CONNECTION = {
    name: 'e2e-openai-compatible',
    provider: 'openai-compatible',
    key: 'fake-key',
    baseUrl: 'https://models.example.test/v1',
};

type E2eConnection = { name: string; provider: string; key: string; baseUrl?: string };

/** Makes sure the real board holds `connection` (default `E2E_CONNECTION`; an org admin writes it) and returns its id. */
export async function ensureConnection(page: Page, connection: E2eConnection = E2E_CONNECTION): Promise<string> {
    const created = await page.request.post(PROVIDER_CONNECTIONS, { data: { scope: 'org', ...connection } });
    if (created.status() === 201 || created.status() === 200) return ((await created.json()) as { id: string }).id;
    const listed = (await (await page.request.get(PROVIDER_CONNECTIONS)).json()) as {
        connections: { id: string; name: string }[];
    };
    const found = listed.connections.find((row) => row.name === connection.name);
    expect(found, `the board holds ${connection.name} (create answered ${created.status()})`).toBeDefined();
    return found!.id;
}

/** Removes `connection` (default `E2E_CONNECTION`) once no executor uses it. */
export async function removeConnection(page: Page, connection: E2eConnection = E2E_CONNECTION): Promise<void> {
    const listed = (await (await page.request.get(PROVIDER_CONNECTIONS)).json()) as {
        connections: { id: string; name: string }[];
    };
    for (const row of listed.connections.filter((c) => c.name === connection.name)) {
        await page.request.delete(`${PROVIDER_CONNECTIONS}/${row.id}`);
    }
}

/** The executor as `mockExecutors` holds it: the list row with its (empty) configuration. */
export const E2E_EXECUTOR_ROW = { ...E2E_EXECUTOR, config: {} };

/**
 * The one tracked repository the composer specs launch against. The open board's repo list is
 * whatever its database holds, so `trackRepos` stands the list in and `stubLaunch` answers the launch.
 */
export const E2E_REPO = { owner: 'acme', name: 'web' };

/**
 * A composer context chip by its `Field: value` name. `getByLabel(field)` substring-matches the
 * chip's `About <field>` help trigger too.
 */
export const contextChip = (scope: Page | Locator, field: 'Repository' | 'Executor'): Locator =>
    scope.getByRole('button', { name: new RegExp(`^${field}: `) });

const E2E_LAUNCHED_ID = '11111111-1111-4111-8111-111111111111';

/**
 * Answers `POST /api/jobs` with the board's 201. The real board revalidates the repository against
 * its own tracked list, and this open board's is empty, so a launch the spec means to succeed is
 * acknowledged here instead of reaching it. The detail page the launch lands on reads
 * that id's thread, which the board never stored: it is answered as a queued thread, not a 404.
 */
export async function stubLaunch(page: Page): Promise<void> {
    await page.route('**/api/jobs', (route) =>
        route.request().method() === 'POST'
            ? route.fulfill({ status: 201, json: { id: E2E_LAUNCHED_ID, status: 'queued' } })
            : route.fallback()
    );
    const launched = queuedThread.map((job) => ({ ...job, id: E2E_LAUNCHED_ID, rootJobId: E2E_LAUNCHED_ID }));
    await page.route(`**/api/jobs/${E2E_LAUNCHED_ID}/thread*`, (route) => route.fulfill({ json: { jobs: launched } }));
    // The page also reads the tasks below the launched one, which the board does not hold either.
    await page.route(`**/api/jobs/${E2E_LAUNCHED_ID}/tree`, (route) =>
        route.fulfill({ json: loneTreeOf(E2E_LAUNCHED_ID) })
    );
}

/** Serves `/api/repos` with exactly these repositories as the board's tracked list. */
export async function trackRepos(page: Page, repos: { owner: string; name: string }[]): Promise<void> {
    await page.route('**/api/repos', (route) =>
        route.fulfill({
            json: {
                repos: repos.map((repo) => ({ ...repo, private: false, defaultBranch: 'main', pushedAt: null })),
                cursor: null,
                total: repos.length,
                matched: repos.length,
                installation: null,
                meta: { fetchedAt: null, error: null },
            },
        })
    );
}

/**
 * Give the page one configured executor.
 *
 * A task cannot start without one (docs/workspace.md), and the open board deliberately has no
 * executor profile, so its `/api/workspace` always answers `executors: []` and Start stays dark
 * behind "Configure an executor". Only the lists are replaced: the rest of the answer is the real
 * server's. The board refuses a task whose executor its scope does not hold, so a spec
 * whose launch reaches the real `POST /api/jobs` also saves the executor with `saveExecutor`.
 * The tracked list carries `E2E_REPO`.
 */
export async function withExecutor(page: Page): Promise<void> {
    await page.route('**/api/workspace', async (route) => {
        let response: APIResponse;
        try {
            response = await route.fetch();
        } catch (error) {
            // A refetch still in flight when the test ends has no page left to answer; anything else is a failure.
            if (/Test ended|has been closed/.test(String(error))) return;
            throw error;
        }
        const body = (await response.json()) as Record<string, unknown>;
        await route.fulfill({
            response,
            json: {
                ...body,
                executors: [mockRow(E2E_EXECUTOR)],
                orgExecutors: [],
                defaultExecutor: E2E_DEFAULT_EXECUTOR,
                defaults: { userExecutorId: mockRowId(E2E_EXECUTOR.name), orgExecutorId: null },
            },
        });
    });
    await trackRepos(page, [E2E_REPO]);
}

/**
 * Save `E2E_EXECUTOR` as the member's real executor profile, so the board's own create accepts a
 * task naming it. The open board starts with none, and the other specs rely on that: pair it with
 * `clearExecutors` once the spec is done.
 */
export async function saveExecutor(page: Page): Promise<void> {
    const providerConnectionId = await ensureConnection(page);
    const response = await page.request.put('/api/workspace/executors', {
        data: { executors: [{ name: E2E_EXECUTOR.name, type: E2E_EXECUTOR.type, config: {}, providerConnectionId }] },
    });
    expect(response.status(), 'the open board saves the member’s executor').toBe(200);
    // A task naming no executor runs on the member's configured default; nothing picks one on its own.
    const workspace = (await (await page.request.get('/api/workspace')).json()) as {
        executors: { id: string; name: string }[];
    };
    const saved = workspace.executors.find((row) => row.name === E2E_EXECUTOR.name);
    expect(saved, 'the saved executor is listed').toBeDefined();
    const selected = await page.request.put('/api/workspace/executors/default', { data: { executorId: saved!.id } });
    expect(selected.status(), 'the open board selects it as the default').toBe(200);
}

/** Put the open board back to no executor profile, the state every other spec starts from. */
export async function clearExecutors(page: Page): Promise<void> {
    await page.request.delete('/api/workspace/executors/default');
    const response = await page.request.put('/api/workspace/executors', { data: { executors: [] } });
    expect(response.status(), 'the open board clears the member’s executors').toBe(200);
    await removeConnection(page);
}

/** One executor profile as the mocked workspace holds it — the config-bearing list row. */
export interface MockExecutor {
    name: string;
    type: string;
    createdAt: string;
    /** The gate-repair budget the dialog's config read requires on every row it opens with. */
    gateFixRounds?: number;
    config: object;
}

/** A mocked row as the board carries it: a stable id, and the one org connection every mocked executor runs on. */
const mockRow = <T extends { name: string; config?: object }>({ config, ...row }: T) => ({
    id: mockRowId(row.name),
    description: '',
    suspended: false,
    providerConnectionId: E2E_CONNECTION_ID,
    // The poll carries the configured model, never the configuration.
    model:
        typeof (config as { model?: unknown } | undefined)?.model === 'string'
            ? (config as { model: string }).model
            : null,
    ...row,
});
const mockRowId = (name: string) => `e2e-row-${name}`;

/**
 * A workspace whose executor list the test owns: a mutable list, served to the poll, the dialog's
 * config read and its whole-list PUT alike; everything else is the real server's answer. `repos`,
 * when given, is the tracked list `/api/repos` answers with.
 */
export async function mockExecutors(
    page: Page,
    initial: MockExecutor[],
    repos: { owner: string; name: string }[] = []
): Promise<{ executors: MockExecutor[] }> {
    const held = { executors: initial };
    if (repos.length > 0) await trackRepos(page, repos);
    // The dialog needs a connection to choose, and the mocked board saves nothing: the list is served here too.
    await page.route(`**${PROVIDER_CONNECTIONS}`, (route) =>
        route.request().method() === 'GET'
            ? route.fulfill({
                  json: {
                      connections: [
                          {
                              id: E2E_CONNECTION_ID,
                              name: E2E_CONNECTION.name,
                              provider: E2E_CONNECTION.provider,
                              scope: 'org',
                              baseUrl: null,
                              hasKey: true,
                              cantRun: null,
                          },
                      ],
                  },
              })
            : route.fallback()
    );
    await page.route(`**${PROVIDER_CONNECTIONS}/*/models`, (route) =>
        route.fulfill({ json: { state: 'listed', models: ['claude-sonnet-e2e'] } })
    );
    await page.route('**/api/workspace', async (route) => {
        let response: APIResponse;
        try {
            response = await route.fetch();
        } catch (error) {
            // A refetch still in flight when the test ends has no page left to answer; anything else is a failure.
            if (/Test ended|has been closed/.test(String(error))) return;
            throw error;
        }
        const body = (await response.json()) as Record<string, unknown>;
        const executors = held.executors.map((row) => mockRow(row));
        await route.fulfill({
            response,
            json: {
                ...body,
                executors,
                orgExecutors: [],
                // The server's own fallback chain (issue 391) resolves the default to the first
                // personal row, so the mock names the row it actually holds — a fixed name would
                // answer a default the list no longer carries.
                defaultExecutor:
                    held.executors.length > 0 ? { scope: 'user' as const, name: held.executors[0]!.name } : null,
                // Configured defaults by id: the member's is that first row, the organization has none.
                defaults: {
                    userExecutorId: held.executors.length > 0 ? mockRowId(held.executors[0]!.name) : null,
                    orgExecutorId: null,
                },
            },
        });
    });
    await page.route('**/api/workspace/executors', async (route) => {
        if (route.request().method() === 'PUT') {
            const { executors } = route.request().postDataJSON() as { executors: Omit<MockExecutor, 'createdAt'>[] };
            held.executors = executors.map((row) => ({ ...row, createdAt: E2E_EXECUTOR.createdAt }));
        }
        // The personal list declares no runner class: only an organization profile names one. Unlike the poll, this
        // read is the dialog's and carries each row's configuration.
        await route.fulfill({
            json: {
                executors: held.executors.map((row) => ({ ...mockRow(row), config: row.config })),
                runnerClasses: [],
            },
        });
    });
    return held;
}

/** Every `POST /api/jobs` the page sends — the round trip must launch exactly once. */
export function countLaunches(page: Page): { bodies: unknown[] } {
    const seen = { bodies: [] as unknown[] };
    page.on('request', (request) => {
        if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/jobs') {
            seen.bodies.push(request.postDataJSON());
        }
    });
    return seen;
}

/**
 * Add a personal executor the way a member does with no JSON at all: open the dialog from the first provider card, keep the
 * first provider, the default agent and the provider's first model, name it, and save. The mocked board holds the
 * whole-list PUT a personal save is.
 */
export async function addExecutorViaDialog(page: Page, name: string): Promise<void> {
    await page
        .getByRole('button', { name: /^Add executor on / })
        .first()
        .click();
    const dialog = page.getByRole('dialog', { name: 'Add executor' });
    await dialog.getByRole('radio', { name: 'Only me' }).check();
    await dialog.getByLabel('Executor name').fill(name);
    await dialog.getByRole('button', { name: 'Add executor' }).click();
    await expect(dialog).toHaveCount(0);
}
