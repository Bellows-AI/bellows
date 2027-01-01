import type { Page } from '@playwright/test';

const LONG = 'refactor-'.repeat(20);

/** Rewrite the first two inbox rows the real board answers with an unbroken title and repository, and give the first a
 *  nested line with the same unbroken title; every other field, and every other row, stays the seed's. */
export async function routeLongTasks(page: Page): Promise<void> {
    await page.route('**/api/tasks*', async (route) => {
        const response = await route.fetch();
        const body = (await response.json()) as {
            page: {
                items: Array<{ id: string; command: string; repo: string; below: { total: number; lines: unknown[] } }>;
            };
        };
        for (const item of body.page.items.slice(0, 2)) {
            item.command = `${LONG}${LONG}`;
            item.repo = `acme/${LONG}`;
        }
        const first = body.page.items[0];
        if (first !== undefined) {
            const line = {
                id: crypto.randomUUID(),
                parentTaskId: first.id,
                title: `${LONG}${LONG}`,
                repo: `acme/${LONG}`,
                status: 'running',
                finished: false,
                needsAnswer: false,
                waitsForTasks: false,
                cancelRequestedAt: null,
                doneAt: null,
                archivedAt: null,
                waitReason: null,
                waitTerminalReason: null,
                activityAt: new Date().toISOString(),
            };
            first.below.lines = [line, ...first.below.lines];
            first.below.total += 1;
        }
        await route.fulfill({ response, json: body });
    });
}
