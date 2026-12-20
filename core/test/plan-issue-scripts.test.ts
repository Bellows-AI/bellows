import { spawn, spawnSync } from 'node:child_process';
import {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * The plan-issue skill: lint-spec.mjs characterized against a disposable repo root holding the
 * fixture's anchors, and the skill text pinned to the tracker-agnostic flow — detect.sh classifies
 * the argument, the per-tracker fetch.sh reads, the tracker's publish.sh writes. No network, no
 * tracker login, and every scratch directory goes away in afterEach. The lint-spec rule cases are
 * characterization — they pin the linter as it ships; the skill-text cases drove the rename they
 * assert. The publish scripts themselves are characterized in trackers-scripts.test.ts.
 */

const SKILL = fileURLToPath(new URL('../../plugins/dev-toolkit/skills/plan-issue/', import.meta.url));
const LINT = join(SKILL, 'lint-spec.mjs');
const MARKER = '<!-- plan-issue spec v1 -->';
const VALID = readFileSync(new URL('./fixtures/plan-issue/spec-valid.md', import.meta.url), 'utf8');

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-scripts-'));
    dirs.push(dir);
    return dir;
};

const TYPESCRIPT_DIR = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
const BIOME_DIR = dirname(createRequire(import.meta.url).resolve('@biomejs/biome/package.json'));

/**
 * A disposable repo root holding every anchor the valid fixture names: `src/export.ts`, `test/export.test.ts`.
 * It resolves `typescript` the way a real repository does (the ripple check parses with it).
 */
const repoRoot = (extra: Record<string, string> = {}, { typescript = true, biome = false } = {}) => {
    const dir = scratch();
    if (typescript) {
        mkdirSync(join(dir, 'node_modules'), { recursive: true });
        symlinkSync(TYPESCRIPT_DIR, join(dir, 'node_modules', 'typescript'), 'dir');
    }
    if (biome) {
        mkdirSync(join(dir, 'node_modules', '@biomejs'), { recursive: true });
        symlinkSync(BIOME_DIR, join(dir, 'node_modules', '@biomejs', 'biome'), 'dir');
    }
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(
        join(dir, 'src', 'export.ts'),
        'export function exportList(items: string[]): void {\n    if (items.length === 0) return;\n}\n'
    );
    writeFileSync(
        join(dir, 'test', 'export.test.ts'),
        "import { exportList } from '../src/export.js';\nit('exports an empty list', () => {});\n"
    );
    for (const [path, content] of Object.entries(extra)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
    }
    return dir;
};

const writeSpec = (text: string): string => {
    const file = join(scratch(), 'spec.md');
    writeFileSync(file, text);
    return file;
};

/** The valid fixture with one span replaced; a stale anchor fails here, never as a confusing pass. */
const mutated = (from: string, to: string): string => {
    if (!VALID.includes(from)) throw new Error(`fixture anchor not found: ${from}`);
    return writeSpec(VALID.replace(from, to));
};

/** Swaps two heading spans in the text, keeping each body where it was. */
const swap = (text: string, a: string, b: string): string =>
    text.replace(a, '@@SWAP@@').replace(b, a).replace('@@SWAP@@', b);

const PREREQ_LINE = '- Prerequisite slices: none — single change\n';
const REPLACE_FROM = '- [ ] 1.3 In `src/export.ts` › `exportList`';
const REPLACE_STEP =
    '- [ ] 1.5 In `src/export.ts`, replace `src/export.ts` › `if (items.length === 0) return;` with nothing.';
const EXPORT_TEST = "import { exportList } from '../src/export.js';\nit('exports an empty list', () => {});\n";
const CONFIG_FILES = { 'src/appconf.ts': 'export interface Config {\n    name: string;\n}\n' };
const CONFIG_STEP =
    '- [ ] 1.5 In `src/appconf.ts` › `Config`: add the required port.\n      ```ts\n      export interface Config {\n          name: string;\n          port: number;\n      }\n      ```\n';
