import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

/** A disposable repo root holding every anchor the valid fixture names: `src/export.ts`, `test/export.test.ts`. */
const repoRoot = () => {
    const dir = scratch();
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

const lint = (spec: string, root: string) => spawnSync(process.execPath, [LINT, spec, root], { encoding: 'utf8' });

describe('lint-spec.mjs', () => {
    it('accepts a minimal valid spec', () => {
        const out = lint(writeSpec(VALID), repoRoot());
        expect(out.status, out.stdout).toBe(0);
        expect(out.stdout).not.toContain('ERROR');
    });

    const cases: Array<{ name: string; spec: () => string; error: string }> = [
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
            name: 'a ticket key in a commit line',
            spec: () =>
                mutated(
                    'Commit: `fix(export): export an empty list`',
                    'Commit: `fix(export): export an empty list (ABC-12)`'
                ),
            error: 'ticket key ABC-12 in code or a commit line — keys stay out of the repo',
        },
    ];
    it.each(cases)('reports $name', ({ spec, error }) => {
        const out = lint(spec(), repoRoot());
        expect(out.status, out.stdout).toBe(1);
        expect(out.stdout).toContain('ERROR line');
        expect(out.stdout).toContain(error);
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

    it('hands the spec to /dev-toolkit:spec-fix in the description and Step 8, never fix-linear-issue', () => {
        const text = skill();
        expect(text).toMatch(/^description:.*\/dev-toolkit:spec-fix/m);
        expect(text).toContain('next command: `/dev-toolkit:spec-fix <REF>`');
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
