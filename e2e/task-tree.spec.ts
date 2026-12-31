import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import postgres from 'postgres';
import { E2E_DATABASE_URL } from '../playwright.config.js';
import {
    coordinatorThread,
    coordinatorTree,
    routeThread,
    routeTreeReads,
    treeNode,
    treeOf,
} from './fixtures/threads.js';

/**
 * The tasks below a task, against the real board: a tree seeded through the database (a coordinator, its tasks and
 * theirs), walked by keyboard, answered from the top task, stopped while it waits, interrupted and recovered. Runs hold
 * a lease of a day so nothing claims them, and no request names a parent task, so no pass of the board starts anything.
 * The unit renders are web/test/tasks-below.dom.test.tsx's.
 */

const SHOTS = 'artifacts/ui';
const POLL_SETTLE = { timeout: 20_000 };

const sql = postgres(E2E_DATABASE_URL, { max: 1 });
let orgId: string;

test.beforeAll(async () => {
    const [row] = await sql<{ orgId: string }[]>`select org_id as "orgId" from job limit 1`;
    orgId = row!.orgId;
});

test.afterAll(async () => {
    await sql.end();
});

const QUESTION = {
    question: 'Which database should the cache use?',
    header: 'Database',
    multiSelect: false,
    options: [
        { label: 'Postgres', description: 'Already running beside the board' },
        { label: 'SQLite', description: 'One file, no server' },
    ],
};

interface Seed {
    title: string;
    parent?: string;
    status?: 'running' | 'succeeded' | 'failed';
    output?: string;
    repo?: string;
    minutesAgo?: number;
}

/** One task of the tree. A running task holds its lease for a day; ids are fresh per seed. */
async function seedTask({ title, parent, status = 'running', output, repo, minutesAgo = 5 }: Seed): Promise<string> {
    const id = crypto.randomUUID();
    const lease = status === 'running' ? crypto.randomUUID() : null;
    const ago = sql`now() - (${minutesAgo} * interval '1 minute')`;
    await sql`
        insert into job (org_id, id, root_job_id, command, title, title_origin, status, attempts, lease_token,
                         lease_expires_at, started_at, finished_at, exit_code, summary, output, repo,
                         orchestrator_root_job_id, created_at)
        values (${orgId}, ${id}, ${id}, ${`${title} ${id.slice(0, 8)}`}, ${title}, 'user', ${status}, 1, ${lease},
                ${sql`now() + interval '1 day'`}, ${ago},
                ${status === 'running' ? null : sql`now()`}, ${status === 'succeeded' ? 0 : status === 'failed' ? 1 : null},
                ${status === 'succeeded' ? `${title} is done.` : null}, ${output ?? null}, ${repo ?? null},
                ${parent ?? null}, ${ago})
    `;
    return id;
}

/** An open question of a running task, asked under the lease it holds. */
async function seedQuestion(job: string): Promise<{ lease: string; questionId: string }> {
    const [row] = await sql<{ lease: string }[]>`select lease_token as lease from job where id = ${job}`;
    const questionId = `toolu_${job.slice(0, 8)}`;
    await sql`
        insert into job_question (org_id, job_id, question_id, attempt, lease_token, questions, state, asked_at)
        values (${orgId}, ${job}, ${questionId}, 1, ${row!.lease}, ${sql.json([QUESTION] as never)}, 'pending', now())
    `;
    return { lease: row!.lease, questionId };
}

/** A wait of `waiter` for the requests `awaited`, over in an hour. */
const seedWait = (waiter: string, awaited: string[]) =>
    sql`
        insert into task_wait (org_id, parent_root_job_id, parent_job_id, request_job_id, awaited, mode, deadline_at)
        values (${orgId}, ${waiter}, ${waiter}, ${waiter}, ${awaited}::uuid[], 'all', now() + interval '1 hour')
    `;

/** top → child → grandchild, each running (the top has ended its run and waits for the child). */
async function seedFamily() {
    const top = await seedTask({ title: `Top ${Date.now()}`, status: 'succeeded', minutesAgo: 30 });
    const child = await seedTask({ title: `Child ${Date.now()}`, parent: top, repo: 'acme/web' });
    const grandchild = await seedTask({
        title: `Grandchild ${Date.now()}`,
        parent: child,
        output: 'reading src/cache.ts\nthe cache has two backends',
        repo: 'acme/web',
    });
    await seedWait(top, [child]);
    return { top, child, grandchild };
}

type Shape = { theme: 'light' | 'dark'; width: number; height: number };
const SHAPES: Shape[] = [
    { theme: 'light', width: 1440, height: 900 },
    { theme: 'dark', width: 1440, height: 900 },
    { theme: 'light', width: 390, height: 844 },
    { theme: 'dark', width: 390, height: 844 },
];

