import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import postgres from 'postgres';
import { E2E_DATABASE_URL } from '../playwright.config.js';
import { noHorizontalOverflow } from './viewport.js';

/**
 * The task list as trees, against the real board: tasks seeded through the database (a top task and the tasks below it),
 * read, folded, searched and answered the way a member does. Runs hold a lease of a day so nothing claims them, and no
 * request names a parent task, so no pass of the board starts anything. The seeds end archived and their questions
 * closed: the database is shared, and an open question tops everybody's list. The unit renders are
 * web/test/task-inbox.dom.test.tsx's.
 */

const SHOTS = 'artifacts/ui';
const POLL_SETTLE = { timeout: 20_000 };
const TOUCH = 44;
const RUN = Date.now().toString(36);

const sql = postgres(E2E_DATABASE_URL, { max: 1 });
let orgId: string;
const seeded: string[] = [];

test.beforeAll(async () => {
    const [row] = await sql<{ orgId: string }[]>`select org_id as "orgId" from job limit 1`;
    orgId = row!.orgId;
});

test.afterEach(async () => {
    if (seeded.length === 0) return;
    const ids = seeded.splice(0);
    await sql`update job_question set state = 'answered', answered_at = now() where job_id = any(${ids}::uuid[])`;
    await sql`update job set archived_at = now() where id = any(${ids}::uuid[]) and archived_at is null`;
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
    status?: 'running' | 'queued' | 'succeeded' | 'failed';
    done?: boolean;
    repo?: string;
    minutesAgo?: number;
}

/** One task. A running task holds its lease for a day; titles carry the run's token, ids are fresh per seed. */
async function seedTask({
    title,
    parent,
    status = 'running',
    done = false,
    repo,
    minutesAgo = 5,
}: Seed): Promise<string> {
    const id = crypto.randomUUID();
    const lease = status === 'running' ? crypto.randomUUID() : null;
    const ago = sql`now() - (${minutesAgo} * interval '1 minute')`;
    const finished = status === 'succeeded' || status === 'failed';
    await sql`
        insert into job (org_id, id, root_job_id, command, title, title_origin, status, attempts, lease_token,
                         lease_expires_at, started_at, finished_at, exit_code, summary, repo,
                         orchestrator_root_job_id, created_at, done_at)
        values (${orgId}, ${id}, ${id}, ${`${title} ${RUN}`}, ${`${title} ${RUN}`}, 'user', ${status}, 1, ${lease},
                ${sql`now() + interval '1 day'`}, ${status === 'queued' ? null : ago},
                ${finished ? sql`now() - (${minutesAgo - 1} * interval '1 minute')` : null},
                ${status === 'succeeded' ? 0 : status === 'failed' ? 1 : null},
                ${status === 'succeeded' ? `${title} is done.` : null}, ${repo ?? null}, ${parent ?? null}, ${ago},
                ${done ? sql`now()` : null})
    `;
    seeded.push(id);
    return id;
}

async function seedQuestion(job: string): Promise<void> {
    const [row] = await sql<{ lease: string }[]>`select lease_token as lease from job where id = ${job}`;
    await sql`
        insert into job_question (org_id, job_id, question_id, attempt, lease_token, questions, state, asked_at)
        values (${orgId}, ${job}, ${`toolu_${job.slice(0, 8)}`}, 1, ${row!.lease}, ${sql.json([QUESTION] as never)},
                'pending', now())
    `;
}

const closeQuestion = (job: string) =>
    sql`update job_question set state = 'answered', answered_at = now() where job_id = ${job}`;

const seedWait = (waiter: string, awaited: string[]) =>
    sql`
        insert into task_wait (org_id, parent_root_job_id, parent_job_id, request_job_id, awaited, mode, deadline_at)
        values (${orgId}, ${waiter}, ${waiter}, ${waiter}, ${awaited}::uuid[], 'all', now() + interval '1 hour')
    `;

const name = (title: string) => `${title} ${RUN}`;

/** A top task that waits for its tasks: a build, a failed measurement and two finished ones, one task nested below. */
async function seedSplit(label: string) {
    const top = await seedTask({ title: `${label} top`, status: 'succeeded', minutesAgo: 30 });
    const menu = await seedTask({ title: `${label} menu`, parent: top, repo: 'acme/web', minutesAgo: 20 });
    const nested = await seedTask({ title: `${label} nested`, parent: menu, repo: 'acme/web', minutesAgo: 18 });
    const failed = await seedTask({
        title: `${label} failed`,
        parent: top,
        status: 'failed',
        repo: 'acme/api',
        minutesAgo: 15,
    });
    const quiet = await seedTask({ title: `${label} quiet`, parent: top, status: 'succeeded', minutesAgo: 12 });
    const other = await seedTask({ title: `${label} other`, parent: top, status: 'succeeded', minutesAgo: 10 });
    await seedWait(top, [menu]);
    return { top, menu, nested, failed, quiet, other };
}

type Shape = { theme: 'light' | 'dark'; width: number; height: number };
const SHAPES: Shape[] = [
    { theme: 'light', width: 1440, height: 900 },
    { theme: 'dark', width: 1440, height: 900 },
    { theme: 'light', width: 390, height: 844 },
    { theme: 'dark', width: 390, height: 844 },
];

/** The page as it stands, light and dark, at the desktop and the phone width: `artifacts/ui/task-list-<name>-<theme>-<width>.png`. */
async function shoot(page: Page, label: string): Promise<void> {
    const original = page.viewportSize();
    for (const { theme, width, height } of SHAPES) {
        await page.setViewportSize({ width, height });
        await page.evaluate((next) => {
            if (next === 'light') document.documentElement.setAttribute('data-theme', 'light');
            else document.documentElement.removeAttribute('data-theme');
        }, theme);
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: `${SHOTS}/task-list-${label}-${theme}-${width}.png`, fullPage: true });
    }
    if (original !== null) await page.setViewportSize(original);
}