/** The valid fixture plus a step that adds a required field to `Config`; `owns` lists extra Owns paths. */
const configSpec = (owns: string[] = [], step = CONFIG_STEP, anchor = 'src/appconf.ts') =>
    writeSpec(
        VALID.replace('Commit: `fix(export)', `${step}\nCommit: \`fix(export)`).replace(
            'Owns: `src/export.ts`',
            `Owns: ${['src/export.ts', anchor, ...owns].map((p) => `\`${p}\``).join(', ')}`
        )
    );

const lint = (spec: string, root: string) => spawnSync(process.execPath, [LINT, spec, root], { encoding: 'utf8' });

describe('lint-spec.mjs', () => {
    it('accepts a minimal valid spec', () => {
        const out = lint(writeSpec(VALID), repoRoot());
        expect(out.status, out.stdout).toBe(0);
        expect(out.stdout).not.toContain('ERROR');
    });

    const cases: Array<{ name: string; spec: () => string; error: string; root?: () => string }> = [
        {
            name: 'a broken marker line',
            spec: () => mutated(MARKER, '<!-- spec -->'),
            error: `first line must be exactly ${MARKER}`,
        },
        {
            name: 'an unknown section',
            spec: () =>
                mutated(
                    '- `src/export.ts` no longer matches the Context anchor.',
                    '- `src/export.ts` no longer matches the Context anchor.\n\n## Extra'
                ),
            error: 'unknown section "## Extra"',
        },
        {
            name: 'a missing section',
            spec: () => mutated('## Out of Scope\n\n- Importing export files.\n\n', ''),
            error: 'missing section "## Out of Scope"',
        },
        {
            name: 'a duplicate section',
            spec: () => mutated('## Hazards\n', '## Hazards\n\n## Hazards\n'),
            error: 'section "## Hazards" appears 2 times',
        },
        {
            name: 'out-of-order sections',
            spec: () => writeSpec(swap(VALID, '## Out of Scope', '## Impact')),
            error: 'sections out of order; expected: Why, What Changes, Out of Scope, Impact, Context, Requirements, Decisions, Hazards, Tasks, Verification, Guardrails',
        },
        {
            name: 'a broken requirement heading',
            spec: () =>
                mutated('### Requirement: R1 — Export an empty list', '### Requirement R1 — Export an empty list'),
            error: 'heading must be "### Requirement: R<n> — <name>"',
        },
        {
            name: 'a broken scenario heading',
            spec: () =>
                mutated('#### Scenario: R1.S1 — Empty list exports', '#### Scenario R1.S1 — Empty list exports'),
            error: 'heading must be "#### Scenario: R<n>.S<m> — <name>"',
        },
        {
            name: 'a missing WHEN line',
            spec: () => mutated('- **WHEN** the export button is clicked\n', ''),
            error: 'R1.S1: missing "- **WHEN**" line',
        },
        {
            name: 'a missing THEN line',
            spec: () =>
                mutated(
                    '- **THEN** the file `out.csv` exists, is empty, and the status line reads "Exported 0 items"\n',
                    ''
                ),
            error: 'R1.S1: missing "- **THEN**" line',
        },
        {
            name: 'a missing Test line',
            spec: () => mutated("- **Test**: `test/export.test.ts` › `'exports an empty list'` (new)\n", ''),
            error: `R1.S1: missing "- **Test**: \`path\` › \`'name'\`" line`,
        },
        {
            name: 'a requirement without SHALL',
            spec: () => mutated('The system SHALL write', 'The system writes'),
            error: 'R1: statement needs SHALL or MUST before its first scenario',
        },
        {
            name: 'a scenario no task references',
            spec: () => mutated(' (R1.S1)', ' (R1.S2)'),
            error: 'scenario R1.S1 is not referenced by any task step',
        },
        {
            name: 'a task numbered out of order',
            spec: () => mutated('### Task 1 — Export an empty list', '### Task 2 — Export an empty list'),
            error: 'tasks must be numbered 1..n in order; found Task 2',
        },
        {
            name: 'a task without Owns',
            spec: () => mutated('Owns: `src/export.ts`, `test/export.test.ts`\n\n', ''),
            error: 'Task 1: missing "Owns: `path`, …" line',
        },
        {
            name: 'a task without Commit',
            spec: () => mutated('Commit: `fix(export): export an empty list`\n', ''),
            error: 'Task 1: missing "Commit: `type(scope): subject`" line',
        },
        {
            name: 'a task without a RED step or No test',
            spec: () =>
                mutated(
                    '- [ ] 1.2 Run: `npx vitest run test/export.test.ts -t \'exports an empty list\'` → expect FAIL with `expected the status line to read "Exported 0 items"`\n',
                    ''
                ),
            error: 'Task 1: needs a RED step ("→ expect FAIL with …") or a "No test: <reason>" line',
        },
        {
            name: 'no PASS step after the RED step',
            spec: () => mutated('- [ ] 1.4 Run: `npx vitest run test/export.test.ts` → expect PASS\n', ''),
            error: 'Task 1: no "→ expect PASS" step after the RED step',
        },
        {
            name: 'more than 6 tasks',
            spec: () =>
                mutated(
                    '## Verification',
                    [2, 3, 4, 5, 6, 7]
                        .map(
                            (n) =>
                                `\n### Task ${n} — Follow-up ${n}\n\nOwns: \`src/export.ts\`\n\n- [ ] ${n}.1 Leave \`src/export.ts\` unchanged.\n\nNo test: nothing to run\n\nCommit: \`chore(export): follow-up ${n}\`\n`
                        )
                        .join('') + '## Verification'
                ),
            error: '7 tasks; one issue is at most 6 commits — split it',
        },
        {
            name: 'more than 30 distinct files',
            spec: () =>
                mutated(
                    'Commit: `fix(export)',
                    `- [ ] 1.5 Touch ${Array.from({ length: 31 }, (_, k) => `\`gen/a${String(k).padStart(3, '0')}.ts\``).join(', ')} (new).\n\nCommit: \`fix(export)`
                ),
            error: '33 distinct files in Tasks; at most 30 — split it',
        },
        {
            name: 'a Run line without an outcome',
            spec: () =>
                mutated(
                    '3. Run: `npx vitest run test/export.test.ts` → expect PASS',
                    '3. Run: `npx vitest run test/export.test.ts`'
                ),
            error: 'Run: line needs "→ expect PASS" or "→ expect FAIL with `text`"',
        },
        {
            name: 'a Run line without backticks',
            spec: () =>
                mutated(
                    '3. Run: `npx vitest run test/export.test.ts` → expect PASS',
                    '3. Run: npx vitest run test/export.test.ts → expect PASS'
                ),
            error: 'Run: command must be backticked',
        },
        {
            name: 'a Verification that runs npm test',
            spec: () =>
                mutated(
                    '3. Run: `npx vitest run test/export.test.ts` → expect PASS',
                    '3. Run: `npm test` → expect PASS'
                ),
            error: 'Verification runs the whole suite (`npm test`); name the touched test files instead',
        },
        {
            name: 'a Verification that runs a test:* lane script',
            spec: () =>
                mutated(
                    '3. Run: `npx vitest run test/export.test.ts` → expect PASS',
                    '3. Run: `npm run test:changed` → expect PASS'
                ),
            error: 'Verification runs the whole suite (`npm run test:changed`); name the touched test files instead',
        },
        {
            name: 'a Verification that runs a bare vitest run',
            spec: () =>
                mutated(
                    '3. Run: `npx vitest run test/export.test.ts` → expect PASS',
                    '3. Run: `npx vitest run` → expect PASS'
                ),
            error: 'Verification runs the whole suite (`npx vitest run`); name the touched test files instead',
        },
        {
            name: 'a Verification that runs vitest by project',
            spec: () =>
                mutated(
                    '3. Run: `npx vitest run test/export.test.ts` → expect PASS',
                    '3. Run: `npx vitest run --project core` → expect PASS'
                ),
            error: 'Verification runs the whole suite (`npx vitest run --project core`); name the touched test files instead',
        },
        {
            name: 'a vague word in a strict section',
            spec: () => mutated('when the list is empty.\n\n#### Scenario', 'as needed.\n\n#### Scenario'),
            error: 'vague word "as needed" in Requirements — decide it',
        },
        {
            name: 'a placeholder left in Tasks',
            spec: () =>
                mutated(
                    'drop the early return for an empty list, write the file',
                    'handle <the empty case>, write the file'
                ),
            error: 'placeholder <the empty case> left in Tasks',
        },
        {
            name: 'a path that does not exist under the repo root',
            spec: () =>
                mutated('- [ ] 1.3 In `src/export.ts` › `exportList`', '- [ ] 1.3 In `src/gone.ts` › `exportList`'),
            error: 'path `src/gone.ts` does not exist under the repo root (mark the line "(new)" if it is created)',
        },
        {
            name: 'a symbol missing from its file',
            spec: () =>
                mutated('- [ ] 1.3 In `src/export.ts` › `exportList`', '- [ ] 1.3 In `src/export.ts` › `notThere`'),
            error: 'symbol `notThere` not found in `src/export.ts`',
        },
        {
            name: 'a replace anchor that occurs twice',
            root: () =>
                repoRoot({
                    'src/export.ts':
                        'export function exportList(items: string[]): void {\n    if (items.length === 0) return;\n    if (items.length === 0) return;\n}\n',
                }),
            spec: () => mutated(REPLACE_FROM, `${REPLACE_FROM}\n${REPLACE_STEP}`),
            error: 'occurs 2 times in `src/export.ts`',
        },
        {
            name: 'a -t filter that selects an extra test',
            root: () =>
                repoRoot({
                    'test/export.test.ts': `${EXPORT_TEST}it('exports an empty list twice', () => {});\n`,
                }),
            spec: () => writeSpec(VALID),
            error: "-t 'exports an empty list' also selects 'exports an empty list twice'",
        },
        {
            name: 'a required field with an unlisted construction site',
            root: () => repoRoot({ ...CONFIG_FILES, 'src/use.ts': "const c: Config = { name: 'a' };\n" }),
            spec: () => configSpec(),
            error: '`src/use.ts` constructs `Config`',
        },
        {
            name: 'a required field with an unlisted factory function',
            root: () =>
                repoRoot({
                    ...CONFIG_FILES,
                    'test/helpers.ts':
                        "import type { Config } from '../src/appconf.js';\nexport function testConfig(): Config {\n    return { name: 'a' };\n}\n",
                }),
            spec: () => configSpec(),
            error: '`test/helpers.ts` constructs `Config`',
        },
        {
            name: 'a missing Prerequisite slices line',
            spec: () => mutated(PREREQ_LINE, ''),
            error: 'Impact needs a "- Prerequisite slices:" line',
        },
        {
            name: 'a prerequisite file missing from the base',
            spec: () => mutated(PREREQ_LINE, '- Prerequisite slices: S1 — creates `src/later.ts`\n'),
            error: 'prerequisite not in the base branch: `src/later.ts` is missing',
        },
        {
            name: 'a ticket key in a commit line',
            spec: () =>
                mutated(
                    'Commit: `fix(export): export an empty list`',
                    'Commit: `fix(export): export an empty list (ABC-12)`'
                ),
            error: 'ticket key ABC-12 in code or a commit line — keys stay out of the repo',
        },
    ];
    it.each(cases)('reports $name', ({ spec, error, root }) => {
        const out = lint(spec(), root ? root() : repoRoot());
        expect(out.status, out.stdout).toBe(1);
        expect(out.stdout).toContain('ERROR line');
        expect(out.stdout).toContain(error);
    });

    it('passes a -t filter under nested describes that selects only the named test', () => {
        // Guard against a false positive: this passes before the -t check exists too.
        const root = repoRoot({
            'test/export.test.ts':
                "describe('export', () => {\n    describe('lists', () => {\n        it('exports an empty list', () => {});\n        it('exports two items', () => {});\n    });\n});\n",
        });
        const out = lint(writeSpec(VALID), root);
        expect(out.status, out.stdout).toBe(0);
        expect(out.stdout).not.toContain('ERROR');
    });

    it('prints unverified for a form the lint cannot classify, without failing', () => {
        const root = repoRoot({
            ...CONFIG_FILES,
            'src/partial.ts': 'export const p: Partial<Config> = {};\n',
        });
        const out = lint(configSpec(), root);
        expect(out.status, out.stdout).toBe(0);
        expect(out.stdout).toContain('unverified: `src/partial.ts`');
        expect(out.stdout).toContain('2 unverified');
    });

    describe('ripple sites that already satisfy the change or cannot be decided', () => {
        const run = (files: Record<string, string>, spec = configSpec(), base: Record<string, string> = CONFIG_FILES) =>
            lint(spec, repoRoot({ ...base, ...files }));
        const FN_FILES = { 'src/fn.ts': 'export function build(a: string): void {}\n' };
        const FN_STEP =
            '- [ ] 1.5 In `src/fn.ts` › `build`: add the required count.\n      ```ts\n      export function build(a: string, b: number): void {}\n      ```\n';
        const OPTIONAL = { 'src/appconf.ts': 'export interface Config {\n    name: string;\n    port?: number;\n}\n' };

        it('accepts a literal that already carries the new field', () => {
            const out = run({ 'src/use.ts': "const c: Config = { name: 'a', port: 1 };\n" });
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).not.toContain('unverified: `src/use.ts`');
        });

        it('accepts a shorthand field and a factory that returns the new field', () => {
            const out = run({
                'src/use.ts': "const port = 1;\nconst c: Config = { name: 'a', port };\n",
                'test/helpers.ts':
                    "import type { Config } from '../src/appconf.js';\nexport function testConfig(): Config {\n    return { name: 'a', port: 1 };\n}\n",
            });
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).not.toContain('unverified: `');
        });

        it('reports a spread it cannot decide as unverified, never as an error', () => {
            const out = run({
                'src/use.ts': "const base = { name: 'a', port: 8080 };\nconst c: Config = { ...base };\n",
            });
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).toContain('unverified: `src/use.ts`');
        });

        it('reports a literal that lacks the field even next to a decided one', () => {
            const out = run({
                'src/use.ts': "const a: Config = { name: 'a', port: 1 };\nconst b: Config = { name: 'b' };\n",
            });
            expect(out.status, out.stdout).toBe(1);
            expect(out.stdout).toContain('`src/use.ts` constructs `Config`');
        });

        it('treats optional to required as a required-field change', () => {
            const out = run({ 'src/use.ts': "const c: Config = { name: 'a' };\n" }, configSpec(), OPTIONAL);
            expect(out.status, out.stdout).toBe(1);
            expect(out.stdout).toContain('`src/use.ts` constructs `Config`');
        });

        it('accepts a call that already passes the added parameter and reports one that does not', () => {
            const spec = configSpec([], FN_STEP, 'src/fn.ts');
            const ok = run({ 'src/call.ts': "build('x', 1);\n" }, spec, FN_FILES);
            expect(ok.status, ok.stdout).toBe(0);
            const bad = run({ 'src/call.ts': "build('x');\n" }, spec, FN_FILES);
            expect(bad.status, bad.stdout).toBe(1);
            expect(bad.stdout).toContain('`src/call.ts` constructs `build`');
            const spread = run({ 'src/call.ts': 'build(...args);\n' }, spec, FN_FILES);
            expect(spread.status, spread.stdout).toBe(0);
            expect(spread.stdout).toContain('unverified: `src/call.ts`');
        });
    });

    describe('parse forms that must not be mistaken for a broken site', () => {
        const run = (files: Record<string, string>, spec: string, base: Record<string, string>) =>
            lint(spec, repoRoot({ ...base, ...files }));
        const stepFor = (path: string, name: string, snippet: string) =>
            `- [ ] 1.5 In \`${path}\` › \`${name}\`: change the signature.\n      \`\`\`ts\n      ${snippet.split('\n').join('\n      ')}\n      \`\`\`\n`;
        const cfgSpec = (snippet: string) => configSpec([], stepFor('src/appconf.ts', 'Config', snippet));
        const INLINE_OPTIONAL = { 'src/appconf.ts': 'export interface Config { name: string; port?: number; }\n' };
        const IMPORT = "import type { Config } from '../src/appconf.js';\n";
        const lacking = "const c: Config = { name: 'a' };\n";

        it('reads every member of an inline interface, split on ; and ,', () => {
            const spec = cfgSpec('export interface Config { name: string; port: number; }');
            const bad = run({ 'src/use.ts': lacking }, spec, INLINE_OPTIONAL);
            expect(bad.status, bad.stdout).toBe(1);
            expect(bad.stdout).toContain('`src/use.ts` constructs `Config`');
            const commas = run(
                { 'src/use.ts': lacking },
                cfgSpec('export type Config = { name: string, port: number };'),
                { 'src/appconf.ts': 'export type Config = { name: string, port?: number };\n' }
            );
            expect(commas.status, commas.stdout).toBe(1);
            expect(commas.stdout).toContain('`src/use.ts` constructs `Config`');
            const ok = run({ 'src/use.ts': "const c: Config = { name: 'a', port: 1 };\n" }, spec, INLINE_OPTIONAL);
            expect(ok.status, ok.stdout).toBe(0);
        });

        it('ignores returns inside a nested callback of a factory', () => {
            const out = run(
                {
                    'test/helpers.ts': `${IMPORT}export function testConfig(): Config {\n    const xs = [1].map((n) => {\n        return { value: n };\n    });\n    return { name: 'a', port: xs.length };\n}\n`,
                },
                configSpec(),
                CONFIG_FILES
            );
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).not.toContain('unverified: `test/helpers.ts`');
        });

        it('still reports the factory own return that lacks the field, in a branch or at the end', () => {
            const callback = `    const xs = [1].map((n) => {\n        return { value: n };\n    });\n`;
            for (const body of [
                `${callback}    return { name: 'a' };\n`,
                `${callback}    if (xs.length) {\n        return { name: 'a' };\n    }\n    return { name: 'a', port: 1 };\n`,
            ]) {
                const out = run(
                    { 'test/helpers.ts': `${IMPORT}export function testConfig(): Config {\n${body}}\n` },
                    configSpec(),
                    CONFIG_FILES
                );
                expect(out.status, out.stdout).toBe(1);
                expect(out.stdout).toContain('`test/helpers.ts` constructs `Config`');
            }
        });

        it('reports a second mention on the same line that it cannot classify', () => {
            const out = run(
                { 'src/use.ts': "const p: Partial<Config> = {}; const c: Config = { name: 'a', port: 1 };\n" },
                configSpec(),
                CONFIG_FILES
            );
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).toContain('unverified: `src/use.ts`');
        });

        it('treats a file that declares its own Config as a different symbol, unverified', () => {
            const out = run(
                { 'src/other.ts': "interface Config { name: string }\nconst c: Config = { name: 'a' };\n" },
                configSpec(),
                CONFIG_FILES
            );
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).toContain('unverified: `src/other.ts`');
        });

        it('never reports a type assertion, whatever the literal lacks', () => {
            const out = run(
                { 'src/use.ts': `${IMPORT}const a = {} as Config;\nconst b = <Config>{ name: 'a' };\n` },
                configSpec(),
                CONFIG_FILES
            );
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).not.toContain('unverified: `src/use.ts`');
        });

        it('detects a method member added to an interface, and an optional method made required', () => {
            const added = cfgSpec('export interface Config {\n    name: string;\n    close(): void;\n}');
            const bad = run({ 'src/use.ts': lacking }, added, CONFIG_FILES);
            expect(bad.status, bad.stdout).toBe(1);
            expect(bad.stdout).toContain('`src/use.ts` constructs `Config`');
            const ok = run({ 'src/use.ts': "const c: Config = { name: 'a', close() {} };\n" }, added, CONFIG_FILES);
            expect(ok.status, ok.stdout).toBe(0);
            const optional = {
                'src/appconf.ts': 'export interface Config {\n    name: string;\n    close?(): void;\n}\n',
            };
            const made = run({ 'src/use.ts': lacking }, added, optional);
            expect(made.status, made.stdout).toBe(1);
            expect(made.stdout).toContain('`src/use.ts` constructs `Config`');
        });

        it('prints one unverified line and skips the check when typescript cannot be resolved', () => {
            const out = lint(configSpec(), repoRoot({ ...CONFIG_FILES, 'src/use.ts': lacking }, { typescript: false }));
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout.match(/unverified: typescript could not be resolved/g)).toHaveLength(1);
        });

        it('does not treat a Config imported from another module as the changed one', () => {
            const out = run(
                { 'src/use.ts': "import type { Config } from './elsewhere.js';\nconst c: Config = { name: 'a' };\n" },
                configSpec(),
                CONFIG_FILES
            );
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).toContain('unverified: `src/use.ts`');
        });

        const FN = { 'src/fn.ts': 'export function build(a: string): void {}\n' };
        const fnSpec = (sig: string) => configSpec([], stepFor('src/fn.ts', 'build', sig), 'src/fn.ts');

        it('reports a method call named like the function as unverified and ignores a method declaration', () => {
            const spec = fnSpec('export function build(a: string, b: number): void {}');
            const call = run({ 'src/call.ts': "api.build('x');\n" }, spec, FN);
            expect(call.status, call.stdout).toBe(0);
            expect(call.stdout).toContain('unverified: `src/call.ts`');
            const decl = run({ 'src/call.ts': 'class K {\n    build(a: string) {}\n}\n' }, spec, FN);
            expect(decl.status, decl.stdout).toBe(0);
            expect(decl.stdout).not.toContain('unverified: `src/call.ts`');
        });

        it('counts a rest parameter as optional and a generic parameter as one', () => {
            const rest = run(
                { 'src/call.ts': "build('x');\n" },
                fnSpec('export function build(a: string, ...rest: number[]): void {}'),
                FN
            );
            expect(rest.status, rest.stdout).toBe(0);
            expect(rest.stdout).not.toContain('unverified: `src/call.ts`');
            const spec = fnSpec('export function build(a: string, m: Map<string, number>): void {}');
            const bad = run({ 'src/call.ts': "build('x');\n" }, spec, FN);
            expect(bad.status, bad.stdout).toBe(1);
            const ok = run({ 'src/call.ts': "build('x', new Map());\n" }, spec, FN);
            expect(ok.status, ok.stdout).toBe(0);
        });

        it('reports overloads and a non-signature declaration as unverified', () => {
            const over = run(
                { 'src/call.ts': "build('x');\n" },
                fnSpec('export function build(a: string, b: number): void {}'),
                {
                    'src/fn.ts':
                        'export function build(a: string): void;\nexport function build(a: number): void;\nexport function build(a: any): void {}\n',
                }
            );
            expect(over.status, over.stdout).toBe(0);
            expect(over.stdout).toContain('unverified: `src/fn.ts`');
            const alias = run(
                { 'src/use.ts': "const c: Config = { name: 'a' };\n" },
                cfgSpec("export type Config = 'a' | 'b';"),
                CONFIG_FILES
            );
            expect(alias.status, alias.stdout).toBe(0);
            expect(alias.stdout).toContain('unverified: `src/appconf.ts`');
        });
    });

    it('passes once each executability finding is fixed', () => {
        const root = repoRoot({
            'src/export.ts':
                'export function exportList(items: string[]): void {\n    if (items.length === 0) return; // first\n    if (items.length === 0) return; // second\n}\n',
            'test/export.test.ts': `${EXPORT_TEST}it('exports an empty list twice', () => {});\n`,
            ...CONFIG_FILES,
            'src/use.ts': "const c: Config = { name: 'a' };\n",
            'test/helpers.ts':
                "import type { Config } from '../src/appconf.js';\nexport function testConfig(): Config {\n    return { name: 'a' };\n}\n",
            'src/prior.ts': 'export const prior = 1;\n',
        });
        const text = readFileSync(configSpec(['src/use.ts', 'test/helpers.ts']), 'utf8')
            .replace("-t 'exports an empty list'", () => "-t '^exports an empty list$'")
            .replace(PREREQ_LINE, '- Prerequisite slices: S1 — creates `src/prior.ts`\n')
            .replace(
                'Commit: `fix(export)',
                '- [ ] 1.6 In `src/export.ts`, replace `src/export.ts` › `if (items.length === 0) return; // first` with nothing.\n\nCommit: `fix(export)'
            );
        const out = lint(writeSpec(text), root);
        expect(out.status, out.stdout).toBe(0);
        expect(out.stdout).not.toContain('ERROR');
    });

    it('warns on an email, a UUID and a hostname and still exits 0', () => {
        const spec = mutated(
            'The export button does nothing when the list is empty: a click is silent and no file is written.',
            [
                'The export button does nothing when the list is empty: a click is silent and no file is written.',
                'The reporter left dev@example.com in the ticket, the trace id 3f2504e0-4f89-11d3-9a0c-0305e82c3301,',
                'and the dashboard sat at status.corp-example.io.',
            ].join('\n')
        );
        const out = lint(spec, repoRoot());
        expect(out.status, out.stdout).toBe(0);
        expect(out.stdout).toContain('email-like "dev@example.com" — anonymize');
        expect(out.stdout).toContain('UUID "3f2504e0-4f89-11d3-9a0c-0305e82c3301" — a real id? anonymize');
        expect(out.stdout).toContain('hostname "status.corp-example.io" — a real deployment? anonymize');
        expect(out.stdout).not.toContain('ERROR');
    });

    it('exits 2 on bad usage', () => {
        const noArgs = spawnSync(process.execPath, [LINT], { encoding: 'utf8' });
        expect(noArgs.status).toBe(2);
        expect(noArgs.stderr).toContain('usage: lint-spec.mjs <spec.md> <repo-root>');
        const root = repoRoot();
        const missingSpec = spawnSync(process.execPath, [LINT, join(root, 'nope.md'), root], { encoding: 'utf8' });
        expect(missingSpec.status).toBe(2);
        const missingRoot = spawnSync(process.execPath, [LINT, writeSpec(VALID), join(root, 'no-such-dir')], {
            encoding: 'utf8',
        });
        expect(missingRoot.status).toBe(2);
    });
});

