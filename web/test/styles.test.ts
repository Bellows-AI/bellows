import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { INTEGRATION_CATALOG } from '@factory-ai/core/integrations';

const webSrc = fileURLToPath(new URL('../src', import.meta.url));
const docPath = fileURLToPath(new URL('../../docs/design-system.md', import.meta.url));
const specimenDir = fileURLToPath(new URL('../../e2e/specimen', import.meta.url));

// Functional color syntaxes join hex and rgb/hsl, matched case-insensitively because CSS
// function names are. `transparent` and `currentColor` are theme keywords, not literals,
// so the named-color list below leaves them out — `currentColor` is in active use.
const COLOR_RE =
    /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)|okl(ch|ab)\([^)]*\)|hwb\([^)]*\)|(lab|lch|light-dark|color(-mix)?)\([^)]*\)/gi;

// A named color only counts where a VALUE can start — after a declaration's `:` or a
// function's `(`/`,` — so property names ("white-space"), selectors and prose never collide
// with the list.
const NAMED_COLOR_RE = new RegExp(
    `(?<=[:,(]\\s*)(${'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen'
        .split(' ')
        .join('|')})\\b`,
    'gi'
);

/** Block comments removed, so prose cannot mint phantom tokens, classes or color mentions. */
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** One block's [start, end) span, by brace counting from its opening `{` at or after `start`.
 * Split out of `blockSpans` so its own nested loop does not add to that function's cognitive
 * complexity. */
const closedBlockSpan = (css: string, start: number): [number, number] | null => {
    let depth = 0;
    for (let i = css.indexOf('{', start); i < css.length; i++) {
        if (css[i] === '{') depth++;
        if (css[i] === '}') {
            depth--;
            if (depth === 0) return [start, i + 1];
        }
    }
    return null;
};

/** A block's [start, end) spans, by brace counting from each match of `openRe`. */
const blockSpans = (css: string, openRe: RegExp, missing: string): Array<[number, number]> => {
    const spans: Array<[number, number]> = [];
    for (const open of css.matchAll(openRe)) {
        const span = closedBlockSpan(css, open.index!);
        if (!span) throw new Error(missing);
        spans.push(span);
    }
    return spans;
};

/** Both token blocks — dark `:root` and light `:root[data-theme]`, in `styles/tokens.css` — the
 * only legal homes for color literals. A light theme (issue 117's toggle ships the palette in
 * 148) is a second `:root` block, nothing more. */
const tokenSpans = (css: string): Array<[number, number]> => {
    const spans = blockSpans(css, /^:root[^{\n]*\{/gm, 'styles/tokens.css token block never closes');
    expect(spans.length, 'styles/tokens.css has no token blocks').toBeGreaterThan(0);
    return spans;
};

/** The `@theme` blocks (`@theme inline` and the static one): Tailwind plumbing that references
 * tokens rather than consuming them, so the definition guards read it, but the use guard does
 * not — a `--color-*` row pointing at `var(--surface)` is not a call site. */
const themeSpans = (css: string): Array<[number, number]> =>
    blockSpans(css, /^@theme[^{\n]*\{/gm, 'styles/tokens.css @theme block never closes');

/** Every shipped stylesheet in cascade order: the entry plus each local file its `@import`s
 * names. The graph is flat — the ownership suite pins that no file but the entry imports. */
const readShipped = (): Array<{ rel: string; text: string }> => {
    const files = [{ rel: 'styles.css', text: readFileSync(join(webSrc, 'styles.css'), 'utf8') }];
    for (const match of files[0]!.text.matchAll(/^@import "(\.[^"]+)";$/gm)) {
        const rel = match[1]!.replace(/^\.\//, '');
        files.push({ rel, text: readFileSync(join(webSrc, rel), 'utf8') });
    }
    return files;
};

/** The style system as one text, local imports replaced by the files they name — the cascade the
 * browser sees, so order-sensitive checks survive the #321 split. */
const shippedCss = (): string =>
    readShipped()
        .map((f) => (f.rel === 'styles.css' ? f.text.replace(/^@import "[^"]+";$/gm, '') : f.text))
        .join('\n');

const walkFiles = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walkFiles(path) : [path];
    });

const lineAt = (text: string, index: number) => text.slice(0, index).split('\n').length;

/** Every flat rule as [prelude, body]. Preludes are collected at any depth, so rules inside
 * @layer/@media land too; wrappers (@layer, @media) drop out because their body holds no
 * declaration. */
const rules = (css: string): Array<[string, string]> => {
    const parsed: Array<[string, string]> = [];
    for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const prelude = match[1]!;
        const body = match[2]!;
        if (/[a-zA-Z-]+\s*:/.test(body)) parsed.push([prelude.trim(), body]);
    }
    return parsed;
};

/** Left-edge stripes: a `border-left` / `border-inline-start` (or its `-width`) above 1px, or an inset
 * box-shadow that offsets along x only. A 1px `--line` divider and an all-sides `border` are fine. */
const LEFT_EDGE_RE = /(?:border-left|border-inline-start)(?:-width)?\s*:\s*([^;}]+)/g;
const INSET_LEFT_RE = /inset\s+(-?[\d.]+)px\s+0(?:px)?(?=\s|;|,|$)/g;
/** The trailing-`inset` spelling: `3px 0 0 <color> inset`. */
const TRAILING_INSET_LEFT_RE = /(?<![\w.-])(-?[\d.]+)px\s+0(?:px)?\s+0(?:px)?\s+[^;,}]*\binset\b/g;
const leftStripesIn = (css: string): string[] => {
    const found: string[] = [];
    for (const [prelude, body] of rules(stripComments(css))) {
        for (const match of body.matchAll(LEFT_EDGE_RE)) {
            const widths = [...match[1]!.matchAll(/(-?[\d.]+)px/g)].map((m) => Number(m[1]));
            if (widths.some((w) => w > 1)) found.push(`${prelude} { ${match[0].trim()} }`);
        }
        for (const match of body.matchAll(INSET_LEFT_RE)) {
            if (Number(match[1]) !== 0) found.push(`${prelude} { ${match[0].trim()} }`);
        }
        for (const match of body.matchAll(TRAILING_INSET_LEFT_RE)) {
            if (Number(match[1]) !== 0) found.push(`${prelude} { ${match[0].trim()} }`);
        }
    }
    return found;
};

/** One file's color-literal violations: every match of either color syntax that falls outside
 * the token spans (`styles/tokens.css` only has any; every other file has none, so its spans are
 * empty and every match is a violation). Split out of the `it` below so its own nested loops do
 * not add to that callback's cognitive complexity. */
const colorViolationsIn = (rel: string, text: string, spans: Array<[number, number]>): string[] => {
    const violations: string[] = [];
    for (const colorRe of [COLOR_RE, NAMED_COLOR_RE]) {
        for (const match of text.matchAll(colorRe)) {
            const at = match.index ?? 0;
            if (!spans.some(([start, end]) => at >= start && at < end)) violations.push(`${rel}:${lineAt(text, at)}`);
        }
    }
    return violations;
};

/** Every class the stylesheet defines. The text before every opening brace is a selector
 * prelude — collected at any depth, so a class defined only inside @media lands on the books
 * like the rest. Custom utilities carry no leading dot in their prelude, so they are collected
 * from their `@utility` line. */
const definedClasses = (css: string): Set<string> => {
    const defined = new Set<string>();
    for (const prelude of css.matchAll(/([^{}]*)\{/g)) {
        for (const match of prelude[1]!.matchAll(/\.([a-zA-Z][\w-]*)/g)) defined.add(match[1]!);
    }
    for (const match of css.matchAll(/@utility\s+([a-zA-Z][\w-]*)/g)) defined.add(match[1]!);
    return defined;
};

/** Classes a library adds at runtime: React Router's NavLink appends `active` to a string
 * className (`UserMenu.tsx`), so no literal in the tree spells it. */
const LIBRARY_CLASSES = ['active'];
/** The synthetic-data marker, reserved by the redesign ground rules whether or not a page
 * currently renders it. */
const RESERVED_CLASSES = ['badge-warn'];

/** The class-shaped words a TS/TSX file spells in literals: every whitespace-separated token of
 * each string and template fragment, read from the AST so comments and JSX text (prose) never
 * count. A template fragment whose last token runs straight into `${` is also a prefix —
 * `repo-card-disc-${tone}` is called when some literal spells the tone. */
const literalClassTokens = (path: string, text: string): { tokens: Set<string>; prefixes: Set<string> } => {
    const tokens = new Set<string>();
    const prefixes = new Set<string>();
    const kind = path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const visit = (node: ts.Node) => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateTail(node)) {
            for (const token of node.text.split(/\s+/)) if (token) tokens.add(token);
        } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node)) {
            const words = node.text.split(/\s+/);
            for (const token of words) if (token) tokens.add(token);
            if (words.at(-1)) prefixes.add(words.at(-1)!);
        }
        ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, kind));
    return { tokens, prefixes };
};

/** The compact-shell 44px floor is owned where the control is owned: shared controls in
 * `styles/touch-targets.css` — the components layer's last file, so the floor still outranks
 * every equal-specificity rule — and each lane's controls in that lane's own trailing segment,
 * so a lane adds a target by editing only its own file. The lists are disjoint; the ownership
 * suite holds them that way. */