const rowOf = (page: Page, title: string): Locator =>
    page.locator('li', { has: page.locator('.inbox-row', { hasText: name(title) }) }).last();
const foldOf = (page: Page, title: string): Locator =>
    page.getByRole('button', { name: new RegExp(`tasks? below ${name(title)}`) });
const linesOf = (row: Locator): Locator => row.locator('.inbox-line a');
const counts = async (page: Page) => {
    const response = await page.request.get('/api/tasks?view=tree');
    const body = (await response.json()) as { navigation: { counts: { running: number; review: number } } };
    return body.navigation.counts.running + body.navigation.counts.review;
};

test.describe('the task list as trees', () => {
    test('lines, order, words and counts of a tree; Show finished', async ({ page }) => {
        const before = await counts(page);
        const { top } = await seedSplit('Alpha');
        // Whole trees: six tasks, one in the tabs.
        expect(await counts(page)).toBe(before + 1);
        await page.goto('/tasks');
        const row = rowOf(page, 'Alpha top');
        await expect(row).toBeVisible(POLL_SETTLE);
        await expect(foldOf(page, 'Alpha top')).toHaveAccessibleName(`5 tasks below ${name('Alpha top')}`);
        // Open and failed tasks, a parent before its child, siblings by creation.
        await expect(linesOf(row)).toHaveText([name('Alpha menu'), name('Alpha nested'), name('Alpha failed')]);
        await expect(row.locator('.inbox-line', { hasText: 'Alpha failed' }).locator('.inbox-state')).toHaveText(
            'Failed'
        );
        await expect(row.locator('.inbox-line', { hasText: 'Alpha menu' }).locator('.inbox-state')).toHaveText(
            'Running'
        );
        // Newest activity of the tree sorts and dates the row; a line says its own.
        await expect(row.locator('.inbox-row .inbox-title a')).toHaveAttribute('href', `/tasks/${top}`);
        await shoot(page, 'attention');
        const show = row.locator('.inbox-more');
        await expect(show).toHaveText('Show 2 finished');
        await show.click();
        await expect(show).toBeFocused();
        await expect(show).toHaveText('Hide 2 finished');
        await expect(linesOf(row)).toHaveText([
            name('Alpha menu'),
            name('Alpha nested'),
            name('Alpha failed'),
            name('Alpha quiet'),
            name('Alpha other'),
        ]);
        // A plain success keeps its word for screen readers only.
        await expect(row.locator('.inbox-line', { hasText: 'Alpha quiet' }).locator('.visually-hidden')).toHaveText(
            'Succeeded'
        );
        await shoot(page, 'finished-shown');
    });

    test('by keyboard: fold, unfold, open a grandchild; it is below its top task in the side navigation; Back', async ({
        page,
    }) => {
        const { nested } = await seedSplit('Bravo');
        await page.goto('/tasks');
        const fold = foldOf(page, 'Bravo top');
        await expect(fold).toBeVisible(POLL_SETTLE);
        await fold.focus();
        await page.keyboard.press('Enter');
        await expect(fold).toHaveAttribute('aria-expanded', 'false');
        await expect(fold).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(fold).toHaveAttribute('aria-expanded', 'true');
        await page.keyboard.press('Tab');
        const first = page.getByRole('link', { name: name('Bravo menu') });
        await expect(first).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(page.getByRole('link', { name: name('Bravo nested') })).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL(new RegExp(`/tasks/${nested}$`));
        const child = page.locator('.sidenav .sidenav-child');
        await expect(child).toContainText(name('Bravo nested'), POLL_SETTLE);
        await expect(child).toHaveAttribute('aria-current', 'page');
        // Directly below its top task, which is not the current page.
        const item = page.locator('.sidenav-subitems li', { has: page.getByText(name('Bravo top')) });
        await expect(item.locator('.sidenav-task').first()).not.toHaveAttribute('aria-current', 'page');
        await expect(item.locator('.sidenav-child')).toHaveCount(1);
        await page.goBack();
        await expect(page.locator('.skeleton')).toHaveCount(0);
        await expect(rowOf(page, 'Bravo top')).toBeVisible();
    });

    test('a question of a grandchild moves the tree to the top, its answer moves it back', async ({ page }) => {
        const { nested } = await seedSplit('Charlie');
        await page.goto('/tasks');
        await expect(rowOf(page, 'Charlie top')).toBeVisible(POLL_SETTLE);
        await expect(page.getByRole('heading', { name: 'Needs answer' })).toHaveCount(0);
        await seedQuestion(nested);
        const heading = page.getByRole('heading', { name: 'Needs answer' });
        await expect(heading).toBeVisible(POLL_SETTLE);
        const section = page.locator('section', { has: heading });
        await expect(section.locator('.inbox-row', { hasText: name('Charlie top') })).toHaveCount(1);
        await expect(page.locator('.inbox-row', { hasText: name('Charlie top') })).toHaveCount(1);
        // A folded tree still says it asks.
        await expect(foldOf(page, 'Charlie top')).toHaveAccessibleName(/1 needs an answer/);
        await shoot(page, 'needs-answer');
        await closeQuestion(nested);
        await expect(heading).toHaveCount(0, POLL_SETTLE);
        await expect(rowOf(page, 'Charlie top')).toBeVisible();
    });

    test('a search for a nested title shows it below its top task, once, also in Past', async ({ page }) => {
        const { top, nested } = await seedSplit('Delta');
        await page.goto(`/tasks?q=${encodeURIComponent(name('Delta nested'))}`);
        const row = rowOf(page, 'Delta top');
        await expect(row).toBeVisible(POLL_SETTLE);
        await expect(page.getByRole('link', { name: name('Delta nested') })).toHaveCount(1);
        await expect(linesOf(row)).toContainText([name('Delta menu'), name('Delta nested')]);

        // Everything done: the tree is in Past, folded, until a match below opens it.
        await sql`update job set status = 'succeeded', lease_token = null, finished_at = now(), exit_code = 0 where id = any(${[nested]}::uuid[])`;
        await sql`delete from task_wait where parent_root_job_id = ${top}`;
        const rest = await sql<
            { id: string }[]
        >`select id from job where orchestrator_root_job_id is not null and id = any(${seeded}::uuid[])`;
        await sql`update job set status = 'succeeded', lease_token = null, finished_at = now(), exit_code = 0 where id = any(${rest.map((r) => r.id)}::uuid[]) and status in ('running')`;
        await sql`update job set done_at = now() where id = any(${seeded}::uuid[])`;
        await page.goto(`/tasks?state=past&q=${encodeURIComponent(name('Delta nested'))}`);
        const past = rowOf(page, 'Delta top');
        await expect(past).toBeVisible(POLL_SETTLE);
        await expect(page.getByRole('link', { name: name('Delta nested') })).toHaveCount(1);
        await expect(foldOf(page, 'Delta top')).toHaveAttribute('aria-expanded', 'true');
        await shoot(page, 'past-match');
        await page.goto('/tasks?state=past');
        await expect(foldOf(page, 'Delta top')).toHaveAttribute('aria-expanded', 'false', POLL_SETTLE);
        await expect(linesOf(rowOf(page, 'Delta top'))).toHaveCount(0);
        await shoot(page, 'past-folded');
    });

    test('Load more with a tree that starts to ask between the pages: every seeded title once', async ({ page }) => {
        const asker = await seedTask({ title: 'Echo asker', minutesAgo: 600 });
        const wanted = [name('Echo asker')];
        for (let i = 0; i < 32; i++) {
            const title = `Echo bulk ${String(i).padStart(2, '0')}`;
            await seedTask({ title, minutesAgo: 400 - i });
            wanted.push(name(title));
        }
        await page.goto('/tasks');
        await expect(rowOf(page, 'Echo bulk 31')).toBeVisible(POLL_SETTLE);
        await seedQuestion(asker);
        const more = page.getByRole('button', { name: 'Load more' });
        while (await more.isVisible()) {
            await more.click();
            await expect(page.getByRole('button', { name: 'Loading…' })).toHaveCount(0);
        }
        // The asking tree stands under Needs answer, the rest in the pages: nothing lost, nothing twice.
        await expect(page.locator('.inbox-row', { hasText: name('Echo asker') })).toHaveCount(1, POLL_SETTLE);
        const titles = await page.locator('.inbox-row .inbox-title a').allTextContents();
        for (const title of wanted)
            expect(
                titles.filter((t) => t === title),
                title
            ).toHaveLength(1);
    });

    test('the last finished task going while its button has focus moves focus to the number', async ({ page }) => {
        const { top, menu, quiet, other } = await seedSplit('Kilo');
        await page.goto('/tasks');
        const row = rowOf(page, 'Kilo top');
        await expect(row).toBeVisible(POLL_SETTLE);
        await row.locator('.inbox-more').click();
        await expect(row.locator('.inbox-more')).toHaveText('Hide 2 finished');
        await expect(row.locator('.inbox-more')).toBeFocused();
        await sql`delete from task_wait where parent_root_job_id = ${top}`;
        await sql`delete from job where id = any(${[quiet, other]}::uuid[])`;
        await expect(foldOf(page, 'Kilo top')).toBeFocused(POLL_SETTLE);
        await expect(row.locator('.inbox-more')).toHaveCount(0);
        expect(menu).toBeTruthy();
    });

    test("the columns of a line stand under the row's, and the number does not stretch the title line", async ({
        page,
    }) => {
        await seedSplit('Lima');
        const single = await seedTask({ title: 'Lima single', status: 'succeeded', minutesAgo: 25 });
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto('/tasks');
        const row = rowOf(page, 'Lima top');
        await expect(row).toBeVisible(POLL_SETTLE);
        const left = async (locator: Locator) => Math.round((await locator.first().boundingBox())!.x);
        const line = row.locator('.inbox-line').first();
        for (const column of ['.inbox-state', '.inbox-repo', '.inbox-when']) {
            const top = await row.locator(`.inbox-row ${column}`).first().boundingBox();
            const nested = await line.locator(column).boundingBox();
            expect(Math.round(nested!.x), `${column} of a line`).toBe(Math.round(top!.x));
            expect(await left(row.locator(`.inbox-row ${column}`)), column).toBe(Math.round(top!.x));
        }
        // Title to summary: the same distance with and without tasks below.
        const gap = async (container: Locator) => {
            const link = (await container.locator('.inbox-title a').first().boundingBox())!;
            const summary = (await container.locator('.inbox-summary').first().boundingBox())!;
            return Math.round(summary.y - link.y);
        };
        const withBelow = await gap(row.locator('.inbox-row'));
        const alone = await gap(page.locator('.inbox-row', { hasText: name('Lima single') }));
        expect(withBelow).toBe(alone);
        expect(single).toBeTruthy();
    });

    test('390px: 44px targets, no sideways scroll; dark and light', async ({ page }) => {
        await seedSplit('Foxtrot');
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/tasks');
        const row = rowOf(page, 'Foxtrot top');
        await expect(row).toBeVisible(POLL_SETTLE);
        await row.getByRole('button', { name: 'Show 2 finished' }).waitFor();
        for (const target of [foldOf(page, 'Foxtrot top'), row.getByRole('button', { name: 'Show 2 finished' })]) {
            const box = await target.boundingBox();
            expect(box!.height).toBeGreaterThanOrEqual(TOUCH - 0.5);
            expect(box!.width).toBeGreaterThanOrEqual(TOUCH - 0.5);
        }
        for (const line of await row.locator('.inbox-line').all()) {
            expect((await line.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH - 0.5);
            await expect(line.locator('.inbox-repo')).toBeHidden();
            await expect(line.locator('.inbox-when')).toBeHidden();
        }
        await noHorizontalOverflow(page);
        for (const theme of ['light', 'dark'] as const) {
            await page.evaluate((next) => {
                if (next === 'light') document.documentElement.setAttribute('data-theme', 'light');
                else document.documentElement.removeAttribute('data-theme');
            }, theme);
            const { violations } = await new AxeBuilder({ page }).include('.inbox-list').analyze();
            expect(
                violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`),
                `axe, ${theme}`
            ).toEqual([]);
        }
        await shoot(page, 'phone');
    });

    test('a large tree links to its task', async ({ page }) => {
        const real = await seedSplit('Golf');
        await page.route(/\/api\/tasks\?/, async (route) => {
            const response = await route.fetch();
            const body = (await response.json()) as {
                page: { items: { id: string; below: { total: number; finished: number } }[] };
            };
            for (const item of body.page.items) {
                if (item.id === real.top) {
                    item.below.total = 112;
                    item.below.finished = 100;
                }
            }
            await route.fulfill({ response, json: body });
        });
        await page.goto('/tasks');
        const link = page.getByRole('link', { name: /Open the task to see the tasks below it/ });
        await expect(link).toBeVisible(POLL_SETTLE);
        await expect(link).toHaveAttribute('href', `/tasks/${real.top}`);
        await expect(link).toHaveText('Showing 3 of 12. Open the task to see the tasks below it.');
    });

    test("an old replica's flat answer keeps the rows under the warning", async ({ page }) => {
        await seedSplit('Hotel');
        await page.goto('/tasks');
        const row = rowOf(page, 'Hotel top');
        await expect(row).toBeVisible(POLL_SETTLE);
        await page.route(/\/api\/tasks\?/, async (route) => {
            const response = await route.fetch();
            const body = (await response.json()) as { navigation: unknown; page: { items: Record<string, unknown>[] } };
            // What a replica that ignores the view answers: one row per task, no tree.
            body.page.items = body.page.items.map(({ below: _below, ...task }) => task);
            await route.fulfill({ response, json: { navigation: body.navigation, page: body.page } });
        });
        await expect(page.getByText("Couldn't refresh tasks; showing the last successful update.")).toBeVisible(
            POLL_SETTLE
        );
        await expect(linesOf(row)).toHaveText([name('Hotel menu'), name('Hotel nested'), name('Hotel failed')]);
    });
});
