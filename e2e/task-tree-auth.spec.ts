import { expect, test } from '@playwright/test';
import postgres from 'postgres';
import { AUTH_DATABASE_URL } from '../playwright.config.js';
import { sessionAuthor } from './fixtures/threads.js';
import { throughSignIn } from './signin.js';

/**
 * The tasks below a task as a signed-in member: any member of the organization answers a question of a nested task of
 * another member's tree, under their own name, and a task of another organization is not there at all (no title in the
 * page, a 404 for its tree). The unit renders are web/test/tasks-below.dom.test.tsx's.
 */

const QUESTION = {
    question: 'Which database should the cache use?',
    header: 'Database',
    multiSelect: false,
    options: [{ label: 'Postgres' }, { label: 'SQLite' }],
};

async function withSql<T>(run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
    const sql = postgres(AUTH_DATABASE_URL, { max: 1 });
    try {
        return await run(sql);
    } finally {
        await sql.end();
    }
}

test.beforeEach(async ({ page }) => {
    await throughSignIn(page);
});

/** Another member's top task (ended) with a running task below it that asks one question. */
const seedOthersTree = (orgId: string) =>
    withSql(async (sql) => {
        const stamp = Date.now();
        const [owner] = await sql<{ id: string }[]>`
            insert into app_user (github_user_id, github_login, display_name)
            values (${stamp}, ${`owner-${stamp}`}, 'Octo Owner')
            returning id
        `;
        await sql`
            insert into org_membership (org_id, github_login, user_id, role, claimed_at)
            values (${orgId}, ${`owner-${stamp}`}, ${owner!.id}, 'member', now())
        `;
        const top = crypto.randomUUID();
        const child = crypto.randomUUID();
        const lease = crypto.randomUUID();
        await sql`
            insert into job (org_id, id, root_job_id, command, title, title_origin, status, attempts, created_by,
                             execution_user_id, started_at, finished_at, exit_code, summary)
            values (${orgId}, ${top}, ${top}, ${`owner task ${top.slice(0, 8)}`}, ${`Owner task ${stamp}`}, 'user', 'succeeded', 1,
                    ${owner!.id}, ${owner!.id}, now(), now(), 0, 'Started a task below.')
        `;
        await sql`
            insert into job (org_id, id, root_job_id, command, title, title_origin, status, attempts, created_by,
                             execution_user_id, lease_token, lease_expires_at, started_at, orchestrator_root_job_id)
            values (${orgId}, ${child}, ${child}, ${`nested task ${child.slice(0, 8)}`}, ${`Nested task ${stamp}`}, 'user', 'running', 1,
                    ${owner!.id}, ${owner!.id}, ${lease}, now() + interval '1 day', now(), ${top})
        `;
        await sql`
            insert into job_question (org_id, job_id, question_id, attempt, lease_token, questions, state, asked_at)
            values (${orgId}, ${child}, ${`toolu_${child.slice(0, 8)}`}, 1, ${lease}, ${sql.json([QUESTION] as never)},
                    'pending', now())
        `;
        return { top, child, stamp };
    });

test('a member sees and answers a nested question of another member’s task, under their own name', async ({ page }) => {
    // The organization the session is in: the signed-in account may belong to more than one.
    const session = (await (await page.request.get('/api/auth/me')).json()) as { organization: { id: string } };
    const { top, child, stamp } = await seedOthersTree(session.organization.id);
    const me = await sessionAuthor(page);
    await page.goto(`/tasks/${top}`);
    await expect(page.getByRole('heading', { name: `Nested task ${stamp} asks` })).toBeVisible();
    const question = page.locator('.question');
    await question.getByRole('radio', { name: /SQLite/ }).check();
    await question.getByRole('button', { name: 'Submit' }).click();
    await expect(question.locator('[aria-live="polite"]')).toContainText(`Answered by ${me.name ?? me.login}`);

    await page.goto(`/tasks/${child}`);
    await expect(page.locator('.question [aria-live="polite"]')).toContainText(`Answered by ${me.name ?? me.login}`);
});

test('another organization’s task: no title, /tree is 404', async ({ page }) => {
    const foreign = crypto.randomUUID();
    const title = `Secret of another organization ${Date.now()}`;
    await withSql(async (sql) => {
        const other = `other-${Date.now()}`;
        await sql`insert into organization (id, name) values (${other}, 'Another')`;
        await sql`
            insert into job (org_id, id, root_job_id, command, title, title_origin, status, attempts, started_at,
                             finished_at, exit_code)
            values (${other}, ${foreign}, ${foreign}, 'secret command', ${title}, 'user', 'succeeded', 1, now(), now(), 0)
        `;
    });
    const response = await page.request.get(`/api/jobs/${foreign}/tree`);
    expect(response.status()).toBe(404);
    expect(await response.text()).not.toContain(title);
    await page.goto(`/tasks/${foreign}`);
    await expect(page.getByRole('heading', { name: 'Tasks below' })).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(title);
});