const SHARED_TOUCH_TARGETS = [
    '.appbar-trigger',
    '.mobile-nav-close',
    '.mobile-nav .sidenav-link',
    '.mobile-nav .sidenav-sublink',
    '.mobile-nav .sidenav-newtask',
    '.select-trigger',
    ".tabs [role='tab']",
    '.tabs a',
    '.page-header-actions button',
    'table.data button',
];
const LANE_TOUCH_TARGETS: Record<string, string[]> = {
    'styles/regions/inbox.css': [
        '.inbox-tab',
        '.inbox-search input',
        '.inbox-new',
        '.inbox-chip-remove',
        '.inbox-clear',
        '.inbox-footer button',
        '.inbox-error button',
    ],
    'styles/regions/composer.css': [
        '.chat-input-bar button',
        '.chat-input-box > button',
        '.chat-input-send',
        '.composer-notices-dismiss',
    ],
    'styles/regions/task-detail.css': [
        '.chat-resume',
        '.task-actions button',
        '.task-remove-actions button',
        '.task-section-head',
        '.run-more',
        '.chat-gate-list summary',
        '.question-option',
        '.question button',
    ],
    'styles/regions/settings.css': [
        '.settings-toggle',
        '.repo-search input',
        '.repo-search button',
        '.repo-table button',
        '.settings-actions button',
        '.unsaved-actions button',
        '.env-quiet',
        '.env-box-head .env-new',
        '.env-search input',
        '.env-icon-button',
        '.env-row-actions button',
        '.env-savebar-actions button',
        '.env-raw input',
        '.env-raw select',
        '.env-raw button',
        '.picker-advanced > summary',
        '.picker-field-actions button',
        '.picker-actions button',
    ],
    'styles/regions/dashboard.css': [
        '.range-draft input',
        '.range-draft-actions button',
        '.legend-button',
        '.chart-disclosure summary',
    ],
    'styles/regions/entry.css': ['.login-button', '.onboarding-actions button', '.onboarding-org-summary'],
};

