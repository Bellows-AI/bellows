import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { wrappedButtons } from './page-health.js';

/**
 * The application-wide interaction, contrast, and motion check (issue 189): the rendered values
 * the static stylesheet contracts can only describe. WCAG ratios are computed in the browser
 * from computed rgb() values — no Node-side reimplementation of the token recipes — and the
 * focus measurements run in both themes by flipping `data-theme` on <html>. Reduced motion is
 * matrix.spec.ts's.
 * Runs on the open board (AUTH_MODE=none, seeded offline server) beside navigation.spec.ts.
 */

type Pair = readonly [fg: string, bg: string];

/** The WCAG 2.2 AA thresholds: one per matrix, so no pair can silently omit its own. */
const TEXT_THRESHOLD = 4.5;
const BOUNDARY_THRESHOLD = 3;

/** Text pairs at the 4.5:1 normal-text threshold: every token that ever carries text, on every
 * surface it sits on — including the lamp colors, which pills and status lines render as text. */
const TEXT_PAIRS: readonly Pair[] = [
    ['--ink', '--surface'],
    ['--ink', '--surface-raised'],
    ['--ink', '--surface-soft'],
    ['--ink', '--surface-sunken'],
    ['--ink-muted', '--surface'],
    ['--ink-muted', '--surface-raised'],
    ['--ink-muted', '--surface-soft'],
    ['--ink-muted', '--surface-sunken'],
    ['--accent', '--surface'],
    ['--accent', '--surface-raised'],
    ['--accent', '--surface-soft'],
    ['--accent', '--surface-sunken'],
    ['--ink-inverse', '--accent'],
    ['--on-warn', '--lamp-wait'],
    ['--on-bad', '--lamp-stop'],
    ['--lamp-run', '--surface'],
    ['--lamp-run', '--surface-raised'],
    ['--lamp-wait', '--surface'],
    ['--lamp-wait', '--surface-raised'],
    ['--lamp-stop', '--surface'],
    ['--lamp-stop', '--surface-raised'],
    ['--lamp-run', '--surface-soft'],
    ['--lamp-wait', '--surface-soft'],
    ['--lamp-stop', '--surface-soft'],
    ['--lamp-run', '--surface-sunken'],
    ['--lamp-wait', '--surface-sunken'],
    ['--lamp-stop', '--surface-sunken'],
    ['--lamp-done', '--surface'],
    ['--lamp-done', '--surface-soft'],
    ['--lamp-done', '--surface-raised'],
] as const;

/** Non-text pairs at the 3:1 boundary threshold: the series fill and the focus ring's worst
 * adjacent surface. The gridlines and hairlines are decorative by contract (design-system.md). */
const BOUNDARY_PAIRS: readonly Pair[] = [
    ['--chart-primary', '--surface'],
    ['--accent', '--surface-sunken'],
] as const;

/** A text token over a stack of fills, bottom first: the opaque surface the primitive sits on,
 * then any translucent wash painted over it. */
type Composite = readonly [label: string, text: string, layers: readonly string[]];

/** The surfaces a status pill, chip or banner actually sits on: panels (soft), dialogs (raised), the page (a
 * header's status pill), and a hovered table row (sunken). */
const SITTING_ON = ['--surface-raised', '--surface-soft', '--surface', '--surface-sunken'] as const;

/** The text colours a list row prints, each measured over the hover tint. */
const ROW_INKS = ['--ink-muted', '--accent', '--lamp-run', '--lamp-wait', '--lamp-stop', '--lamp-done'] as const;

/** Every wash-backed text pair the primitives render (redesign plan §1.1). The opaque matrix
 * above cannot measure these: its canvas paints each token opaque, so a 16% wash would read as
 * the full lamp color. The button rows are opaque fills, measured here beside their variants. */
