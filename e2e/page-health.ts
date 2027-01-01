import type { Page } from '@playwright/test';
import type { Theme } from './screenshot-matrix.js';

/**
 * What a missing null guard looks like to a reader. A literal 'NaN' or 'undefined' on screen is
 * caught by neither type checking nor the SSR smoke test.
 */
export const FORBIDDEN = ['NaN', 'undefined', 'Infinity', '[object Object]'];

/** Every console error, uncaught page error and failed request the page raises, as it raises them. */
export function watchConsole(page: Page): string[] {
    const problems: string[] = [];
    page.on('console', (msg) => {
        if (msg.type() === 'error') problems.push(`console: ${msg.text()}`);
    });
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('requestfailed', (r) => {
        // The task poll cancels its own read when the question changes (a filter, the open task page): not a failure.
        if (r.failure()?.errorText === 'net::ERR_ABORTED' && /\/api\/tasks\?/.test(r.url())) return;
        // The archive dialog aborts its count read when it closes before the count arrives.
        if (r.failure()?.errorText === 'net::ERR_ABORTED' && /\/api\/jobs\/[^/?]+\/archive-preview$/.test(r.url()))
            return;
        problems.push(`requestfailed: ${r.url()}`);
    });
    return problems;
}

/** Both theme mechanisms the bootstrap reads — the stored preference and the OS scheme — so the
 *  real before-paint path picks the theme on both origins and across every navigation. */
export async function useTheme(page: Page, theme: Theme): Promise<void> {
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((t) => localStorage.setItem('factory.theme', t), theme);
}

/**
 * The labels of the visible buttons under `scope` that break onto more than one line, and how many buttons were
 * measured. A button label never wraps: a section header drops the button under its title instead.
 */
export async function wrappedButtons(page: Page, scope: string): Promise<{ measured: number; wrapped: string[] }> {
    return page.locator('main').evaluate((main, selector) => {
        const buttons = [...main.querySelectorAll<HTMLElement>(selector)].filter((el) => el.offsetParent !== null);
        const wrapped = buttons.filter((button) => {
            const range = document.createRange();
            range.selectNodeContents(button);
            return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size > 1;
        });
        return { measured: buttons.length, wrapped: wrapped.map((button) => button.textContent?.trim() ?? '') };
    }, scope);
}