describe('the plan-issue skill text', () => {
    const walk = (dir: string): string[] => {
        const out: string[] = [];
        for (const entry of readdirSync(dir)) {
            const path = join(dir, entry);
            if (statSync(path).isDirectory()) out.push(...walk(path));
            else out.push(path);
        }
        return out;
    };
    // Read lazily: the pins below fail per case, never as one file-level collection error.
    const skill = () => readFileSync(join(SKILL, 'SKILL.md'), 'utf8');

    it('the spec template names unconfirmed reads in its Hazards', () => {
        expect(readFileSync(join(SKILL, 'spec-template.md'), 'utf8')).toContain('Unconfirmed read:');
    });

    it('hands the spec to /dt:spec-fix in the description and Step 8, never fix-linear-issue', () => {
        const text = skill();
        expect(text).toMatch(/^description:.*\/dt:spec-fix/m);
        expect(text).toContain('next command: `/dt:spec-fix <REF>`');
        expect(text).not.toContain('fix-linear-issue');
    });

    it('Step 0 classifies with detect.sh, asks once when the tracker is ambiguous, and fetches through the trackers', () => {
        const text = skill();
        expect(text).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh');
        expect(text).toContain('detect.sh --target');
        expect(text).toContain('ask the user once which tracker');
        expect(text).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/github/fetch.sh');
        expect(text).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/linear/fetch.sh');
        expect(text).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/jira/fetch.sh');
    });

    it('Step 7 publishes through the tracker backends, the GitHub update keeping the original argument', () => {
        const text = skill();
        expect(text).toContain('trackers/linear/publish.sh');
        expect(text).toContain('trackers/github/publish.sh');
        expect(text).toContain('trackers/jira/publish.sh');
        expect(text).toContain('original issue argument');
        expect(text).not.toContain('publish-spec.sh');
        // The Jira backend exists: the old stop is gone.
        expect(text).not.toContain('Jira publish not available yet');
    });

    it('defaults the team to the user, the single listed team, or a question — never a workspace key', () => {
        const text = skill();
        expect(text).toContain('`linear team list`');
        expect(text).not.toMatch(/TEAM=`[A-Z]+`/);
        for (const file of walk(SKILL)) expect(readFileSync(file, 'utf8'), file).not.toContain('ENG-');
    });

    // Assembled from segments so this file never matches the needle it greps for — the title
    // included.
    const old = ['plan', 'linear', 'issue'].join('-');
    it(`names ${old} nowhere in the repository`, () => {
        const needle = old;
        const out = spawnSync('git', ['grep', '-I', '-l', '--', needle], {
            cwd: fileURLToPath(new URL('../..', import.meta.url)),
            encoding: 'utf8',
        });
        expect(out.status, out.stdout).toBe(1);
        expect(out.stdout).toBe('');
    });
});