const COMPOSITE_PAIRS: readonly Composite[] = [
    ...SITTING_ON.flatMap((surface): Composite[] => [
        [`pill-ok on ${surface}`, '--lamp-run', [surface, '--ok-wash']],
        [`pill-warn on ${surface}`, '--lamp-wait', [surface, '--warn-wash']],
        [`pill-bad on ${surface}`, '--lamp-stop', [surface, '--bad-wash']],
        [`pill-done on ${surface}`, '--lamp-done', [surface, '--done-wash']],
        [`pill-accent on ${surface}`, '--accent', [surface, '--accent-wash']],
        // The task status text (`.task-status`): muted label, and the two emphasized ones on bare surfaces.
        [`task-status on ${surface}`, '--ink-muted', [surface]],
        // A hovered row's tint under everything a row prints; a row never sits on the sunken tier.
        ...(surface === '--surface-sunken' ? [] : ROW_INKS).map(
            (ink): Composite => [`${ink} on a hovered row on ${surface}`, ink, [surface, '--row-hover']]
        ),
        [`task-status failed on ${surface}`, '--lamp-stop', [surface]],
        [`task-status answer on ${surface}`, '--accent', [surface]],
        [`inbox-chip on ${surface}`, '--ink', [surface, '--accent-wash']],
        [`banner-warn on ${surface}`, '--ink', [surface, '--warn-wash']],
        [`banner-bad on ${surface}`, '--ink', [surface, '--bad-wash']],
        [`banner-info on ${surface}`, '--ink', [surface, '--accent-wash']],
    ]),
    ['primary button', '--ink-inverse', ['--accent']],
    ['primary button hover', '--ink-inverse', ['--accent-hover']],
    ['primary button pressed', '--ink-inverse', ['--accent-pressed']],
    ['primary button disabled', '--ink-muted', ['--surface-strong']],
    // The red verdict buttons (.chat-remove, .chat-stop, danger) rest transparent, so their
    // label is measured on each surface they sit on, then on their own hover wash.
    ...(
        [
            ['chat-remove / danger', '--lamp-stop', '--bad-wash'],
            ['chat-stop', '--lamp-stop', '--bad-wash'],
        ] as const
    ).flatMap(([name, ink, wash]): Composite[] => [
        ...SITTING_ON.map((surface): Composite => [`${name} at rest on ${surface}`, ink, [surface]]),
        ...SITTING_ON.map((surface): Composite => [`${name} hover on ${surface}`, ink, [surface, wash]]),
    ]),
    ['secondary button', '--ink', ['--surface-strong']],
    ['secondary button hover', '--ink', ['--surface-hover']],
    ['secondary button pressed', '--ink', ['--surface-pressed']],
    ['danger button hover', '--lamp-stop', ['--surface', '--bad-wash']],
    ['avatar initials', '--ink', ['--surface-strong']],
];

/** Flips the palette by attribute — the light theme rides `data-theme="light"` on <html>, so
 * both themes render from the same server without touching persistence. */
const setTheme = (page: Page, theme: 'dark' | 'light') =>
    theme === 'light'
        ? page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
        : page.evaluate(() => document.documentElement.removeAttribute('data-theme'));

/** WCAG 2.2 contrast for one token pair, computed in the page. Chrome serializes computed
 * colors in whatever space the token was written in (`oklch(…)`), so each color is rasterized
 * through a one-pixel canvas — the browser's own conversion to sRGB bytes, not a Node-side or
 * hand-rolled reimplementation of the token recipes. */