describe('the stylesheet', () => {
    it('no rule draws a left stripe', () => {
        expect(leftStripesIn(shippedCss())).toEqual([]);
    });

    it('recognizes a left stripe and only a left stripe', () => {
        expect(leftStripesIn('.a { border-left: 3px solid red; }')).toHaveLength(1);
        expect(leftStripesIn('.a { border-inline-start-width: 2px; }')).toHaveLength(1);
        expect(leftStripesIn('.a { box-shadow: inset 3px 0 0 red; }')).toHaveLength(1);
        expect(leftStripesIn('.a { box-shadow: 3px 0 0 red inset; }')).toHaveLength(1);
        expect(leftStripesIn('.a { box-shadow: 0 1px 0 red inset; }')).toEqual([]);
        expect(leftStripesIn('.a { border-left: 1px solid var(--line); }')).toEqual([]);
        expect(leftStripesIn('.a { border-inline-start: 0; }')).toEqual([]);
        expect(leftStripesIn('.a { border: 2px solid red; }')).toEqual([]);
    });

    it('keeps every color literal inside the token blocks', () => {
        // Comments are scanned too: prose in the stylesheets never quotes a raw color value —
        // a value a comment needs belongs in docs/design-system.md, which is not scanned.
        const violations: string[] = [];
        for (const path of walkFiles(webSrc)) {
            if (!/\.(css|ts|tsx)$/.test(path)) continue;
            const text = readFileSync(path, 'utf8');
            const rel = path.slice(webSrc.length + 1);
            const spans = rel === 'styles/tokens.css' ? tokenSpans(text) : [];
            violations.push(...colorViolationsIn(rel, text, spans));
        }
        expect(violations).toEqual([]);
    });

    it('holds the specimen to the same rules: no color literal, no transition (#275)', () => {
        // The specimen lives under e2e/ so it never ships, which also puts it outside every scan
        // above — and it is the reference the redesign lanes match, so a literal there would be
        // copied into web/src.
        const violations: string[] = [];
        for (const path of walkFiles(specimenDir)) {
            if (!/\.(css|ts|tsx|html)$/.test(path)) continue;
            const text = readFileSync(path, 'utf8');
            const rel = path.slice(specimenDir.length + 1);
            violations.push(...colorViolationsIn(rel, text, []));
            if (/transition\s*:/.test(stripComments(text))) violations.push(`${rel}: transition`);
        }
        expect(violations).toEqual([]);
    });

    it('defines every var() the stylesheet references', () => {
        const css = stripComments(shippedCss());
        // The token blocks and the @theme blocks together are what may be referenced: a
        // var(--font-mono) call site resolves against the static @theme block.
        const defined = new Set(
            [...tokenSpans(css), ...themeSpans(css)].flatMap(([start, end]) =>
                [...css.slice(start, end).matchAll(/--([a-zA-Z][\w-]*)\s*:/g)].map((m) => m[1])
            )
        );
        const used = new Set([...css.matchAll(/var\(--([a-zA-Z][\w-]*)/g)].map((m) => m[1]));
        // A typo'd token name silently no-ops in CSS, so an undefined reference must fail here.
        expect([...used].filter((token) => !defined.has(token))).toEqual([]);
    });

    it('uses every token it defines', () => {
        const css = stripComments(shippedCss());
        // Scanned with the @theme blocks cut out: their `--color-*: var(--token)` rows are
        // plumbing, not call sites, and would let an unused token hide behind its own exposure.
        let scanned = css;
        for (const [start, end] of themeSpans(css).reverse()) scanned = scanned.slice(0, start) + scanned.slice(end);
        const defined = tokenSpans(css).flatMap(([start, end]) =>
            [...css.slice(start, end).matchAll(/--([a-zA-Z][\w-]*)\s*:/g)].map((m) => m[1])
        );
        const used = new Set([...scanned.matchAll(/var\(--([a-zA-Z][\w-]*)/g)].map((m) => m[1]));
        // A token with no call site is speculation: the set stays exactly as big as the UI needs.
        expect(defined.filter((token) => !used.has(token))).toEqual([]);
    });

    it('matches colors in every shape the UI writes them', () => {
        // Negative controls: the modern space-syntax rgb() is the easiest form to miss, CSS
        // function names are case-insensitive, and the named-color scan must collide with
        // neither property names nor the theme keywords.
        expect('background: #fff'.match(COLOR_RE)).toEqual(['#fff']);
        expect('background: rgb(0 0 0 / 60%)'.match(COLOR_RE)).toEqual(['rgb(0 0 0 / 60%)']);
        expect('color: oklch(70% 0.1 200)'.match(COLOR_RE)).toEqual(['oklch(70% 0.1 200)']);
        expect('color: COLOR-MIX(in srgb, red, blue)'.match(COLOR_RE)).toEqual(['COLOR-MIX(in srgb, red, blue)']);
        expect('color: red'.match(NAMED_COLOR_RE)).toEqual(['red']);
        expect('white-space: nowrap'.match(NAMED_COLOR_RE)).toBeNull();
        expect('background: currentColor'.match(NAMED_COLOR_RE)).toBeNull();
        expect('background: transparent'.match(NAMED_COLOR_RE)).toBeNull();
    });

    it('finds both token spans without swallowing a later block', () => {
        const css =
            ':root { --a: #111; }\n.panel { background: var(--a); }\n:root[data-theme="light"] { --a: #eee; }\n@media (min-width: 1px) { .b { color: #222; } }';
        const spans = tokenSpans(css);
        expect(spans.map(([start, end]) => css.slice(start, end))).toEqual([
            ':root { --a: #111; }',
            ':root[data-theme="light"] { --a: #eee; }',
        ]);
    });

    it('defines the same tokens in both theme blocks', () => {
        // Both blocks style the same <html>, so a token present in one but not the other does not
        // error — the light theme would silently render the dark value. Parity is the guard.
        const css = stripComments(shippedCss());
        const names = tokenSpans(css).map(
            ([start, end]) => new Set([...css.slice(start, end).matchAll(/--([a-zA-Z][\w-]*)\s*:/g)].map((m) => m[1]!))
        );
        expect(names.length, 'expected exactly two theme blocks').toBe(2);
        const dark = names[0]!;
        const light = names[1]!;
        expect([...light].filter((token) => !dark.has(token))).toEqual([]);
        expect([...dark].filter((token) => !light.has(token))).toEqual([]);
    });

    it('defines a --brand-<provider> color for every integration provider, in both theme blocks', () => {
        // A provider mark is filled with this token (ProviderMark), so a provider without one would draw
        // transparent; the lightened dark values keep the mark above 3:1 on the tile surface in both themes.
        const css = stripComments(shippedCss());
        const blocks = tokenSpans(css).map(([start, end]) => css.slice(start, end));
        expect(blocks.length, 'expected exactly two theme blocks').toBe(2);
        for (const provider of INTEGRATION_CATALOG) {
            for (const block of blocks) expect(block, provider.id).toMatch(new RegExp(`--brand-${provider.id}\\s*:`));
        }
    });

    it('is the Tailwind v4 entry with the andon theme adopted (#148)', () => {
        const entry = readFileSync(join(webSrc, 'styles.css'), 'utf8');
        expect(entry).toMatch(/^@import "tailwindcss";/m);
        const css = shippedCss();
        expect(css).toMatch(/^:root\[data-theme="light"]\s*\{/m);
        // The theme's one ambient motion is a breathing lamp; the old blink is gone.
        expect(css).not.toMatch(/@keyframes blink\b/);
        expect(css).toMatch(/--animate-lamp:\s*lamp 2\.4s ease-in-out infinite/);
    });

    it('keeps fonts self-hosted (CSP: font-src self)', () => {
        const text = shippedCss() + readFileSync(join(webSrc, '..', 'index.html'), 'utf8');
        expect(text).not.toMatch(/fonts\.googleapis\.com|gstatic\.com/);
    });

    it('lays the metrics out as one open strip', () => {
        const css = stripComments(shippedCss());
        const body = (selector: string) => rules(css).find(([prelude]) => prelude.trim() === selector)?.[1] ?? '';
        // No per-group box: the figures sit open on the page, set apart by hairlines alone.
        expect(body('.usage-group')).not.toMatch(/background|border-radius|border:|box-shadow/);
        expect(body('.usage-groups')).toMatch(/border-(top|bottom):\s*1px solid var\(--line\)/);
        // The 40px icon disc is gone with its rules.
        expect(rules(css).some(([prelude]) => /\.usage-disc/.test(prelude))).toBe(false);
        expect(body('.usage-caption')).toMatch(/font-size:\s*var\(--text-sm\)/);
        // The six-measure grid is gone with its rules.
        expect(rules(css).some(([prelude]) => /\.usage-(measure|tokens)\b/.test(prelude))).toBe(false);
    });
});

describe('the stylesheet — sizing and motion (#189)', () => {
    it('takes page widths from width tokens', () => {
        const css = stripComments(shippedCss());
        const body = (selector: string) => rules(css).find(([prelude]) => prelude === selector)?.[1] ?? '';
        expect(body('.page')).toMatch(/max-width:\s*var\(--page-dense\)/);
        expect(body('.settings-content')).toMatch(/max-width:\s*var\(--page-standard\)/);
        expect(body('.chat-input')).toMatch(/max-width:\s*var\(--page-form\)/);
        const literal = [...stripComments(shippedCss()).matchAll(/^\s*max-width:\s*(\d+)px/gm)].filter(
            (m) => Number(m[1]) >= 600
        );
        expect(literal.map((m) => m[0])).toEqual([]);
    });

    // The same ratchet as colour: type, space and the touch floor are tokens, and the
    // literals outside `tokens.css` may only drop. Lower a ceiling when a change removes a hit.
    describe('type, space and touch tokens', () => {
        const SPACE_SCALE = [4, 8, 12, 16, 24, 32, 48];
        /** The off-scale px values a spacing declaration (padding, margin, gap) still spells. */
        const OFF_SCALE_CEILING = 103;
        const outsideTokens = () => stripComments(shippedCss());
        const spacingValues = (css: string) =>
            [...css.matchAll(/(?:^|[\s;{])(?:padding|margin|gap|row-gap|column-gap)(?:-[a-z]+)*:([^;}]+)/gm)].map(
                (m) => m[1]!
            );

        it('defines the type, space and touch tokens', () => {
            const tokens = readFileSync(join(webSrc, 'styles/tokens.css'), 'utf8');
            for (const name of ['--text-xs', '--text-sm', '--text-base', '--space-1', '--space-4', '--touch']) {
                expect(tokens, name).toMatch(new RegExp(`${name}:\\s*\\d+px`));
            }
        });

        it('spells no font-size in px: every size is a --text token or inherits', () => {
            const literal = [...outsideTokens().matchAll(/font-size:\s*\d+px/g)];
            expect(literal.map((m) => m[0])).toEqual([]);
        });

        it('spells no 4/8-scale spacing in px: the scale is --space tokens', () => {
            const onScale = spacingValues(outsideTokens()).flatMap((value) =>
                [...value.matchAll(/(?<![\w.-])(\d+)px/g)]
                    .map((m) => Number(m[1]))
                    .filter((px) => SPACE_SCALE.includes(px))
            );
            expect(onScale).toEqual([]);
        });

        it('only ever lowers the off-scale spacing literals', () => {
            const offScale = spacingValues(outsideTokens()).flatMap((value) =>
                [...value.matchAll(/(?<![\w.-])(\d+)px/g)]
                    .map((m) => Number(m[1]))
                    .filter((px) => !SPACE_SCALE.includes(px))
            );
            expect(offScale.length).toBeLessThanOrEqual(OFF_SCALE_CEILING);
        });

        it('sets every 44px target from --touch', () => {
            const literal = [...outsideTokens().matchAll(/(?:min-height|min-width|height|width):\s*44px/g)];
            expect(literal.map((m) => m[0])).toEqual([]);
        });

        it('repeats only the known breakpoints in a media query (CSS cannot read a token there)', () => {
            const BREAKPOINTS = [640, 900, 901, 1024];
            const queried = [...outsideTokens().matchAll(/@media[^{]*\((?:min|max)-width:\s*(\d+)px\)/g)].map((m) =>
                Number(m[1])
            );
            expect(queried.filter((px) => !BREAKPOINTS.includes(px))).toEqual([]);
        });
    });

    it('gives the settings column room for a table row and lays an icon button on one line', () => {
        const css = stripComments(shippedCss());
        const body = (selector: string) => rules(css).find(([prelude]) => prelude === selector)?.[1] ?? '';
        const token = body('.settings-content').match(/max-width:\s*var\((--page-[a-z]+)\)/)?.[1] ?? '';
        expect(Number(css.match(new RegExp(`${token}:\\s*(\\d+)px`))?.[1])).toBeGreaterThanOrEqual(1040);
        expect(body('.settings-content button:has(> .icon)')).toMatch(/display:\s*inline-flex/);
    });

    it('keeps every font size at or above the 12px floor (#189)', () => {
        // Decision-bearing text never renders under 12px; buttons, inputs and tabs carry 14px
        // through `font: inherit`. The chart tick is the one documented exception: the
        // narrowest plot's mono ticks sit at 11px, with collision checked by the overflow
        // matrix — it must stay exercised, not silently grow or shrink.
        const css = stripComments(shippedCss());
        // A size is a `--text-*` token, read back as the px its token defines.
        const textPx = new Map([...css.matchAll(/--text-([\w-]+):\s*(\d+)px/g)].map((m) => [m[1]!, m[2]!] as const));
        const sizes = rules(css)
            .map(([prelude, body]) => {
                const token = body.match(/font-size:\s*var\(--text-([\w-]+)\)/)?.[1];
                return [prelude, token === undefined ? undefined : textPx.get(token)] as const;
            })
            .filter(([, size]) => size !== undefined)
            .map(([prelude, size]) => [prelude, Number(size)] as const);
        const MIN_TICK_FONT_PX = 11;
        const MIN_FONT_PX = 12;
        const under = sizes.filter(([prelude, size]) =>
            prelude === '.tick' ? size < MIN_TICK_FONT_PX : size < MIN_FONT_PX
        );
        expect(under.map(([prelude, size]) => `${prelude}: ${size}px`)).toEqual([]);
        expect(sizes.find(([prelude]) => prelude === '.tick')?.[1], 'the chart tick exception').toBe(MIN_TICK_FONT_PX);
    });

    it('holds the lamp still under prefers-reduced-motion (#189)', () => {
        // The one ambient animation goes static when the platform asks for reduced motion;
        // running/stopping stay live through their text, dot shape and static halo.
        const css = stripComments(shippedCss());
        const blocks = blockSpans(
            css,
            /@media \(prefers-reduced-motion: reduce\)\s*\{/g,
            'reduced-motion block never closes'
        );
        expect(blocks.length, 'one reduced-motion block').toBe(1);
        const block = css.slice(...blocks[0]!);
        expect(block).toMatch(/\.sidenav-dot-running[\s\S]*\.sidenav-dot-stopping[\s\S]*animation:\s*none/);
    });

    it('holds the live dots still under prefers-reduced-motion', () => {
        const css = stripComments(shippedCss());
        const blocks = blockSpans(
            css,
            /@media \(prefers-reduced-motion: reduce\)\s*\{/g,
            'reduced-motion block never closes'
        );
        expect(blocks.length, 'one reduced-motion block').toBe(1);
        expect(css.slice(...blocks[0]!)).toMatch(/\.run-dots > i[\s\S]*animation:\s*none/);
    });

    it('stills the refresh glyph and the focus transitions under prefers-reduced-motion', () => {
        const platform = stripComments(readFileSync(join(webSrc, 'styles/platform.css'), 'utf8'));
        const reduced = platform.slice(0, platform.indexOf('@media (forced-colors: active)'));
        expect(reduced).toMatch(/\.updated-at\[data-busy\] > \.icon\s*\{\s*animation:\s*none/);
        expect(reduced).toMatch(/\.chat-input-box\s*\{\s*transition:\s*none/);
    });

    it('survives forced-colors: active (#189)', () => {
        // The system repaint recolors every token surface; what would silently vanish is the
        // accent focus ring, so it is pinned to the system highlight color.
        const css = stripComments(shippedCss());
        const blocks = blockSpans(css, /@media \(forced-colors: active\)\s*\{/g, 'forced-colors block never closes');
        expect(blocks.length, 'one forced-colors block').toBe(1);
        const block = css.slice(...blocks[0]!);
        expect(block).toMatch(/:focus-visible[\s\S]*outline-color:\s*Highlight/);
    });

    it('gives interactive controls a 36px desktop floor (#189)', () => {
        // Padding alone lands the default button at 35px; the floor makes every button, tab,
        // input and select clear 36. The compact shell restates 44 for touch in its media query.
        const css = stripComments(shippedCss());
        const flat = (prelude: string) => prelude.replace(/\s+/g, ' ');
        for (const selector of ['button', "input:not([type='checkbox']):not([type='radio']), select", '.inbox-tab']) {
            const bodies = rules(css)
                .filter(([prelude]) => flat(prelude) === selector)
                .map(([, body]) => body);
            expect(
                bodies.some((body) => /min-height:\s*36px/.test(body)),
                `${selector} carries a 36px min-height`
            ).toBe(true);
        }
    });

    it('keeps each listed disclosure summary its native marker and each gate row a flex row (#287)', () => {
        // A lane's 44px rule sets inline-flex, which drops a summary's disclosure marker and
        // shrinks a gate row to its content; the same segment restores both, after the list.
        const cssByRel = new Map(readShipped().map((f) => [f.rel, stripComments(f.text)] as const));
        const restored = (rel: string, selectors: string[], declaration: RegExp) => {
            const css = cssByRel.get(rel)!;
            return blockSpans(css, /@media \(max-width: 900px\)\s*\{/g, 'compact-shell media block never closes').some(
                ([start, end]) => {
                    const block = css.slice(start, end);
                    const floor = block.search(/min-height:\s*var\(--touch\)/);
                    return [...block.matchAll(/([^{}]+)\{([^{}]*)\}/g)].some(
                        (match) =>
                            floor >= 0 &&
                            match.index! > floor &&
                            declaration.test(match[2]!) &&
                            selectors.every((selector) => match[1]!.includes(selector))
                    );
                }
            );
        };
        for (const [rel, selectors] of [
            ['styles/regions/dashboard.css', ['.chart-disclosure summary']],
            ['styles/regions/entry.css', ['.onboarding-org-summary']],
            ['styles/regions/settings.css', ['.picker-advanced > summary']],
        ] as const) {
            expect(restored(rel, [...selectors], /display:\s*list-item/), `${selectors} keep list-item`).toBe(true);
        }
        expect(
            restored('styles/regions/task-detail.css', ['.chat-gate-list summary'], /display:\s*flex/),
            'the gate row stays flex'
        ).toBe(true);
    });

    it('clears 44px touch targets across the compact shell (#189)', () => {
        // Each control clears the floor through its OWN owner's compact-shell segment — the
        // shared list for shared controls, the lane's trailing segment for lane controls.
        // A new mobile-visible control joins its owner's list, never a one-off rule.
        const cssByRel = new Map(readShipped().map((f) => [f.rel, stripComments(f.text)] as const));
        const assignments: Array<[string, string]> = [
            ...SHARED_TOUCH_TARGETS.map((selector) => ['styles/touch-targets.css', selector] as [string, string]),
            ...Object.entries(LANE_TOUCH_TARGETS).flatMap(([rel, selectors]) =>
                selectors.map((selector) => [rel, selector] as [string, string])
            ),
        ];
        // Every 44px rule inside the compact-shell media blocks, as [prelude, matched text] —
        // matchAll, so a second 44px rule hiding later in a block is still seen.
        const rulesWith44 = (css: string) =>
            blockSpans(css, /@media \(max-width: 900px\)\s*\{/g, 'compact-shell media block never closes').flatMap(
                ([start, end]) =>
                    [...css.slice(start, end).matchAll(/([^{}]+)\{[^{}]*min-height:\s*var\(--touch\)[^{}]*\}/g)].map(
                        (match) => [match[1]!, match[0]] as [string, string]
                    )
            );
        for (const [rel] of assignments) expect(cssByRel.has(rel), `${rel} ships`).toBe(true);
        for (const [rel, selector] of assignments) {
            const owned = rulesWith44(cssByRel.get(rel)!).filter(([, text]) => text.includes(selector));
            expect(owned.length, `${selector} clears 44px in its owner ${rel}`).toBeGreaterThan(0);
        }
        // And no other file claims one — the segments stay disjoint, so the owner map above is
        // the whole truth about where a control's floor is set.
        for (const [rel, selector] of assignments) {
            for (const [otherRel, otherCss] of cssByRel) {
                if (otherRel === rel) continue;
                const claims = rulesWith44(otherCss).filter((match) => match[1]!.includes(selector));
                expect(
                    claims.map(([, text]) => text),
                    `${selector} owned by ${rel}, also in ${otherRel}`
                ).toEqual([]);
            }
        }
    });

    it('keeps the narrow-width card reflow on the spacing scale (#411)', () => {
        // The card is new, so every space it sets comes from the one scale — 4, 8, 12, 16, 24,
        // 32, 48px — rather than a value picked to look right at one width.
        const SCALE = [0, 4, 8, 12, 16, 24, 32, 48];
        const css = stripComments(readFileSync(join(webSrc, 'styles/primitives.css'), 'utf8'));
        const offScale = rules(css)
            .filter(([prelude]) => prelude.includes('table-cards'))
            .flatMap(([prelude, body]) =>
                [...body.matchAll(/(?:padding|margin)[a-z-]*:([^;]+);/g)].flatMap((decl) =>
                    [...decl[1]!.matchAll(/(\d+(?:\.\d+)?)px/g)]
                        .map((pixels) => Number(pixels[1]))
                        .filter((pixels) => !SCALE.includes(pixels))
                        .map((pixels) => `${prelude} { ${decl[0]!.trim()} } is ${pixels}px`)
                )
            );
        expect(offScale).toEqual([]);
    });

    it('lights every current navigation row with the one soft fill: no border, no accent text', () => {
        const css = stripComments(readFileSync(join(webSrc, 'styles/primitives.css'), 'utf8'));
        const body = (selector: string) =>
            rules(css)
                .filter(([prelude]) => prelude.split(',').some((part) => part.trim() === selector))
                .map(([, decls]) => decls)
                .join('\n');
        // The primary item takes the theme's nav tokens: grey in dark, an accent wash in light.
        const primary = body('.sidenav-link.is-active');
        expect(primary).toMatch(/background:\s*var\(--nav-active-bg\)/);
        expect(primary).toMatch(/color:\s*var\(--nav-active-ink\)/);
        expect(primary).not.toMatch(/border|outline|box-shadow/);
        for (const selector of [
            '.sidenav-sublink.is-active',
            '.sidenav-task.is-active',
            '.sidenav-newtask.is-active',
        ]) {
            const decls = body(selector);
            expect(decls, selector).toMatch(/background:\s*var\(--surface-strong\)/);
            expect(decls, selector).toMatch(/color:\s*var\(--ink\)/);
            expect(decls, selector).not.toMatch(/border|outline|box-shadow/);
        }
    });

    it('defines the soft surface tier in both theme blocks and .panel rests on it without a frame', () => {
        const css = stripComments(shippedCss());
        const blocks = tokenSpans(css).map(([start, end]) => css.slice(start, end));
        expect(blocks.filter((block) => /--surface-soft\s*:/.test(block))).toHaveLength(2);
        const body = rules(css).find(([prelude]) => prelude.trim() === '.panel')?.[1] ?? '';
        expect(body).toContain('var(--surface-soft)');
        expect(body).not.toMatch(/border\s*:[^;]*--line/);
        const flat = rules(css).find(([prelude]) => prelude.trim() === '.panel.panel-flat')?.[1] ?? '';
        expect(flat).toContain('var(--surface)');
        expect(flat).toMatch(/border[a-z-]*\s*:[^;]*var\(--line\)/);
    });

    it('rests the sign-in card on the soft tier without a frame', () => {
        const css = stripComments(shippedCss());
        const body = rules(css).find(([prelude]) => prelude.trim() === '.login-card')?.[1] ?? '';
        expect(body).toContain('var(--surface-soft)');
        expect(body).not.toMatch(/border\s*:/);
    });

    it('rests secondary buttons on the theme button tokens: soft fill in dark, a white framed hairline in light', () => {
        const css = stripComments(shippedCss());
        const body = (selector: string) => rules(css).find(([prelude]) => prelude.trim() === selector)?.[1] ?? '';
        const bare = body('button');
        expect(bare).toMatch(/border\s*:\s*1px solid var\(--button-line\)/);
        expect(bare).toContain('background: var(--button-fill)');
        expect(bare).toContain('box-shadow: var(--shadow-hairline)');
        expect(body('button:disabled')).toMatch(/cursor\s*:\s*not-allowed/);
        expect(body('button.danger')).not.toMatch(/border[a-z-]*:\s+(?!transparent)\S/);
        expect(body('button.danger')).toMatch(/background\s*:\s*transparent/);
    });

    it('ships tertiary, icon-button and tabs variants whose focus falls to the global ring', () => {
        const css = stripComments(shippedCss());
        const all = rules(css);
        // A rule may carry a selector list (`.chat-stop, .chat-remove`): each of its selectors owns the body.
        const body = (selector: string) =>
            all.find(([prelude]) =>
                prelude
                    .split(',')
                    .map((part) => part.trim())
                    .includes(selector)
            )?.[1] ?? '';
        expect(body('button.tertiary')).toMatch(/background\s*:\s*transparent/);
        expect(body('button.icon-button')).toMatch(/min-width\s*:\s*36px/);
        const selected = all.find(([prelude]) => prelude.includes(".tabs [role='tab'][aria-selected='true']"));
        expect(selected?.[1]).toContain('var(--accent)');
        expect(selected?.[0]).toContain(".tabs [role='radio'][aria-checked='true']");
        for (const variant of ['button.tertiary', 'button.icon-button']) {
            const hover = all.find(([prelude]) => prelude.includes(`${variant}:hover:not(:disabled)`));
            expect(hover?.[1], `${variant} hover fill`).toContain('var(--surface-hover)');
        }
        for (const verdict of ['.chat-stop', '.chat-remove']) {
            expect(body(verdict), `${verdict} rests transparent`).toMatch(/background\s*:\s*transparent/);
        }
        const ring = all.find(([prelude]) => /:where\([^)]*\bbutton\b[^)]*\):focus-visible/.test(prelude));
        expect(ring?.[1]).toMatch(/outline\s*:\s*2px solid var\(--accent\)/);
        for (const [prelude, text] of all) {
            if (/tertiary|icon-button|\.tabs/.test(prelude))
                expect(text, prelude).not.toMatch(/outline\s*:\s*(none|0)/);
        }
    });

    it('the member bubble is a fill with no border', () => {
        const css = stripComments(shippedCss());
        const bubble = rules(css).find(([prelude]) => prelude.trim() === '.msg-user');
        expect(bubble?.[1]).toMatch(/border:\s*0\b/);
        expect(css).not.toContain('--user-bubble-border');
        expect(css).toMatch(/--user-bubble:\s*oklch\(0\.925 0\.040 262\)/);
    });

    it('a borderless button variant draws no hairline shadow', () => {
        // The base button's light-theme `--shadow-hairline` paints a faint box around any variant that drops its
        // frame; a bare class skin on a button that sets border 0/none/transparent restates `box-shadow: none`.
        const BUTTON_SKIN = /button|trigger|picker|toggle|step|option|chip|add|close|dismiss|action|retry/;
        const FRAME_OFF = /border(?:-color)?:\s*[^;]*transparent|background:\s*transparent|border:\s*(?:0|none)\b/;
        const missing = rules(stripComments(shippedCss()))
            .filter(([prelude, body]) => BUTTON_SKIN.test(prelude) && !prelude.includes(':') && FRAME_OFF.test(body))
            .filter(([, body]) => !/box-shadow/.test(body))
            .map(([prelude]) => prelude.trim().replace(/\s+/g, ' '));
        expect(missing).toEqual([]);
    });

    it('no borderless button keeps a hairline shadow, whatever its class is called', () => {
        // The name list above misses a skin called `env-quiet`: take the classes from the `<button>` elements
        // themselves and hold every rule that drops their frame to the same `box-shadow` restatement.
        const classes = new Set<string>();
        for (const path of walkFiles(webSrc).filter((p) => p.endsWith('.tsx'))) {
            for (const m of readFileSync(path, 'utf8').matchAll(/<button\b[^>]*?className="([^"]+)"/g)) {
                for (const name of m[1]!.split(/\s+/)) classes.add(name);
            }
        }
        const FRAME_OFF = /border(?:-color)?:\s*[^;]*transparent|border:\s*(?:0|none)\b/;
        const skinsAButton = (prelude: string) =>
            prelude.split(',').some((part) => {
                const last = [...part.matchAll(/\.([\w-]+)/g)].pop()?.[1];
                return last !== undefined && classes.has(last) && !part.includes(':');
            });
        const missing = rules(stripComments(shippedCss()))
            .filter(([prelude, body]) => skinsAButton(prelude) && FRAME_OFF.test(body) && !/box-shadow/.test(body))
            .map(([prelude]) => prelude.trim().replace(/\s+/g, ' '));
        expect(missing).toEqual([]);
    });

    it('a tab draws no box', () => {
        const all = rules(stripComments(shippedCss()));
        const rule = all.find(([prelude]) => prelude.includes(".tabs [role='tab']") && !prelude.includes(':'));
        const text = rule?.[1] ?? '';
        expect(rule?.[0]).toContain(".tabs [role='radio']");
        expect(text).toMatch(/border\s*:\s*0\s*;/);
        expect(text.indexOf('border: 0')).toBeLessThan(text.indexOf('border-bottom: 2px solid transparent'));
        expect(text).toMatch(/box-shadow\s*:\s*none/);
    });

    it('sets the integration rows on dividers inside one panel, with a quiet 32px provider mark', () => {
        const css = stripComments(readFileSync(join(webSrc, 'styles/regions/settings.css'), 'utf8'));
        const all = rules(css);
        const body = (selector: string) => all.find(([prelude]) => prelude.trim() === selector)?.[1] ?? '';
        expect(body('.integration-card')).toMatch(/border-top\s*:\s*1px solid var\(--line\)/);
        expect(body('.integration-card')).not.toMatch(/background|surface-raised/);
        expect(body('.provider-mark')).toMatch(/height\s*:\s*32px/);
        expect(body('.provider-mark')).toMatch(/width\s*:\s*32px/);
        expect(body('.provider-mark')).not.toMatch(/border\s*:/);
    });

    it('keeps the repos table free of a sticky column: the name is the row’s only control', () => {
        const css = stripComments(readFileSync(join(webSrc, 'styles/regions/settings.css'), 'utf8'));
        // The env editor's save bar floats over the list on purpose: raised, with its shadow.
        const sticky = rules(css).filter(
            ([prelude, text]) => /position\s*:\s*sticky/.test(text) && prelude.trim() !== '.env-savebar'
        );
        expect(sticky.map(([prelude]) => prelude)).toEqual([]);
    });

    it('draws the chat input as one rounded card the field sits bare inside, its chips on the shared quiet trigger', () => {
        const css = stripComments(readFileSync(join(webSrc, 'styles/regions/composer.css'), 'utf8'));
        const all = rules(css);
        const body = (selector: string) => all.find(([prelude]) => prelude.trim() === selector)?.[1] ?? '';
        expect(body('.chat-input')).not.toMatch(/border|background|box-shadow|padding/);
        expect(body('.chat-input-bar')).not.toMatch(/border|background|padding/);
        expect(body('.chat-input-box')).toMatch(/border:\s*1px solid var\(--line-strong\)/);
        expect(body('.chat-input-box')).toMatch(/box-shadow:\s*var\(--shadow-soft\)/);
        expect(body('.chat-input-box')).toMatch(/background:\s*var\(--surface-raised\)/);
        expect(body('.chat-input-field')).toMatch(/border:\s*0/);
        expect(body('.chat-input-field')).toMatch(/field-sizing:\s*content/);
        expect(css).not.toContain('chat-input-hint');
        expect(body('.composer-context .select-trigger')).not.toMatch(/border|background/);
    });

    it('focus on the chat input lifts the card, drops its border and never resizes it', () => {
        const css = stripComments(readFileSync(join(webSrc, 'styles/regions/composer.css'), 'utf8'));
        const focusRules = rules(css).filter(
            ([prelude]) => /:focus(-within|-visible)?\b/.test(prelude) && /chat-input/.test(prelude)
        );
        expect(focusRules.length).toBeGreaterThan(0);
        for (const [, declarations] of focusRules) {
            // Only the colour moves: no width, padding or size change, so the box never jumps.
            expect(declarations).not.toMatch(/border(-width)?:|padding|margin|width|height/);
        }
        expect(focusRules.some(([, d]) => /border-color:\s*transparent/.test(d))).toBe(true);
        expect(focusRules.some(([, d]) => /box-shadow:\s*0 6px 20px var\(--shadow-float\)/.test(d))).toBe(true);
        expect(focusRules.some(([, d]) => /background/.test(d))).toBe(false);
    });

    it('task detail: the conversation is the one scroll region, the composer docks under it', () => {
        const css = stripComments(readFileSync(join(webSrc, 'styles/regions/task-detail.css'), 'utf8'));
        const all = rules(css);
        const body = (selector: string) => all.find(([prelude]) => prelude.trim() === selector)?.[1] ?? '';
        expect(body('.task-conversation')).toMatch(/overflow-y:\s*auto/);
        expect(body('.task-conversation')).toMatch(/min-height:\s*0/);
        expect(body('.task-main')).toMatch(/display:\s*flex/);
        expect(body('.task-main')).toMatch(/flex-direction:\s*column/);
        expect(body('.task-main')).toMatch(/min-height:\s*0/);
        expect(body('.task-main')).toMatch(/height:\s*calc\(100dvh/);
        expect(body('.task-follow-up')).toMatch(/flex:\s*none/);
        expect(body('.task-follow-up')).not.toMatch(/overflow/);
    });

    it('both composers share one chat input recipe, not a copy per composer', () => {
        const css = stripComments(readFileSync(join(webSrc, 'styles/regions/composer.css'), 'utf8'));
        // No composer restyles the shared input: no rule reaches into it from either page.
        const perComposer = rules(css).filter(([p]) => /\.(task-compose|task-follow-up)\b[^,{]*\.chat-input/.test(p));
        expect(perComposer).toEqual([]);
        // The field keeps an outline, transparent until forced colors repaint it, never `outline: none`.
        const focus = rules(css).find(([p]) => /\.chat-input-field:focus-visible/.test(p));
        expect(focus?.[1]).toMatch(/outline:\s*1px solid transparent/);
        expect(focus?.[1]).toMatch(/outline-offset:\s*-1px/);
        expect(focus?.[1]).not.toMatch(/outline:\s*none/);
    });

    it('frames the inbox list once, on the soft tier, with no card per count or per row', () => {
        const css = stripComments(readFileSync(join(webSrc, 'styles/regions/inbox.css'), 'utf8'));
        const all = rules(css);
        const body = (selector: string) => all.find(([prelude]) => prelude.trim() === selector)?.[1] ?? '';
        expect(all.some(([prelude]) => /\.inbox-card|\.inbox-counts/.test(prelude))).toBe(false);
        // One frame around the day groups; the rows themselves sit on dividers, never raised at rest.
        expect(body('.inbox-list')).toMatch(/background:\s*var\(--surface-soft\)/);
        expect(body('.inbox-list')).toMatch(/border:\s*1px solid var\(--line\)/);
        expect(body('.inbox-row')).not.toMatch(/surface-raised|border\s*:/);
        expect(body('.inbox-empty')).not.toMatch(/surface-raised|border\s*:/);
        // The age is a quiet label, never the mono identifier face.
        expect(css).not.toMatch(/\.inbox-when[^{]*\{[^}]*font-family/);
    });

    it('keeps the panel rules on the spacing scale', () => {
        const SCALE = [0, 4, 8, 12, 16, 24, 32, 48];
        const css = stripComments(readFileSync(join(webSrc, 'styles/primitives.css'), 'utf8'));
        const offScale = rules(css)
            .filter(([prelude]) => /^\.panel(?![\w-])/.test(prelude.trim()))
            .flatMap(([prelude, body]) =>
                [...body.matchAll(/(?:padding|margin)[a-z-]*:([^;]+);/g)].flatMap((decl) =>
                    [...decl[1]!.matchAll(/(\d+(?:\.\d+)?)px/g)]
                        .map((pixels) => Number(pixels[1]))
                        .filter((pixels) => !SCALE.includes(pixels))
                        .map((pixels) => `${prelude} { ${decl[0]!.trim()} } is ${pixels}px`)
                )
            );
        expect(offScale).toEqual([]);
    });

    it('bootstraps the theme before paint with no inline or remote script (CSP: script-src self)', () => {
        const html = readFileSync(join(webSrc, '..', 'index.html'), 'utf8');
        // The external same-origin bootstrap must execute before the application entry, so the
        // palette is on <html> before the first paint and React never flips it.
        const bootstrapAt = html.indexOf('<script src="/theme-bootstrap.js">');
        const entryAt = html.indexOf('src="/src/main.tsx"');
        expect(bootstrapAt, 'index.html references the external bootstrap').toBeGreaterThanOrEqual(0);
        expect(entryAt, 'the bootstrap precedes the application entry').toBeGreaterThan(bootstrapAt);
        // Every script tag carries a src: no inline code exists to weaken `script-src 'self'`.
        for (const tag of html.matchAll(/<script\b[^>]*>/g)) expect(tag[0], 'script tag').toContain('src=');
        // And nothing loads from off-origin — the same self-hosting rule the fonts already follow.
        expect(html).not.toMatch(/(src|href)="(https?:)?\/\//);
    });

    it('transitions only the text controls and the chat card, so a theme flip moves nothing else', () => {
        const css = stripComments(shippedCss());
        const moving = rules(css)
            .filter(([, body]) => /transition\s*:/.test(body) && !/transition:\s*none/.test(body))
            .map(([prelude, body]) => [
                prelude.replace(/\s+/g, ' ').trim(),
                body
                    .match(/transition:\s*([^;]*);/)![1]!
                    .replace(/\s+/g, ' ')
                    .trim(),
            ]);
        expect(moving).toEqual([
            ['.search-field > .icon', 'color 200ms ease-out'],
            [
                ":is(input, textarea, select):not( [type='checkbox'], [type='radio'], [type='file'], .json-editor-input, .chat-input-field, .inbox-search input ), .select-trigger.in-form, .json-editor, .inbox-search",
                'border-color 200ms ease-out, background-color 200ms ease-out',
            ],
            ['.chat-input-box', 'border-color 200ms ease-out, box-shadow 260ms ease-out'],
        ]);
    });

    it('a focused text control drops its frame for the focus fill, and hover leaves it alone', () => {
        const all = rules(stripComments(shippedCss()));
        const body = (pattern: RegExp) => all.find(([prelude]) => pattern.test(prelude))?.[1] ?? '';
        for (const focus of [/^:is[\s\S]*\):focus$/, /\.select-trigger\.in-form:focus/]) {
            expect(body(focus)).toMatch(/background:\s*var\(--field-focus\)/);
            expect(body(focus)).toMatch(/border-color:\s*transparent/);
            // Transparent, never `none`: forced colors repaint it as the system highlight.
            expect(body(focus)).toMatch(/outline:\s*2px solid transparent/);
        }
        expect(body(/\[aria-invalid='true'\]:focus$/)).toMatch(/background:\s*var\(--field-focus-bad\)/);
        expect(body(/^\.json-editor:focus-within$/)).toMatch(/background:\s*var\(--field-focus\)/);
        expect(body(/^\.inbox-search:focus-within$/)).toMatch(/background:\s*var\(--field-focus\)/);
        const hovered = all.filter(([prelude]) => /\.(field|in-form|inbox-search):hover/.test(prelude));
        expect(hovered.map(([prelude]) => prelude)).toEqual([]);
    });

    it('a hovered row wears one tint: no pill behind the name, no accent text', () => {
        const all = rules(stripComments(readFileSync(join(webSrc, 'styles/primitives.css'), 'utf8')));
        const body = (selector: string) => all.find(([prelude]) => prelude === selector)?.[1] ?? '';
        expect(body('.row-link:hover')).toMatch(/background:\s*var\(--row-hover\)/);
        expect(all.some(([prelude]) => prelude === '.row-link:hover .row-link-target')).toBe(false);
        const button = all.find(([prelude]) => prelude.startsWith('button.row-link-target'));
        expect(button?.[0]).toContain('button.row-link-target:hover:not(:disabled)');
        expect(button?.[0]).toContain('button.row-link-target:active:not(:disabled)');
        expect(button?.[1]).toMatch(/background:\s*transparent/);
        // The ring frames the row; the element keeps a transparent outline for forced colors.
        expect(body('.row-link-target:focus-visible')).toMatch(/outline:\s*2px solid transparent/);
        expect(body('.row-link-target:focus-visible::after')).toMatch(/outline:\s*2px solid var\(--accent\)/);
    });

    it('sets mono on no generic table cell or status line', () => {
        const css = stripComments(shippedCss());
        const offenders = rules(css)
            .filter(
                ([prelude, body]) =>
                    /table\.data\s+td|\.status(?![\w-])/.test(prelude) &&
                    /font-family\s*:\s*var\(--font-mono\)/.test(body)
            )
            .map(([prelude]) => prelude.trim());
        expect(offenders).toEqual([]);
    });

    it('sets mono only on code, identifier, log and chart-axis surfaces, never on a date or count', () => {
        const css = stripComments(shippedCss());
        const allowed = new Set([
            'code',
            'kbd',
            '.mono',
            '.sidenav-task-summary',
            '.composer-skill-name',
            '.tick',
            '.chart-tooltip',
            '.json-editor',
            '.chat-output.gate-output',
            '.task-branch',
            '.chat-exit',
            '.chat-activity',
            '.run-response .run-tool',
            '.run-pulse-text',
            '.task-summary',
            '.env-raw .env-raw-text',
            '.inbox-repo-name',
            '.skill-view-source',
        ]);
        const offenders = rules(css)
            .filter(([, body]) => /font-family\s*:\s*var\(--font-mono\)/.test(body))
            .map(([prelude]) => prelude.trim())
            .filter((prelude) => !allowed.has(prelude));
        expect(offenders).toEqual([]);
    });

    it('sets mono on no statistics-dialog figure, date or model cell', () => {
        const css = stripComments(shippedCss());
        const offenders = rules(css)
            .filter(
                ([prelude, body]) => /\.task-stats/.test(prelude) && /font-family\s*:\s*var\(--font-mono\)/.test(body)
            )
            .map(([prelude]) => prelude.trim());
        expect(offenders).toEqual([]);
    });

    it('offers one mono identifier primitive and ships Inter as the sans face', () => {
        const css = stripComments(shippedCss());
        const mono = rules(css).find(([prelude]) => prelude.trim() === '.mono');
        expect(mono, 'a .mono rule exists').toBeDefined();
        expect(mono![1]).toMatch(/font-family\s*:\s*var\(--font-mono\)/);
        expect(css).toMatch(/--font-sans:\s*'Inter'/);
        expect(css).not.toMatch(/Barlow/i);
    });
});

describe('the style system file ownership (#321)', () => {
    // The entry's import list, in order — this IS the cascade: the Tailwind engine, the
    // self-hosted faces, the token blocks, the base layer, the shared primitives, the six lane
    // regions in their historical order, the shared touch-target floor, and the unlayered
    // platform conditions that outrank every layer.
    const ENTRY_IMPORTS = [
        'tailwindcss',
        './styles/fonts.css',
        './styles/tokens.css',
        './styles/base.css',
        './styles/primitives.css',
        './styles/regions/inbox.css',
        './styles/regions/composer.css',
        './styles/regions/task-detail.css',
        './styles/regions/settings.css',
        './styles/regions/dashboard.css',
        './styles/regions/entry.css',
        './styles/touch-targets.css',
        './styles/platform.css',
    ];

    it('ships one deliberate import order (#321)', () => {
        const entry = stripComments(readFileSync(join(webSrc, 'styles.css'), 'utf8'));
        // The entry is an import list and nothing else: CSS @import must precede every other
        // statement, so a rule that lives here is an accident of position, not a decision.
        expect(entry, 'the entry holds no rules').not.toContain('{');
        expect([...entry.matchAll(/^@import "([^"]+)";$/gm)].map((m) => m[1])).toEqual(ENTRY_IMPORTS);
        // The graph is flat: only the entry imports, so the list above is the whole cascade.
        for (const { rel, text } of readShipped().slice(1)) {
            expect(stripComments(text).match(/^[ \t]*@import\b/gm) ?? [], `${rel} must not import`).toEqual([]);
        }
        // Each construct keeps its one home — a lane file defines lane rules, and the
        // platform/a11y overrides stay exactly where their precedence is deliberate.
        const expectOnlyIn = (pattern: RegExp, home: string, label: string) => {
            for (const { rel, text } of readShipped()) {
                const hits = [...stripComments(text).matchAll(pattern)];
                if (rel === home) expect(hits.length, `${label} lives in ${home}`).toBeGreaterThan(0);
                else expect(hits, `${label} outside ${home} (found in ${rel})`).toEqual([]);
            }
        };
        expectOnlyIn(/^[ \t]*@font-face\s*\{/gm, 'styles/fonts.css', '@font-face');
        expectOnlyIn(/^[ \t]*:root[^{\n]*\{/gm, 'styles/tokens.css', 'the token blocks');
        expectOnlyIn(/^[ \t]*@theme[^{\n]*\{/gm, 'styles/tokens.css', '@theme');
        expectOnlyIn(/^[ \t]*@utility\s/gm, 'styles/primitives.css', '@utility');
        expectOnlyIn(/^[ \t]*@layer base\s*\{/gm, 'styles/base.css', '@layer base');
        expectOnlyIn(
            /^[ \t]*@media \(prefers-reduced-motion: reduce\)\s*\{/gm,
            'styles/platform.css',
            'the reduced-motion block'
        );
        expectOnlyIn(
            /^[ \t]*@media \(forced-colors: active\)\s*\{/gm,
            'styles/platform.css',
            'the forced-colors block'
        );
        // The platform conditions stay unlayered — being outside every layer is what lets them
        // outrank all of them. Every other shipped file either opens @layer components exactly
        // once (primitives, the lanes, the shared touch targets — a lane that LOST its wrapper
        // would leave its rules unlayered, outranking the whole system) or must not open it at
        // all; the entry cannot hold one anyway (the no-braces assertion above).
        for (const { rel, text } of readShipped()) {
            const opens = stripComments(text).match(/^[ \t]*@layer components\s*\{/gm) ?? [];
            const opensComponents = [
                'styles/primitives.css',
                'styles/touch-targets.css',
                ...ENTRY_IMPORTS.filter((name) => name.startsWith('./styles/regions/')).map((name) =>
                    name.replace('./', '')
                ),
            ];
            if (opensComponents.includes(rel)) {
                expect(opens.length, `${rel} opens @layer components exactly once`).toBe(1);
            } else {
                expect(opens, `${rel} must not open @layer components`).toEqual([]);
            }
        }
    });

    it('keeps each lane touch-target segment final in its file (#321)', () => {
        // Nothing in a lane file may follow its 44px segment — not even a rule in another media
        // query, which at its own width would win over the segment the way the old monolith's
        // end-of-layer block never allowed. With the disjoint owner map and touch-targets.css
        // importing last, this reconstructs the pre-split precedence: the floor outranks every
        // equal-specificity rule in its own lane file.
        for (const { rel, text } of readShipped()) {
            if (!rel.startsWith('styles/regions/')) continue;
            const css = stripComments(text);
            const blocks = blockSpans(css, /@media \(max-width: 900px\)\s*\{/g, `${rel}: media block never closes`);
            if (blocks.length === 0) continue;
            const [, segmentEnd] = blocks[blocks.length - 1]!;
            const after = css.slice(segmentEnd).replace(/\s+/g, '');
            expect(after, `${rel}: nothing may follow the touch-target segment but the layer's closing brace`).toBe(
                '}'
            );
            expect(
                css.slice(...blocks[blocks.length - 1]!),
                `${rel}'s last compact-shell block is its touch-target segment`
            ).toMatch(/min-height:\s*var\(--touch\)/);
        }
    });
});

describe('the design-system inventory', () => {
    // Both assertions read the design-system docs — this document plus every lane doc beside it
    // (docs/design-system/*.md), which is where a lane's rows live — so the inventory is
    // enforced, not aspirational: a new UI unit or a new class fails the suite until one of them
    // names it.
    const regionDocDir = fileURLToPath(new URL('../../docs/design-system', import.meta.url));
    const docs = [
        docPath,
        ...readdirSync(regionDocDir)
            .sort()
            .map((name) => join(regionDocDir, name)),
    ]
        .map((path) => readFileSync(path, 'utf8'))
        .join('\n');

    it('inventories every UI unit under web/src', () => {
        const units = ['components', 'panels', 'pages', 'charts'].flatMap((dir) =>
            walkFiles(join(webSrc, dir)).map((path) => basename(path))
        );
        expect(units.filter((name) => !docs.includes(name))).toEqual([]);
    });

    it('documents every class the stylesheet defines', () => {
        // A presence check, not a parse: docs.includes matches substrings, so the guard catches
        // an undocumented class, not an undocumented rule about it.
        expect([...definedClasses(stripComments(shippedCss()))].filter((name) => !docs.includes(name))).toEqual([]);
    });

    it('gives every class it defines a caller in web/src or the specimen (#288)', () => {
        const css = stripComments(shippedCss());
        const callers = { tokens: new Set<string>(), prefixes: new Set<string>() };
        for (const dir of [webSrc, specimenDir]) {
            for (const path of walkFiles(dir).filter((p) => /\.tsx?$/.test(p))) {
                const found = literalClassTokens(path, readFileSync(path, 'utf8'));
                for (const token of found.tokens) callers.tokens.add(token);
                for (const prefix of found.prefixes) callers.prefixes.add(prefix);
            }
        }
        for (const html of [join(webSrc, '../index.html'), join(specimenDir, 'index.html')]) {
            for (const match of readFileSync(html, 'utf8').matchAll(/class="([^"]*)"/g)) {
                for (const token of match[1]!.split(/\s+/)) callers.tokens.add(token);
            }
        }
        for (const match of css.matchAll(/@apply\s+([^;]+);/g)) {
            for (const token of match[1]!.split(/\s+/)) callers.tokens.add(token);
        }
        const called = (name: string) =>
            callers.tokens.has(name) ||
            [...callers.prefixes].some((p) => name.startsWith(p) && callers.tokens.has(name.slice(p.length)));
        expect(
            [...definedClasses(css)].filter(
                (name) => !called(name) && !LIBRARY_CLASSES.includes(name) && !RESERVED_CLASSES.includes(name)
            )
        ).toEqual([]);
    });

    it('reads callers from literals, lookup maps and composed prefixes, never from prose (#288)', () => {
        const found = literalClassTokens(
            'probe.tsx',
            [
                '// .ghost cards',
                'const TONE = { ok: "pill pill-ok" };',
                'const a = <p className="a b">four cards</p>;',
                `const d = \`repo-card-disc repo-card-disc-\${tone}\`;`,
                `const e = \`sidenav-dot \${dot}\`;`,
            ].join('\n')
        );
        for (const token of ['a', 'b', 'pill-ok', 'repo-card-disc', 'sidenav-dot']) {
            expect(found.tokens, token).toContain(token);
        }
        expect([...found.prefixes]).toEqual(['repo-card-disc-']);
        for (const prose of ['ghost', 'cards', 'four']) expect(found.tokens, prose).not.toContain(prose);
    });

    it('stacks the key/value list into one column at phone width and keeps two columns above it', () => {
        const css = stripComments(readFileSync(join(webSrc, 'styles/primitives.css'), 'utf8'));
        const kv = rules(css).filter(([prelude]) => prelude === '.kv');
        expect(kv.some(([, body]) => /grid-template-columns:\s*auto auto/.test(body))).toBe(true);
        const phone = [...css.matchAll(/@media \(max-width: 640px\)\s*\{([\s\S]*?)\n {4}\}/g)].map((m) => m[1]!);
        expect(phone.some((block) => /\.kv\s*\{[^}]*grid-template-columns:\s*1fr/.test(block))).toBe(true);
    });

    it('lets the identity head text shrink and break a long login instead of overflowing a phone', () => {
        const css = stripComments(readFileSync(join(webSrc, 'styles/regions/entry.css'), 'utf8'));
        const body = (prelude: string) => rules(css).find(([p]) => p === prelude)?.[1] ?? '';
        expect(body('.identity-head > div')).toMatch(/min-width:\s*0/);
        expect(body('.identity-head p')).toMatch(/overflow-wrap:\s*anywhere/);
    });

    it('gives Ready the wide measure and its inline composer no page-filling height', () => {
        const entry = rules(stripComments(readFileSync(join(webSrc, 'styles/regions/entry.css'), 'utf8')));
        const wide = entry.find(([p]) => p.trim() === '.onboarding.onboarding-wide')?.[1] ?? '';
        expect(wide).toMatch(/max-width:\s*var\(--measure-wide\)/);
        const composer = rules(stripComments(readFileSync(join(webSrc, 'styles/regions/composer.css'), 'utf8')));
        const inline = composer.find(([p]) => p.trim() === '.composer.task-compose-inline')?.[1] ?? '';
        expect(inline).toMatch(/flex:\s*none/);
        expect(inline).toMatch(/min-height:\s*0/);
    });

    it('ellipsizes a long chip value, never a mid-word clip', () => {
        const css = rules(stripComments(readFileSync(join(webSrc, 'styles/regions/composer.css'), 'utf8')));
        const value = css.find(([p]) => p.trim() === '.composer-context-value');
        expect(value?.[1]).toMatch(/text-overflow:\s*ellipsis/);
        // The bar wraps its end below the chips rather than squeezing them into a column.
        const bar = css.find(([p]) => p.trim() === '.chat-input-bar')?.[1] ?? '';
        expect(bar).toMatch(/flex-wrap:\s*wrap/);
    });

    it('styles the shared state note as quiet text, red only for an error', () => {
        const css = stripComments(readFileSync(join(webSrc, 'styles/primitives.css'), 'utf8'));
        const preludes = rules(css).map(([prelude]) => prelude);
        expect(preludes.some((p) => p.includes('.state-note'))).toBe(true);
        expect(preludes.some((p) => p.includes('.state-note.error'))).toBe(true);
    });

    it('hides .visually-hidden text from view but not from the accessibility tree', () => {
        const css = stripComments(readFileSync(join(webSrc, 'styles/primitives.css'), 'utf8'));
        const body = (prelude: string) => rules(css).find(([p]) => p.trim() === prelude)?.[1] ?? '';
        expect(body('.visually-hidden')).toMatch(/clip-path:\s*inset\(50%\)/);
        expect(body('.visually-hidden')).toMatch(/height:\s*1px/);
        expect(body('.visually-hidden')).toMatch(/width:\s*1px/);
        expect(body('.visually-hidden')).toMatch(/overflow:\s*hidden/);
        expect(body('.visually-hidden')).toMatch(/position:\s*absolute/);
        expect(body('.visually-hidden')).toMatch(/white-space:\s*nowrap/);
    });

    it('lays an action row out so a button label never wraps and its text wraps instead', () => {
        const css = stripComments(readFileSync(join(webSrc, 'styles/primitives.css'), 'utf8'));
        const body = (prelude: string) => rules(css).find(([p]) => p.trim() === prelude)?.[1] ?? '';
        expect(body('.action-row')).toMatch(/display:\s*flex/);
        expect(body('.action-row')).toMatch(/flex-wrap:\s*wrap/);
        expect(body('.action-row > :is(button, a)')).toMatch(/flex:\s*none/);
        expect(body('.action-row > :is(button, a)')).toMatch(/white-space:\s*nowrap/);
        expect(body('.action-row > :is(p, span)')).toMatch(/flex:\s*1 1 16rem/);
        expect(body('.action-row > :is(p, span)')).toMatch(/min-width:\s*0/);
    });

    it('leaves no private no-wrap copy beside the action row', () => {
        for (const rel of ['styles/regions/entry.css', 'styles/regions/settings.css']) {
            const preludes = rules(stripComments(readFileSync(join(webSrc, rel), 'utf8'))).map(([p]) =>
                p.replace(/\s+/g, ' ').trim()
            );
            expect(preludes).not.toContain('.setup-actions .tertiary');
            expect(preludes).not.toContain('.env-savebar-actions button');
            expect(preludes).not.toContain('.settings-actions button, .repo-table button');
        }
        // A long repository name wraps inside its button instead of pushing the row wide.
        const settings = rules(stripComments(readFileSync(join(webSrc, 'styles/regions/settings.css'), 'utf8')));
        expect(
            settings.some(
                ([prelude, text]) =>
                    prelude.replace(/\s+/g, ' ').trim() === '.repo-table button' && /white-space:\s*nowrap/.test(text)
            )
        ).toBe(false);
    });

    it('puts every action row on the shared .action-row primitive', () => {
        const rows = [
            'wizard-actions',
            'setup-actions',
            'picker-actions',
            'skill-savebar',
            'unsaved-actions',
            'settings-actions',
            'env-savebar-actions',
        ];
        const seen = new Set<string>();
        const offenders: string[] = [];
        for (const path of walkFiles(webSrc).filter((p) => p.endsWith('.tsx'))) {
            for (const match of readFileSync(path, 'utf8').matchAll(/className="([^"]+)"/g)) {
                const names = match[1]!.split(/\s+/);
                const row = rows.find((name) => names.includes(name));
                if (!row) continue;
                seen.add(row);
                if (match[1] !== `${row} action-row`) offenders.push(`${basename(path)}: ${match[1]}`);
            }
        }
        expect(offenders).toEqual([]);
        expect([...seen].sort()).toEqual([...rows].sort());
    });
});

describe('the inline variables editor', () => {
    const css = stripComments(readFileSync(join(webSrc, 'styles/regions/settings.css'), 'utf8'));
    const all = rules(css);
    const body = (selector: string) => all.find(([prelude]) => prelude.trim() === selector)?.[1] ?? '';

    it('keeps the save bar in view while a long list scrolls: sticky to the bottom, above the rows', () => {
        expect(body('.env-savebar')).toMatch(/position:\s*sticky/);
        expect(body('.env-savebar')).toMatch(/bottom:\s*0/);
        expect(body('.env-savebar')).toMatch(/z-index:\s*1/);
    });

    it('lays a row out as a grid of name, value, updated and actions', () => {
        expect(body('.env-row')).toMatch(/display:\s*grid/);
        expect(body('.env-row')).toMatch(/grid-template-columns:/);
    });

    it('strikes a pending removal through', () => {
        const struck = all.find(([prelude]) => prelude.includes('.env-row-removed .env-value'));
        expect(struck?.[1]).toMatch(/text-decoration:\s*line-through/);
    });

    it('sets the .env text in the mono font token', () => {
        expect(body('.env-raw .env-raw-text')).toMatch(/font-family:\s*var\(--font-mono\)/);
    });

    it('no longer carries the modal rules', () => {
        expect(css).not.toMatch(/\.env-dialog/);
    });
});

describe('removed ideas have no caller', () => {
    // Ideas the UI cleanup deleted: a page kicker, the settings row list, the defaults strip and the
    // integrations catalog address. Tests that assert their absence are the one place a name may stay.
    const REMOVED = ['eyebrow', 'settings-row', 'defaults-strip', 'integrations/available'];
    const root = fileURLToPath(new URL('../..', import.meta.url));
    const scanned = (dir: string, extension: RegExp, skip: (path: string) => boolean = () => false) =>
        walkFiles(join(root, dir)).filter((path) => extension.test(path) && !skip(path));

    it('names none of them in the app, the specs, the user docs or the lane docs', () => {
        const files = [
            ...scanned('web/src', /\.(css|ts|tsx)$/),
            ...scanned('e2e', /\.(ts|tsx|mjs)$/, (path) => path.includes('/fixtures/')),
            ...scanned('site', /\.(md|mdx)$/, (path) => path.includes('node_modules')),
            ...scanned('docs', /\.md$/),
        ];
        expect(files.length).toBeGreaterThan(0);
        const found = files.flatMap((path) => {
            const text = readFileSync(path, 'utf8');
            return REMOVED.filter((word) => text.includes(word)).map((word) => `${path.slice(root.length)}: ${word}`);
        });
        expect(found).toEqual([]);
    });
});