describe('lint-spec.mjs structural budgets', () => {
    // Biome's project scan takes seconds, so these cases spawn asynchronously (a long spawnSync blocks
    // vitest's RPCs) with the same style of allowance as biome.test.ts.
    const SPAWN_TIMEOUT_MS = 300_000;
    const lintAsync = (spec: string, root: string) =>
        new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
            const child = spawn(process.execPath, [LINT, spec, root]);
            let stdout = '';
            child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
                stdout += chunk;
            });
            child.on('error', reject);
            child.on('close', (status) => resolve({ status, stdout }));
        });

    // Fixture paths inside the disposable root, spelled in parts: they are not paths of this repository.
    const SPEC_LINT = ['.claude', 'spec-lint.json'].join('/');
    const GRIT =
        'language js\n\n`const probeThing = $v` where {\n    register_diagnostic(span = $v, message = "probeThing is a guarded name")\n}\n';
    const guardedRoot = (extra: Record<string, string> = {}) =>
        repoRoot(
            {
                'biome.json': '{"plugins":["./lint/no-bare-probe.grit"]}',
                'lint/no-bare-probe.grit': GRIT,
                [SPEC_LINT]: '{ "biomeConfig": "biome.json" }',
                ...extra,
            },
            { biome: true }
        );
    const fenced = (code: string) => `      \`\`\`ts\n${code.replace(/^/gm, '      ')}\n      \`\`\`\n`;
    const snippetStep = (code: string, anchor = 'src/export.ts') =>
        configSpec([], `- [ ] 1.5 In \`${anchor}\` › \`exportList\`: add the constant.\n${fenced(code)}`, anchor);
    /** The valid fixture plus one `(new)` step per [path, code] pair. */
    const newFilesSpec = (files: Array<[string, string]>) =>
        writeSpec(
            VALID.replace(
                'Commit: `fix(export)',
                `${files.map(([path, code], k) => `- [ ] 1.${5 + k} Add \`${path}\` (new): create it.\n${fenced(code)}\n`).join('')}Commit: \`fix(export)`
            ).replace(
                'Owns: `src/export.ts`',
                `Owns: \`src/export.ts\`, ${files.map(([path]) => `\`${path}\` (new)`).join(', ')}`
            )
        );
    const newTestSpec = (path: string, code: string) => newFilesSpec([[path, code]]);

    it(
        'refuses a snippet that declares a guarded identifier',
        async () => {
            const out = await lintAsync(snippetStep('const probeThing = 1;'), guardedRoot());
            expect(out.status, out.stdout).toBe(1);
            expect(out.stdout).toContain('breaks probeThing is a guarded name');
        },
        SPAWN_TIMEOUT_MS
    );

    it(
        'passes the same snippet once the identifier is renamed',
        async () => {
            const out = await lintAsync(snippetStep('const probeOther = 1;'), guardedRoot());
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).not.toContain('ERROR');
        },
        SPAWN_TIMEOUT_MS
    );

    it(
        'still refuses a violating snippet followed by a clean one for the same file',
        async () => {
            const step = (n: number, code: string) =>
                `- [ ] 1.${n} In \`src/export.ts\` › \`exportList\`: edit.\n${fenced(code)}\n`;
            const spec = writeSpec(
                VALID.replace(
                    'Commit: `fix(export)',
                    `${step(5, 'const probeThing = 1;')}${step(6, 'const probeOther = 2;')}Commit: \`fix(export)`
                )
            );
            const out = await lintAsync(spec, guardedRoot());
            expect(out.status, out.stdout).toBe(1);
            expect(out.stdout).toContain('breaks probeThing is a guarded name');
        },
        SPAWN_TIMEOUT_MS
    );

    it(
        'passes the valid fixture and the existing CONFIG_STEP snippet with a config present',
        async () => {
            for (const spec of [writeSpec(VALID), configSpec(['src/use.ts'])]) {
                const out = await lintAsync(
                    spec,
                    guardedRoot({ ...CONFIG_FILES, 'src/use.ts': 'export const n = 1;\n' })
                );
                expect(out.status, out.stdout).toBe(0);
                expect(out.stdout).not.toContain('ERROR');
                expect(out.stdout).not.toContain('snippet check could not run');
            }
        },
        SPAWN_TIMEOUT_MS
    );

    it(
        'does not report a built-in Biome rule on a fragment',
        async () => {
            const out = await lintAsync(snippetStep('debugger;'), guardedRoot());
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).not.toContain('ERROR');
        },
        SPAWN_TIMEOUT_MS
    );

    it(
        'a partial snippet is unverified, not an error',
        async () => {
            const out = await lintAsync(snippetStep('interface X {'), guardedRoot());
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).toContain('unverified: snippet for');
        },
        SPAWN_TIMEOUT_MS
    );

    it(
        'reports a plugin that fails to compile as a failed check, never a pass',
        async () => {
            const root = guardedRoot({ 'lint/no-bare-probe.grit': 'language js\n\n`const $a = ` where {' });
            const out = await lintAsync(snippetStep('const probeOther = 1;'), root);
            expect(out.status, out.stdout).toBe(1);
            expect(out.stdout).toContain('snippet check could not run');
        },
        SPAWN_TIMEOUT_MS
    );

    it(
        'reports unresolvable Biome as unverified',
        async () => {
            const root = repoRoot({
                'biome.json': '{"plugins":[]}',
                [SPEC_LINT]: '{ "biomeConfig": "biome.json" }',
            });
            const out = await lintAsync(snippetStep('const probeThing = 1;'), root);
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).toContain('unverified: @biomejs/biome could not be resolved');
        },
        SPAWN_TIMEOUT_MS
    );

    it(
        'refuses an unparsable or dangling config',
        async () => {
            for (const config of ['{ nope', '{ "biomeConfig": "missing.json" }']) {
                const out = await lintAsync(writeSpec(VALID), repoRoot({ [SPEC_LINT]: config }));
                expect(out.status, out.stdout).toBe(1);
                expect(out.stdout).toContain(`ERROR line 1: ${SPEC_LINT}`);
            }
        },
        SPAWN_TIMEOUT_MS
    );

    it('reports a missing config as unverified, never as a pass or an error', async () => {
        const out = await lintAsync(writeSpec(VALID), repoRoot());
        expect(out.status, out.stdout).toBe(0);
        expect(out.stdout.match(/unverified: no \.claude\/spec-lint\.json/g)).toHaveLength(1);
    });

    describe('reach ceilings', () => {
        const SERVER = ['server'].join('');
        const REPO = fileURLToPath(new URL('../../', import.meta.url));
        const ceiling = (median: number, max: number) => ({ median, max });
        const reachRoot = (serverCeiling = 1) =>
            repoRoot({
                'scripts/graph.mjs': readFileSync(join(REPO, 'scripts/import-graph.mjs'), 'utf8'),
                'scripts/import-edges.mjs': readFileSync(join(REPO, 'scripts/import-edges.mjs'), 'utf8'),
                'scripts/budget.json': JSON.stringify({
                    packages: {
                        core: ceiling(100, 100),
                        server: ceiling(serverCeiling, serverCeiling),
                        web: ceiling(100, 100),
                        driver: ceiling(100, 100),
                        cli: ceiling(100, 100),
                    },
                    areaCycles: [],
                }),
                [SPEC_LINT]: '{ "reach": { "graph": "scripts/graph.mjs", "budget": "scripts/budget.json" } }',
                'core/src/.keep': '',
                'web/src/.keep': '',
                'driver/src/.keep': '',
                'cli/src/.keep': '',
                [`${SERVER}/src/app.ts`]: 'export const app = 1;\n',
                [`${SERVER}/test/a.test.ts`]: "import { app } from '../src/app.js';\nit('a', () => app);\n",
            });

        it('refuses a new test file that raises a reach ceiling', async () => {
            const out = await lintAsync(
                newTestSpec(`${SERVER}/test/b.test.ts`, "import { app } from '../src/app.js';\nit('b', () => app);"),
                reachRoot()
            );
            expect(out.status, out.stdout).toBe(1);
            expect(out.stdout).toContain('raises server reach max to 2 (ceiling 1)');
        });

        it('passes when the new test file imports nothing that raises the ceiling', async () => {
            const root = reachRoot();
            writeFileSync(join(root, `${SERVER}/src/leaf.ts`), 'export const leaf = 1;\n');
            const out = await lintAsync(
                newTestSpec(`${SERVER}/test/b.test.ts`, "import { leaf } from '../src/leaf.js';\nit('b', () => leaf);"),
                root
            );
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).not.toContain('ERROR');
        });

        const importsApp = (name: string): [string, string] => [
            `${SERVER}/test/${name}.test.ts`,
            `import { app } from '../src/app.js';\nit('${name}', () => app);`,
        ];

        it('refuses two new tests that together raise a ceiling neither raises alone', async () => {
            const spec = newFilesSpec([importsApp('b'), importsApp('c')]);
            const out = await lintAsync(spec, reachRoot(2));
            expect(out.status, out.stdout).toBe(1);
            expect(out.stdout).toContain('raises server reach max to 3 (ceiling 2)');
        });

        it('refuses a new test that reaches a hub through a new module', async () => {
            const spec = newFilesSpec([
                [`${SERVER}/src/wrap.ts`, "export * from './app.js';"],
                [`${SERVER}/test/b.test.ts`, "import { app } from '../src/wrap.js';\nit('b', () => app);"],
            ]);
            const out = await lintAsync(spec, reachRoot());
            expect(out.status, out.stdout).toBe(1);
            expect(out.stdout).toContain('raises server reach max to 2 (ceiling 1)');
        });

        it('passes new tests whose combined reach stays at the ceiling', async () => {
            const out = await lintAsync(newFilesSpec([importsApp('b'), importsApp('c')]), reachRoot(3));
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).not.toContain('ERROR');
        });

        it('reports a ceiling the base already exceeds as unverified, not an error', async () => {
            const root = reachRoot();
            writeFileSync(
                join(root, `${SERVER}/test/c.test.ts`),
                "import { app } from '../src/app.js';\nit('c', () => app);\n"
            );
            const out = await lintAsync(
                newTestSpec(`${SERVER}/test/b.test.ts`, "import { app } from '../src/app.js';\nit('b', () => app);"),
                root
            );
            expect(out.status, out.stdout).toBe(0);
            expect(out.stdout).toContain('unverified: server reach max is already over its ceiling');
        });
    });
});