async function measure(page: Page, pair: Pair): Promise<{ pair: Pair; ratio: number }> {
    const ratio = await page.evaluate(([fgToken, bgToken]) => {
        const probe = document.createElement('div');
        probe.style.color = `var(${fgToken})`;
        probe.style.backgroundColor = `var(${bgToken})`;
        document.body.appendChild(probe);
        const styles = getComputedStyle(probe);
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        const context = canvas.getContext('2d', { willReadFrequently: true })!;
        const luminance = (cssColor: string) => {
            context.fillStyle = cssColor;
            context.fillRect(0, 0, 1, 1);
            const channels = context.getImageData(0, 0, 1, 1).data;
            const [r, g, b] = [channels[0]!, channels[1]!, channels[2]!].map((channel) => {
                const s = channel / 255;
                // The WCAG sRGB linearization cutoff.
                return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const fg = luminance(styles.color);
        const bg = luminance(styles.backgroundColor);
        probe.remove();
        const [hi, lo] = fg > bg ? [fg, bg] : [bg, fg];
        return (hi + 0.05) / (lo + 0.05);
    }, pair);
    return { pair, ratio };
}

/** WCAG 2.2 contrast for a text token over a stack of possibly translucent fills, computed in the
 * page. Each token's computed color is split into its alpha (the serialized `/ a` component) and
 * its opaque color, which the one-pixel canvas converts to sRGB bytes; the stack is then
 * alpha-composited in JS channel by channel in gamma-encoded sRGB — c = a·fg + (1−a)·bg, the way
 * the browser blends a translucent background — and the text is composited over the result. */
async function measureComposite(page: Page, [label, text, layers]: Composite): Promise<number> {
    const ratio = await page.evaluate(
        ({ textToken, layerTokens }) => {
            const canvas = document.createElement('canvas');
            canvas.width = 1;
            canvas.height = 1;
            const context = canvas.getContext('2d', { willReadFrequently: true })!;
            const probe = document.createElement('div');
            document.body.appendChild(probe);
            const resolve = (token: string) => {
                probe.style.backgroundColor = `var(${token})`;
                const css = getComputedStyle(probe).backgroundColor;
                // `oklab(… / 0.16)` and `color(srgb … / 0.16)` carry alpha after a slash; the legacy
                // `rgba(r, g, b, a)` form as a fourth argument. Everything else is opaque.
                const slash = /^(.*?)\s*\/\s*([\d.]+)(%?)\s*\)$/.exec(css);
                const legacy = /^rgba\(([^,]+),([^,]+),([^,]+),([^)]+)\)$/.exec(css);
                let alpha = 1;
                let opaque = css;
                if (slash) {
                    alpha = Number(slash[2]) / (slash[3] ? 100 : 1);
                    opaque = `${slash[1]})`;
                } else if (legacy) {
                    alpha = Number(legacy[4]);
                    opaque = `rgb(${legacy[1]},${legacy[2]},${legacy[3]})`;
                }
                context.clearRect(0, 0, 1, 1);
                context.fillStyle = opaque;
                context.fillRect(0, 0, 1, 1);
                const bytes = context.getImageData(0, 0, 1, 1).data;
                return { rgb: [bytes[0]!, bytes[1]!, bytes[2]!], alpha };
            };
            const over = (bottom: number[], top: { rgb: number[]; alpha: number }) =>
                top.rgb.map((channel, i) => top.alpha * channel + (1 - top.alpha) * bottom[i]!);
            const [base, ...washes] = layerTokens.map(resolve);
            let background = base!.rgb;
            for (const wash of washes) background = over(background, wash);
            const foreground = over(background, resolve(textToken));
            probe.remove();
            const luminance = (rgb: number[]) => {
                const [r, g, b] = rgb.map((channel) => {
                    const s = channel / 255;
                    // The WCAG sRGB linearization cutoff.
                    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
                });
                return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
            };
            const fg = luminance(foreground);
            const bg = luminance(background);
            const [hi, lo] = fg > bg ? [fg, bg] : [bg, fg];
            return (hi + 0.05) / (lo + 0.05);
        },
        { textToken: text, layerTokens: [...layers] }
    );
    test.info().annotations.push({ type: 'contrast', description: `${label}: ${ratio.toFixed(2)}:1` });
    return ratio;
}

async function assertRing(target: Locator, label: string) {
    await target.focus();
    const ring = await target.evaluate((el) => {
        const s = getComputedStyle(el);
        return { style: s.outlineStyle, width: s.outlineWidth, offset: s.outlineOffset, color: s.outlineColor };
    });
    expect(ring.style, `${label} outline style`).toBe('solid');
    expect(ring.width, `${label} outline width`).toBe('2px');
    expect(ring.offset, `${label} outline offset`).toBe('2px');
    expect(ring.color, `${label} outline color resolves`).not.toBe('transparent');
}

/** A text control's focus: its frame takes the focus fill and no line is drawn. The outline stays, transparent,
 * because forced colors repaint it as the system highlight. */
async function assertFieldFocus(target: Locator, frame: Locator, label: string) {
    await target.focus();
    const fill = await target.evaluate((el) => {
        const probe = document.createElement('div');
        probe.style.backgroundColor = 'var(--field-focus)';
        el.ownerDocument.body.appendChild(probe);
        const color = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return color;
    });
    await expect(frame, `${label} fill`).toHaveCSS('background-color', fill);
    await expect(target, `${label} outline`).toHaveCSS('outline-color', 'rgba(0, 0, 0, 0)');
    await expect(target, `${label} outline style`).toHaveCSS('outline-style', 'solid');
}

/**
 * The inbox toolbar's controls, by their accessible names rather than by a literal id: the search
 * field's aria-label, and the repository trigger whose name carries its current value.
 */
const inboxSearch = (page: Page): Locator => page.locator('.inbox-search').getByLabel('Search');
const inboxRepo = (page: Page): Locator => page.locator('.inbox-toolbar').getByRole('button', { name: /^Repository:/ });

test.describe('polish (issue 189)', () => {
    for (const theme of ['dark', 'light'] as const) {
        test(`the contrast matrix meets WCAG AA in the ${theme} theme`, async ({ page }) => {
            await page.goto('/');
            await setTheme(page, theme);
            const failures: string[] = [];
            for (const [pairs, threshold] of [
                [TEXT_PAIRS, TEXT_THRESHOLD],
                [BOUNDARY_PAIRS, BOUNDARY_THRESHOLD],
            ] as const) {
                for (const pair of pairs) {
                    const { ratio } = await measure(page, pair);
                    if (ratio < threshold) {
                        failures.push(`${pair[0]} on ${pair[1]} = ${ratio.toFixed(2)}:1, needs ${threshold}:1`);
                    }
                }
            }
            expect(failures, `${theme} theme contrast failures`).toEqual([]);
        });

        test(`every wash-backed text pair clears AA once composited in the ${theme} theme`, async ({ page }) => {
            await page.goto('/');
            await setTheme(page, theme);
            const failures: string[] = [];
            for (const pair of COMPOSITE_PAIRS) {
                const ratio = await measureComposite(page, pair);
                if (ratio < TEXT_THRESHOLD)
                    failures.push(`${pair[0]} = ${ratio.toFixed(2)}:1, needs ${TEXT_THRESHOLD}:1`);
            }
            expect(failures, `${theme} theme composite contrast failures`).toEqual([]);
        });

        test(`the composite probe keeps a wash's alpha in the ${theme} theme`, async ({ page }) => {
            // Negative control: the dark washes are translucent, and were their alpha dropped the
            // probe would read a lamp on its own wash as the lamp on itself — 1:1 — so a pass
            // above would mean nothing. The light washes are opaque tints and must read the same.
            await page.goto('/');
            await setTheme(page, theme);
            expect(
                await measureComposite(page, ['lamp vs its own wash', '--lamp-run', ['--surface-raised', '--ok-wash']])
            ).toBeGreaterThan(TEXT_THRESHOLD);
        });

        test(`focus rings stay visible on every control kind in the ${theme} theme`, async ({ page }) => {
            await page.goto('/');
            await setTheme(page, theme);
            await assertRing(page.locator('.sidenav-link').first(), 'sidenav link');
            await assertRing(page.locator('#range-select'), 'range dropdown trigger');
            await page.goto('/tasks');
            await setTheme(page, theme);
            await assertFieldFocus(inboxSearch(page), page.locator('.inbox-search'), 'inbox search input');
            await assertRing(inboxRepo(page), 'inbox repository trigger');
            await assertRing(page.locator('.inbox-tab').first(), 'inbox tab');
        });
    }

    // No caller selects a figure today, so the state is forced on one: the selected label is accent text and must
    // clear AA over whatever fill it sits on, in both themes.
    for (const theme of ['dark', 'light'] as const) {
        test(`the selected token figure's label clears AA in the ${theme} theme`, async ({ page }) => {
            await page.goto('/');
            const figure = page.locator('.usage-figure').first();
            await figure.waitFor({ state: 'attached' });
            await setTheme(page, theme);
            await figure.evaluate((el) => el.setAttribute('aria-current', 'true'));
            const ratio = await page
                .locator(".usage-figure[aria-current='true'] .usage-figure-label")
                .evaluate((label) => {
                    const canvas = document.createElement('canvas');
                    canvas.width = 1;
                    canvas.height = 1;
                    const context = canvas.getContext('2d', { willReadFrequently: true })!;
                    const bytes = (css: string) => {
                        context.clearRect(0, 0, 1, 1);
                        context.fillStyle = css;
                        context.fillRect(0, 0, 1, 1);
                        const d = context.getImageData(0, 0, 1, 1).data;
                        return { rgb: [d[0]!, d[1]!, d[2]!], alpha: d[3]! / 255 };
                    };
                    // The first ancestor that paints an opaque fill; a translucent one is composited on top of it.
                    const washes: Array<{ rgb: number[]; alpha: number }> = [];
                    let node: Element | null = label;
                    let base = [0, 0, 0];
                    while (node) {
                        const fill = bytes(getComputedStyle(node).backgroundColor);
                        if (fill.alpha === 1) {
                            base = fill.rgb;
                            break;
                        }
                        if (fill.alpha > 0) washes.push(fill);
                        node = node.parentElement;
                    }
                    let background = base;
                    for (const wash of washes.reverse())
                        background = wash.rgb.map((c, i) => wash.alpha * c + (1 - wash.alpha) * background[i]!);
                    const luminance = (rgb: number[]) => {
                        const [r, g, b] = rgb.map((c) => {
                            const v = c / 255;
                            return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
                        });
                        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
                    };
                    const fg = luminance(bytes(getComputedStyle(label).color).rgb);
                    const bg = luminance(background);
                    const [hi, lo] = fg > bg ? [fg, bg] : [bg, fg];
                    return (hi + 0.05) / (lo + 0.05);
                });
            expect(ratio, `selected figure label in ${theme}`).toBeGreaterThanOrEqual(TEXT_THRESHOLD);
        });
    }

    // A section header's button never wraps its label at 390px: the header drops it under the title.
    test('a section header button keeps its label on one line on a phone', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        let measured = 0;
        for (const path of ['/settings/organization/notifications', '/settings/workspace']) {
            await page.goto(path);
            await expect(page.locator('.panel-head > button').first()).toBeVisible({ timeout: 30_000 });
            const result = await wrappedButtons(page, '.panel-head > button');
            expect(result.wrapped, `${path} buttons that wrap`).toEqual([]);
            measured += result.measured;
        }
        expect(measured, 'header buttons measured').toBeGreaterThan(0);
    });

    // A count is shown only above zero, as the inbox tabs do.
    test('no section or tab wears a count of zero', async ({ page }) => {
        const zeros: string[] = [];
        for (const path of [
            '/settings/organization/notifications',
            '/settings/organization/variables',
            '/settings/workspace',
        ]) {
            await page.goto(path);
            await expect(page.locator('main h2, main [role="tab"]').first()).toBeVisible({ timeout: 30_000 });
            await page.waitForLoadState('networkidle');
            const counts = await page.locator('.count, .env-tab-count').allTextContents();
            zeros.push(...counts.filter((text) => text.trim() === '0').map((text) => `${path}: ${text}`));
            // Whatever tab or heading is on screen, its text does not end in a bare 0.
            const heads = await page.locator('main h2, main [role="tab"]').allTextContents();
            zeros.push(...heads.filter((text) => /\D0$/.test(text.trim())).map((text) => `${path}: ${text}`));
        }
        expect(zeros).toEqual([]);
    });

    // The inbox tabs are links, which matrix.spec.ts's compact-target sweep exempts; every other
    // control here is in that sweep at 390.
    test('the inbox tabs clear 44px at 390px', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 800 });
        await page.goto('/tasks');
        const box = await page.locator('.inbox-tab').first().boundingBox();
        expect(box?.height ?? 0, 'inbox tab touch target').toBeGreaterThanOrEqual(44);
    });

    test('forced colors keep keyboard focus visible', async ({ page }) => {
        await page.emulateMedia({ forcedColors: 'active' });
        await page.goto('/');
        // The system repaint recolors the tokens; the ring is pinned to the system highlight so
        // it survives, and the control kinds the shared rule serves keep an outline.
        await assertRing(page.locator('#range-select'), 'range dropdown trigger');
        await page.goto('/tasks');
        await assertRing(inboxRepo(page), 'inbox repository trigger');
    });
});