/** The page as it stands, light and dark, at the desktop and the phone width: `artifacts/ui/task-tree-<name>-<theme>-<width>.png`. */
async function shoot(page: Page, name: string): Promise<void> {
    const original = page.viewportSize();
    for (const { theme, width, height } of SHAPES) {
        await page.setViewportSize({ width, height });
        await page.evaluate((next) => {
            if (next === 'light') document.documentElement.setAttribute('data-theme', 'light');
            else document.documentElement.removeAttribute('data-theme');
        }, theme);
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: `${SHOTS}/task-tree-${name}-${theme}-${width}.png`, fullPage: true });
    }
    if (original !== null) await page.setViewportSize(original);
}

const tile = (page: Page): Locator =>
    page.locator('details.task-section', { has: page.getByRole('heading', { name: 'Tasks below' }) });
const openList = (page: Page): Locator => tile(page).getByRole('region', { name: 'Open tasks below' });

test.describe('the tree of a task', () => {
    test('from the top task to a grandchild and back by keyboard', async ({ page }) => {
        const { top, child, grandchild } = await seedFamily();
        await page.goto(`/tasks/${top}`);
        await expect(tile(page)).toBeVisible();
        const toChild = openList(page).getByRole('link', { name: /^Child / });
        await expect(toChild).toBeVisible();
        await expect(openList(page).getByRole('link', { name: /^Grandchild / })).toBeVisible();
        await shoot(page, 'top');

        // Tab from the open tab reaches the list, then its links; Enter follows one.
        await tile(page).getByRole('tab', { name: /^Open/ }).focus();
        await page.keyboard.press('Tab');
        await expect(openList(page)).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(toChild).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL(new RegExp(`/tasks/${child}$`));
        await expect(page.getByRole('navigation', { name: 'Started by' })).toContainText('Top');

        const toGrandchild = openList(page).getByRole('link', { name: /^Grandchild / });
        await toGrandchild.focus();
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL(new RegExp(`/tasks/${grandchild}$`));
        const path = page.getByRole('navigation', { name: 'Started by' });
        await expect(path.getByRole('link')).toHaveText([/^Top /, /^Child /]);
        // Its conversation and output are readable.
        await expect(page.locator('.task-conversation')).toContainText(/Grandchild \S+ [0-9a-f]{8}/);
        await page
            .getByText('Raw output')
            .first()
            .click()
            .catch(() => undefined);
        await expect(page.locator('.task-conversation')).toContainText('the cache has two backends');
        await shoot(page, 'nested');

        // The browser's Back retraces the way: grandchild → child → top.
        await page.goBack();
        await expect(page).toHaveURL(new RegExp(`/tasks/${child}$`));
        await expect(tile(page)).toBeVisible();
        await page.goBack();
        await expect(page).toHaveURL(new RegExp(`/tasks/${top}$`));
        await expect(page.getByRole('navigation', { name: 'Started by' })).toHaveCount(0);
    });

    test('a click anywhere on a row opens its task, and Needs answer keeps its own click', async ({ page }) => {
        const { top, child, grandchild } = await seedFamily();
        await seedQuestion(grandchild);
        await page.goto(`/tasks/${top}`);
        const list = openList(page);
        const childRow = list.locator('.tasks-below-row', { has: page.getByRole('link', { name: /^Child / }) });
        // The second line, far from the title: still the title's link.
        // A real mouse click on the facts: the stretched title link is what takes it (Playwright's own click refuses a
        // target another element covers, which is the point).
        const box = (await childRow.locator('.tasks-below-facts').boundingBox())!;
        await page.mouse.click(box.x + 3, box.y + box.height / 2);
        await expect(page).toHaveURL(new RegExp(`/tasks/${child}$`));
        await page.goBack();

        // "Needs answer" is its own link: it moves focus to the question and goes nowhere.
        await tile(page).getByRole('link', { name: 'Needs answer' }).click();
        await expect(page).toHaveURL(new RegExp(`/tasks/${top}$`));
        await expect(page.locator('.question input[type="radio"]').first()).toBeFocused();
        // One link per row for the keyboard to stop on, besides Needs answer.
        await expect(childRow.getByRole('link')).toHaveCount(1);
    });

    test('a question of a grandchild is answered on the top task', async ({ page }) => {
        const { top, grandchild } = await seedFamily();
        await seedQuestion(grandchild);
        await page.goto(`/tasks/${top}`);
        const asks = page.getByRole('heading', { name: /^Grandchild .* asks$/ });
        await expect(asks).toBeVisible();
        const question = page.locator('.question');
        await expect(page.locator('.task-controls')).toContainText('Waiting for tasks');
        await expect(tile(page).getByRole('link', { name: 'Needs answer' })).toBeVisible();
        await shoot(page, 'question');

        await question.getByRole('radio', { name: /SQLite/ }).check();
        await question.getByRole('button', { name: 'Submit' }).click();
        await expect(question.locator('[aria-live="polite"]')).toContainText('Answered by Local');
        await expect(question.locator('dd')).toHaveText('SQLite');

        // The asking task's own page says the same.
        await page.goto(`/tasks/${grandchild}`);
        await expect(page.locator('.question [aria-live="polite"]')).toContainText('Answered by Local');
    });

    test('a waiting coordinator says what it waits for; Stop task ends the wait', async ({ page }) => {
        const { top, child, grandchild } = await seedFamily();
        await page.goto(`/tasks/${top}`);
        const controls = page.locator('.task-controls');
        await expect(controls).toContainText('Waiting for tasks');
        await expect(controls).toContainText(
            /Waiting for all of: Child \S+\. Until (\d{4}-\d{2}-\d{2} )?\d{2}:\d{2} UTC\./
        );
        await expect(controls.getByRole('button', { name: 'Mark done' })).toHaveCount(0);
        await shoot(page, 'waiting');

        await controls.getByRole('button', { name: 'Stop task' }).click();
        await expect(controls).not.toContainText('Waiting for tasks');
        await expect(controls.getByRole('button', { name: 'Mark done' })).toBeVisible();
        const [wait] = await sql<{ state: string; reason: string | null }[]>`
            select state, cancel_reason as reason from task_wait where parent_root_job_id = ${top}`;
        expect(wait).toEqual({ state: 'cancelled', reason: 'stopped' });
        // The stop reaches the tasks below: the cascade asks the child's run to stop (its lease is live, so the run
        // itself stays `running` until its runner confirms), and the grandchild with it, at any depth.
        for (const task of [child, grandchild]) {
            await expect
                .poll(async () => {
                    const [row] = await sql<{ status: string; requested: Date | null }[]>`
                        select status, cancel_requested_at as requested from job where id = ${task}`;
                    return row!.requested === null ? 'not asked to stop' : row!.status;
                }, POLL_SETTLE)
                .toBe('running');
        }
    });

    test('an interrupted run: its question goes when the runner is lost and returns when the run is taken over', async ({
        page,
    }) => {
        const { top, grandchild } = await seedFamily();
        const { lease } = await seedQuestion(grandchild);
        await page.goto(`/tasks/${top}`);
        const asks = page.getByRole('heading', { name: /^Grandchild .* asks$/ });
        await expect(asks).toBeVisible();

        // The runner is lost: the run is taken over under a new lease, and the question it asked is closed.
        const taken = crypto.randomUUID();
        await sql`update job set lease_token = ${taken} where id = ${grandchild}`;
        await expect(asks).toHaveCount(0, POLL_SETTLE);
        await expect(tile(page).getByRole('link', { name: 'Needs answer' })).toHaveCount(0);

        // The taken-over run asks again under its own lease: the question returns.
        await sql`update job_question set lease_token = ${taken} where job_id = ${grandchild} and lease_token = ${lease}`;
        await expect(asks).toBeVisible(POLL_SETTLE);
        await expect(tile(page).getByRole('link', { name: 'Needs answer' })).toBeVisible();
    });

    test('the board fails and recovers', async ({ page }) => {
        const { top } = await seedFamily();
        await page.goto(`/tasks/${top}`);
        await expect(openList(page).getByRole('link', { name: /^Child / })).toBeVisible();

        await page.route('**/api/jobs/*/tree', (route) =>
            route.fulfill({ status: 503, json: { error: 'board unavailable' } })
        );
        const note = tile(page).getByText('This could not be read again. What follows may have changed.');
        await expect(note).toBeVisible(POLL_SETTLE);
        // The last rows stay below the error.
        await expect(openList(page).getByRole('link', { name: /^Child / })).toBeVisible();
        await shoot(page, 'failed-read');

        await page.unroute('**/api/jobs/*/tree');
        await expect(note).toHaveCount(0, POLL_SETTLE);
        await expect(openList(page).getByRole('link', { name: /^Child / })).toBeVisible();
    });

    test('a large tree says how many are not shown, and scrolls by keyboard', async ({ page }) => {
        const top = coordinatorThread[0]!.id;
        const nodes = Array.from({ length: 200 }, (_, index) =>
            treeNode({
                taskId: `bbbbbbbb-0000-4000-8000-${String(index).padStart(12, '0')}`,
                parentTaskId: top,
                title: `Generated task ${index}`,
                tokens: 1_000 + index,
            })
        );
        const tree = treeOf([coordinatorTree.tasks[0]!, ...nodes], {
            total: 300,
            counts: { open: 300, finished: 0, questions: 0, failed: 0 },
        });
        await routeThread(page, coordinatorThread);
        await routeTreeReads(page, tree);
        await page.goto(`/tasks/${top}`);
        await expect(tile(page).getByText('Showing 200 of 300. Open a task to see what is below it.')).toBeVisible();

        const list = openList(page);
        const heightOf = () => page.evaluate(() => document.documentElement.scrollHeight);
        await list.focus();
        await expect(list).toBeFocused();
        const before = await list.evaluate((el) => el.scrollTop);
        await page.keyboard.press('PageDown');
        await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(before);
        expect(await list.evaluate((el) => el.clientHeight)).toBeLessThanOrEqual(420);
        // The list scrolls in its own region: the page does not grow with the 200 rows.
        expect(await heightOf()).toBeLessThan(2500);
        await shoot(page, 'large');
    });
});