describe('lint-spec.mjs impact checklist', () => {
    const SPEC_LINT = ['.claude', 'spec-lint.json'].join('/');
    // Spelled in parts: these are fixture paths of the disposable root, not reads of this repository.
    const SITE_DIR = ['site', ''].join('/');
    const REPO_CONFIG = JSON.parse(readFileSync(new URL('../../.claude/spec-lint.json', import.meta.url), 'utf8'));
    const REPO_IMPACT = REPO_CONFIG.impact;
    const REFACTOR = readFileSync(new URL('./fixtures/plan-issue/spec-refactor.md', import.meta.url), 'utf8');
    const REFACTOR_BULLET = '- A private helper is renamed; no behaviour changes.';
    const impactRoot = (impact: unknown, extra: Record<string, string> = {}) =>
        repoRoot({ [SPEC_LINT]: JSON.stringify({ impact }), ...extra });
    const SITE_LABEL = `- User docs (\`${SITE_DIR}\`):`;
    const SITE_NONE = `${SITE_LABEL} none — internal refactor`;
    const SITE_FILLED = `${SITE_LABEL} \`${SITE_DIR}cli.mdx\` (new)`;
    /** The refactor fixture with its What Changes bullet replaced by `sentence` and the given user-docs line. */
    const changing = (sentence: string, site = SITE_NONE) =>
        writeSpec(REFACTOR.replace(REFACTOR_BULLET, `- ${sentence}`).replace(SITE_NONE, site));
    const WEB_OWNS = 'Owns: `src/export.ts`, `test/export.test.ts`';
    const BROWSER_NONE = '- Browser e2e specs: none — no browser surface';
    const webSpec = (line: string) =>
        writeSpec(REFACTOR.replace(WEB_OWNS, `${WEB_OWNS}, \`web/src/x.tsx\``).replace(BROWSER_NONE, line));
    const WEB_FILE = { 'web/src/x.tsx': 'export const x = 1;\n' };

    it('refuses a missing Impact line', () => {
        const out = lint(mutated('- Lanes: none — one package, no runtime change\n', ''), repoRoot());
        expect(out.status, out.stdout).toBe(1);
        expect(out.stdout).toContain('Impact needs a "- Lanes:" line');
    });

    it('refuses an Impact "none" with no reason', () => {
        const out = lint(mutated('- Docs: none — no doc covers export', '- Docs: none'), repoRoot());
        expect(out.status, out.stdout).toBe(1);
        expect(out.stdout).toContain('Impact "Docs: none" needs a reason');
    });

    it('refuses a user-docs none on a spec that adds a CLI flag', () => {
        const out = lint(changing('`bellows run --dry-run` prints the plan.'), impactRoot(REPO_IMPACT));
        expect(out.status, out.stdout).toBe(1);
        expect(out.stdout).toContain('the spec changes a CLI command or flag');
        expect(out.stdout).toContain(`"User docs (${SITE_DIR}): none" is refused`);
    });

    // One sentence per ordinary wording: each interface object, with a change verb, refuses a none.
    it.each([
        ['a CLI command', 'Add `bellows job inspect` to display task details.'],
        ['a CLI flag', 'Add the `bellows run --dry-run` flag.'],
        ['an env var', 'Add `EXPORT_TIMEOUT` to configure the export timeout.'],
        ['a user-visible message', "On invalid input, print 'Unknown export format' and exit 2."],
        ['a limit', 'Raise the limit from 100 exports to 200 exports.'],
        ['an existing limit', 'Raise the existing limit from 100 to 200.'],
        ['an existing CLI', 'Add `bellows job inspect` to the existing CLI.'],
        ['a config key', 'Remove the key from the `.bellows.yaml` file.'],
    ])('refuses a user-docs none when the spec changes %s', (what, sentence) => {
        const out = lint(changing(sentence), impactRoot(REPO_IMPACT));
        expect(out.status, out.stdout).toBe(1);
        expect(out.stdout).toContain('the spec changes');
        expect(out.stdout).toContain(`"User docs (${SITE_DIR}): none" is refused`);
        const filled = lint(changing(sentence, SITE_FILLED), impactRoot(REPO_IMPACT));
        expect(filled.status, `${what}: ${filled.stdout}`).toBe(0);
    });

    it('refuses a web/src change with no browser e2e line', () => {
        const out = lint(webSpec(BROWSER_NONE), impactRoot(REPO_IMPACT, WEB_FILE));
        expect(out.status, out.stdout).toBe(1);
        expect(out.stdout).toContain('Owns `web/src/x.tsx` needs the "Browser e2e specs" Impact line, not none');
    });

    it('passes once the e2e line is filled', () => {
        const web = lint(webSpec('- Browser e2e specs: `e2e/export.spec.ts` (new)'), impactRoot(REPO_IMPACT, WEB_FILE));
        expect(web.status, web.stdout).toBe(0);
    });

    it('refuses a malformed impact config', () => {
        const out = lint(writeSpec(VALID), impactRoot({ site: { verbs: 'add' }, lanes: [] }));
        expect(out.status, out.stdout).toBe(1);
        expect(out.stdout).toContain(`ERROR line 1: ${SPEC_LINT}`);
        const lane = lint(writeSpec(VALID), impactRoot({ lanes: [{ owns: '(', line: 'Lanes' }] }));
        expect(lane.stdout).toContain(`ERROR line 1: ${SPEC_LINT}`);
    });

    // Guards against over-reporting: not RED before the rules exist.
    it.each([
        ['a refactor with no interface object', REFACTOR_BULLET],
        ['a preserved flag', 'Rename a private helper; preserve the existing `bellows run --dry-run` behavior.'],
        ['an unchanged limit', 'The limit of 100 exports is unchanged.'],
        ['a message beside unchanged output', "Print 'Unknown export format' while the CLI output stays unchanged."],
        ['an object with no change verb', 'The `bellows run --dry-run` flag is documented in `README`.'],
    ])('passes "none — internal refactor" for %s', (_what, sentence) => {
        const out = lint(changing(sentence), impactRoot(REPO_IMPACT));
        expect(out.status, out.stdout).toBe(0);
    });

    it('passes a spec that only touches tests', () => {
        const spec = writeSpec(
            REFACTOR.replace(WEB_OWNS, `${WEB_OWNS}, \`driver/test/x.test.ts\`, \`web/test/y.test.ts\``)
        );
        const out = lint(spec, impactRoot(REPO_IMPACT, { 'driver/test/x.test.ts': '', 'web/test/y.test.ts': '' }));
        expect(out.status, out.stdout).toBe(0);
    });

    it('does not read a SCREAMING_SNAKE token inside a code fence as an env var', () => {
        const fenced = '- A test helper is renamed.\n\n```\nAdd `EXPORT_TIMEOUT` to the helper.\n```';
        const spec = writeSpec(REFACTOR.replace(REFACTOR_BULLET, fenced));
        const out = lint(spec, impactRoot(REPO_IMPACT));
        expect(out.status, out.stdout).toBe(0);
    });

    it('does not read flags in Tasks or Verification as user-facing', () => {
        const spec = writeSpec(
            REFACTOR.replace(
                'Run: `npx vitest run test/export.test.ts` → expect PASS\n\n## Guardrails',
                'Run: `npx vitest run test/export.test.ts --reporter=dot` → expect PASS\n\n## Guardrails'
            )
        );
        expect(REFACTOR).toContain('3. Run: `npx vitest run test/export.test.ts` → expect PASS');
        const out = lint(spec, impactRoot(REPO_IMPACT));
        expect(out.status, out.stdout).toBe(0);
    });

    it('passes the unmodified valid fixture with no config', () => {
        const out = lint(writeSpec(VALID), repoRoot());
        expect(out.status, out.stdout).toBe(0);
    });

    it('the repository config names its impact rules', () => {
        const { site, lanes } = REPO_IMPACT;
        for (const list of ['verbs', 'outputVerbs', 'preserve', 'cli', 'keys', 'limitWords']) {
            expect(Array.isArray(site[list]), list).toBe(true);
        }
        expect(Array.isArray(lanes)).toBe(true);
        for (const { owns } of lanes) expect(() => new RegExp(owns)).not.toThrow();
        expect(REPO_CONFIG.biomeConfig).toBe('biome.json');
        expect(REPO_CONFIG.reach).toEqual({
            graph: ['scripts', 'import-graph.mjs'].join('/'),
            budget: ['scripts', 'import-graph-budget.json'].join('/'),
        });
    });
});