test('data cells and status lines read in Inter with tabular figures, never mono', async ({ page }) => {
    let cells = 0;
    for (const route of ['/', '/settings/organization/notifications']) {
        await page.goto(route);
        await page.waitForLoadState('networkidle');
        // The dashboard's data table (By model, collapsed) mounts once the stats read lands.
        if (route === '/') await page.locator('table.data').first().waitFor({ state: 'attached' });
        const seen = await page.locator('table.data td:not(:first-child), .status').evaluateAll((nodes) =>
            nodes.map((node) => {
                const style = getComputedStyle(node);
                return { family: style.fontFamily, numeric: style.fontVariantNumeric, table: node.tagName === 'TD' };
            })
        );
        for (const cell of seen) {
            expect(cell.family).toMatch(/^"?Inter/);
            expect(cell.family).not.toMatch(/IBM Plex Mono|monospace/);
            if (cell.table) expect(cell.numeric).toContain('tabular-nums');
        }
        cells += seen.length;
    }
    expect(cells, 'at least one data cell or status line was measured').toBeGreaterThan(0);
    expect(await page.evaluate(() => document.fonts.check('14px "Inter"'))).toBe(true);
});

/**
 * A dialog never opens on top of another. An observer records the most `role="dialog"` elements the document ever
 * held at once, so a second one that flashes open between two steps is caught as well as one that stays.
 */
const MAX_DIALOGS_KEY = 'maxDialogs';
const watchDialogs = (page: Page) =>
    page.addInitScript((key) => {
        // sessionStorage outlives the full page loads between settings pages, so the maximum covers the whole walk.
        new MutationObserver(() => {
            const open = document.querySelectorAll('[role="dialog"]').length;
            if (open > Number(sessionStorage.getItem(key) ?? 0)) sessionStorage.setItem(key, String(open));
        }).observe(document, { childList: true, subtree: true });
    }, MAX_DIALOGS_KEY);
const maxDialogs = (page: Page) => page.evaluate((key) => Number(sessionStorage.getItem(key) ?? 0), MAX_DIALOGS_KEY);

test.describe('dialogs', () => {
    const PREFIX = 'E2E POLISH';
    const spare = `${PREFIX} Spare`;
    const used = `${PREFIX} Used`;
    const executor = `${PREFIX} Executor`;

    test('a dialog never opens over another', async ({ page }) => {
        test.setTimeout(120_000);
        await watchDialogs(page);
        await page.route('**/api/provider-connections/verify', (route) =>
            route.fulfill({ json: { ok: true, models: ['model-e2e-a'] } })
        );
        const create = async (name: string, provider: string) => {
            const response = await page.request.post('/api/provider-connections', {
                data: { scope: 'org', name, provider, key: 'sk-e2e-polish' },
            });
            expect(response.status(), `create ${name}`).toBe(201);
            return ((await response.json()) as { id: string }).id;
        };
        const actions = (owner: string) => page.getByRole('button', { name: `Actions for ${owner}`, exact: true });
        const menuAction = async (owner: string, action: string) => {
            await actions(owner).evaluate((el) => el.scrollIntoView({ block: 'center' }));
            await actions(owner).click();
            await page.getByRole('menu').getByRole('menuitem', { name: action, exact: true }).click();
        };
        const connectionId = await create(used, 'anthropic');
        await create(spare, 'openrouter');
        const made = await page.request.post('/api/org/executors', {
            data: {
                name: executor,
                type: 'claude-code',
                config: { model: 'claude-sonnet-5-5' },
                gateFixRounds: 3,
                runnerClass: null,
                providerConnectionId: connectionId,
            },
        });
        expect(made.status(), 'create executor').toBe(201);
        try {
            await page.goto('/settings/providers');

            // Add provider: the wizard's steps are one dialog, never a second one per step.
            await page.getByRole('button', { name: 'Add provider' }).first().click();
            const wizard = page.getByRole('dialog', { name: 'Add provider' });
            await wizard.getByRole('radio', { name: /^Anthropic/ }).check();
            await wizard.getByRole('button', { name: 'Next' }).click();
            await wizard.getByLabel('API key').fill('sk-ant-api03-e2e-polish');
            await expect(wizard.getByRole('status', { name: 'Key check' })).toContainText('✓', { timeout: 10_000 });
            await wizard.getByRole('button', { name: 'Next' }).click();
            await expect(page.getByRole('dialog')).toHaveCount(1);
            await wizard.getByRole('button', { name: 'Cancel' }).click();
            await expect(page.getByRole('dialog')).toHaveCount(0);

            // Add executor: the provider's own dialog.
            await page.getByRole('button', { name: `Add executor on ${used}`, exact: true }).click();
            await expect(page.getByRole('dialog', { name: 'Add executor' })).toHaveCount(1);
            await expect(page.getByRole('dialog')).toHaveCount(1);
            await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
            await expect(page.getByRole('dialog')).toHaveCount(0);

            // Removing a provider with executors asks to move them; one with none asks once.
            await menuAction(`provider ${used}`, 'Remove');
            await expect(page.getByRole('dialog')).toHaveCount(1);
            await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
            await expect(page.getByRole('dialog')).toHaveCount(0);
            await menuAction(`provider ${spare}`, 'Remove');
            await expect(page.getByRole('dialog')).toHaveCount(1);
            await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
            await expect(page.getByRole('dialog')).toHaveCount(0);

            // The organization default: made from a row's menu without a dialog; Remove then refuses with one
            // notice, and once the default is cleared the delete confirmation is the only dialog, through to its end.
            await menuAction(`executor ${executor}`, 'Make organization default');
            await expect(page.getByRole('dialog')).toHaveCount(0);
            await menuAction(`executor ${executor}`, 'Remove');
            await expect(page.getByRole('dialog')).toHaveCount(1);
            await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click();
            await expect(page.getByRole('dialog')).toHaveCount(0);
            await menuAction(`executor ${executor}`, 'Clear organization default');
            await expect(page.getByRole('dialog')).toHaveCount(0);
            await menuAction(`executor ${executor}`, 'Remove');
            await expect(page.getByRole('dialog')).toHaveCount(1);
            await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
            await expect(page.getByRole('dialog')).toHaveCount(0);
            await menuAction(`executor ${executor}`, 'Remove');
            await expect(page.getByRole('dialog')).toHaveCount(1);
            await page.getByRole('dialog').getByRole('button', { name: 'Delete profile' }).click();
            await expect(page.getByRole('dialog')).toHaveCount(0);
            await expect(page.getByRole('row').filter({ hasText: executor })).toHaveCount(0);

            // Skill upload: the editor opens in the page, never in a dialog, and a refused file says so inline.
            await page.goto('/settings/skills');
            await page.getByRole('button', { name: 'Upload .zip' }).first().click();
            await expect(page.getByRole('dialog')).toHaveCount(0);
            const chooser = page.getByLabel('Choose a .zip file');
            await expect(chooser).toBeAttached();
            await chooser.setInputFiles({
                name: 'not-a-skill.zip',
                mimeType: 'application/zip',
                buffer: Buffer.from('x'),
            });
            await expect(page.getByRole('dialog')).toHaveCount(0);
            await page.getByRole('button', { name: 'Close editor' }).click();

            // The unsaved-changes confirmation, raised by leaving a dirty skill editor: one dialog, and the draft
            // survives Continue editing.
            await page.goto('/settings/skills');
            await page.getByRole('button', { name: 'New skill' }).first().click();
            await page.getByLabel('Name', { exact: true }).fill('polish-draft');
            await page.getByRole('link', { name: 'Providers' }).first().click();
            await expect(page.getByRole('dialog')).toHaveCount(1);
            await page.getByRole('button', { name: 'Continue editing' }).click();
            await expect(page.getByRole('dialog')).toHaveCount(0);
            await expect(page.getByLabel('Name', { exact: true })).toHaveValue('polish-draft');

            expect(await maxDialogs(page), 'the most dialogs open at once during the walk').toBeLessThanOrEqual(1);
        } finally {
            const org = (await (await page.request.get('/api/org/executors')).json()) as {
                executors: { id: string; name: string }[];
            };
            for (const row of org.executors.filter((r) => r.name.startsWith(PREFIX)))
                await page.request.delete(`/api/org/executors/${row.id}`);
            const listed = (await (await page.request.get('/api/provider-connections')).json()) as {
                connections: { id: string; name: string }[];
            };
            for (const row of listed.connections.filter((r) => r.name.startsWith(PREFIX)))
                await page.request.delete(`/api/provider-connections/${row.id}`);
        }
    });
});
