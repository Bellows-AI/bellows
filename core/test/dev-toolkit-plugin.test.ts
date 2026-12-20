import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The dt plugin (plugins/dev-toolkit) is the environment-agnostic half of the fix
 * workflow: the claude executor's factory-fix skill wraps it, and both runner images bake it at
 * /usr/local/share/bellows-toolkit. The plugin names no Bellows platform surface and no single
 * repository's commands, resolves every path it names, and this repository enables it from the
 * Bellows-AI/dev-toolkit marketplace (built by scripts/plugin-dist.sh) with its fix rules in the
 * overlay the core reads.
 */

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const PLUGIN_DIR = join(ROOT, 'plugins', 'dev-toolkit');
const PLUGIN = 'plugins/dev-toolkit';
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
const files = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string): void => {
        for (const entry of readdirSync(dir)) {
            const path = join(dir, entry);
            if (statSync(path).isDirectory()) walk(path);
            else out.push(path);
        }
    };
    walk(PLUGIN_DIR);
    return out;
};
const rel = (file: string): string => file.slice(PLUGIN_DIR.length + 1);

describe('the dt plugin', () => {
    // A skill without a description is listed blank and is never picked by the model on its own.
    it('every plugin skill names itself and carries a description', () => {
        for (const skill of readdirSync(join(PLUGIN_DIR, 'skills'))) {
            const head = read(`${PLUGIN}/skills/${skill}/SKILL.md`).split('\n---\n')[0] ?? '';
            expect(head.startsWith(`---\nname: ${skill}\n`), skill).toBe(true);
            expect(head, skill).toMatch(/\ndescription: \S/);
        }
    });

    it('the plugin manifest names dt and ships fix with its three agents', () => {
        const manifest = JSON.parse(read(`${PLUGIN}/.claude-plugin/plugin.json`));
        expect(manifest.name).toEqual('dt');
        expect(read(`${PLUGIN}/skills/fix/SKILL.md`).startsWith('---\nname: fix\n')).toBe(true);
        for (const agent of ['fix-planner', 'implementer', 'reviewer']) {
            expect(read(`${PLUGIN}/agents/${agent}.md`).startsWith(`---\nname: ${agent}\n`)).toBe(true);
        }
    });

    it('no plugin file names the per-source helpers the trackers replaced', () => {
        for (const file of files()) {
            const text = readFileSync(file, 'utf8');
            expect(text, rel(file)).not.toContain('skills/fix/sources');
            expect(text, rel(file)).not.toContain('fetch-linear-issue');
            expect(text, rel(file)).not.toContain('file-linear-followup');
        }
    });

    it('this repository enables dt from the Bellows-AI/dev-toolkit marketplace', () => {
        const settings = JSON.parse(read('.claude/settings.json'));
        expect(settings.extraKnownMarketplaces['bellows-ai'].source).toEqual({
            source: 'github',
            repo: 'Bellows-AI/dev-toolkit',
        });
        expect(settings.enabledPlugins['dt@bellows-ai']).toEqual(true);
        expect(settings.enabledPlugins['factory-fix@bellows-ai']).toBeUndefined();
    });

    it('no tracked file keeps the old namespace or the old manifest name', () => {
        // The needles are assembled so this scan never trips on its own source.
        const old = 'dev-toolkit';
        const needles = [old + ':', old + '@', `"name": "${old}"`];
        // -z: git C-quotes unusual paths in its default output, and a mangled name is a skipped file.
        const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT }).toString().split('\0').filter(Boolean);
        const hits: string[] = [];
        for (const file of tracked) {
            const text = readFileSync(join(ROOT, file), 'utf8');
            for (const needle of needles) if (text.includes(needle)) hits.push(`${file}: ${needle}`);
        }
        expect(hits).toEqual([]);
    });

    it('names no Bellows platform surface anywhere in the plugin', () => {
        const skillDirs = readdirSync(join(ROOT, 'docker', 'skills'));
        const banned: Array<[RegExp, string]> = [
            [/factory-gate/i, 'factory-gate'],
            [/factory-exec/i, 'factory-exec'],
            [/factory-control/i, 'factory-control'],
            ...skillDirs.map((dir) => [new RegExp(dir.replaceAll('-', '\\-'), 'i'), dir] as [RegExp, string]),
            [/\/usr\/local\/share\//i, '/usr/local/share/'],
            [/\bthe (?:driver|board)\b/i, 'the driver / the board'],
            [/\.bellows\.yaml/i, '.bellows.yaml'],
            [/~\/\.claude\/skills/i, '~/.claude/skills/'],
            [/\$home\/\.claude\/skills/i, '$HOME/.claude/skills'],
            [/build -w core/i, 'build -w core'],
            [/test:jobs/i, 'test:jobs'],
            [/test:k8s/i, 'test:k8s'],
            [/test:changed/i, 'test:changed'],
            [/verify:ui/i, 'verify:ui'],
            [/lint:changed/i, 'lint:changed'],
            [/vitest\.spawn/i, 'vitest.spawn'],
            [/@factory-ai/i, '@factory-ai'],
            [/\.claude\/skills\/fix/i, '.claude/skills/fix'],
            [/review bots/i, 'review bots'],
            [/make runners/i, 'make runners'],
        ];
        for (const file of files()) {
            const text = readFileSync(file, 'utf8');
            for (const [pattern, token] of banned) expect(text, `${rel(file)}: ${token}`).not.toMatch(pattern);
        }
    });

    it('the fix core and the agents ship no command specific to one repository', () => {
        const banned = [
            'build -w core',
            'test:jobs',
            'test:k8s',
            'verify:ui',
            'lint:changed',
            'npm test',
            'npm run',
            'npx vitest',
            'vitest.spawn',
            'biome',
            '@factory-ai',
            'review bots',
            '.claude/skills/fix',
        ];
        for (const file of files()) {
            const under = rel(file);
            if (!under.startsWith('skills/fix/') && !under.startsWith('agents/')) continue;
            const text = readFileSync(file, 'utf8').toLowerCase();
            for (const token of banned) expect(text, `${under}: ${token}`).not.toContain(token);
        }
    });

    it("the pr-land core reproduces checks with the repository's own commands and names no factory- tool", () => {
        const core = read(`${PLUGIN}/skills/pr-land/SKILL.md`);
        expect(core.startsWith('---\nname: pr-land\n')).toBe(true);
        // The helper ships inside the plugin, reached through its root, never a baked path.
        expect(core).toContain('${CLAUDE_PLUGIN_ROOT}/skills/pr-land/pr-status.sh');
        expect(core).not.toContain('/usr/local/share/');
        // A red check is reproduced with the repository's own commands, where the fix core reads
        // them from; the platform's gates stay the wrapper's business.
        expect(core).toContain('from the overlay, else AGENTS.md / CLAUDE.md');
        expect(core).not.toMatch(/factory-/);
    });

    describe('the spec-fix skill', () => {
        const core = read(`${PLUGIN}/skills/spec-fix/SKILL.md`);
        const sectionOf = (heading: string): string => {
            const start = core.indexOf(heading);
            expect(start, heading).toBeGreaterThanOrEqual(0);
            const next = core.indexOf('\n## Step', start + heading.length);
            return core.slice(start, next === -1 ? undefined : next).replace(/\s+/g, ' ');
        };

        it('the spec-fix core never skips Step 6 and records it in the PR body', () => {
            const review = sectionOf('## Step 6 — Local review gate');
            const publish = sectionOf('## Step 7 — Publish');
            const done = sectionOf('## Step 9 — Done');
            expect(review).toContain('**Review is the one step that does not skip.**');
            for (const phrase of [
                '"The diff is small"',
                '"the task said work directly"',
                'no reviewer',
                'review failed',
            ]) {
                expect(review, phrase).toContain(phrase);
            }
            expect(publish).toContain('## Review');
            expect(publish).toContain('- Reviewer:');
            expect(done).toContain('the Review section');
        });

        it('the spec-fix core names no factory- tool and takes a spec from a Linear key, a GitHub issue or a file', () => {
            expect(core.startsWith('---\nname: spec-fix\n')).toBe(true);
            // Agnostic like the fix and pr-land cores: the wrapper owns the platform tools and paths.
            expect(core).not.toMatch(/factory-/);
            expect(core).not.toContain('/usr/local/share/');
            // Any issue argument: the trackers classify it and the backend fetch reads it;
            // SPEC=yes is what makes the body a spec.
            expect(core).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh');
            expect(core).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/github/fetch.sh');
            expect(core).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/linear/fetch.sh');
            expect(core).toContain('SPEC=yes');
            // No inline gh: the fetch script owns every tracker call.
            expect(core).not.toContain('gh issue view');
            expect(core).toContain('<!-- plan-issue spec v1 -->');
            // A failed read is a stop; only a clean read without the marker routes to fix.
            expect(core).toContain('is a STOP, never "no spec → use fix"');
            expect(core).toContain('/dt:fix');
        });

        it('the spec-fix core branches from and targets the spec’s Base branch', () => {
            // The worktree follows the fix skill's local phase by reference, with one override: the
            // spec's own base branch wins over default-branch discovery, for the worktree and the PR.
            expect(core).toContain('${CLAUDE_PLUGIN_ROOT}/skills/fix/SKILL.md');
            expect(core).toContain('Phase 1');
            expect(core).toContain('origin/<spec base>');
            expect(core).toContain('--base <spec base>');
        });

        it('the spec-fix core creates the worktree before it checks the anchors', () => {
            // A spec whose Base branch is a feature branch has anchors the checkout the run starts
            // in does not: checked there, a valid spec stops wrongly. The worktree step comes
            // first, and the anchor check runs inside the worktree it created, at the spec's base.
            const worktree = core.indexOf('## Step 2 — Worktree');
            const anchors = core.indexOf('## Step 3 — Check the anchors before any edit');
            expect(worktree).toBeGreaterThan(-1);
            expect(anchors).toBeGreaterThan(worktree);
            expect(core.slice(anchors)).toContain('Inside the worktree');
        });

        it('the spec-fix core keeps the literal-executor discipline and hands follow-ups to pr-land', () => {
            for (const pin of [
                '**Follow, do not decide.**',
                '**Only the files a task owns.**',
                '**Paste code blocks as given.**',
                '**Order is fixed.**',
                '**Test output goes to files.**',
                "**Run the spec's commands as written.**",
                'heavy.sh',
                '**Never hardcode ids, never disable or skip a test, never `--no-verify`.**',
                '## Step 3 — Check the anchors before any edit',
                '## Step 4 — Each task, in order',
                '## Step 6 — Local review gate',
                '## Step 8 — Stop and ask',
                '## Step 9 — Done',
                'gh pr create',
                '/dt:pr-land',
                // Whitespace-tolerant: the clause wraps across lines in the skill's prose.
                'owned files only, failing test first, Step 5 and Step 6 before every push',
            ])
                expect(core.replace(/\s+/g, ' ')).toContain(pin);
        });
    });

    describe('the issue skill', () => {
        const skill = (): string => read(`${PLUGIN}/skills/issue/SKILL.md`);

        it("the issue skill names itself and reads through detect.sh and each tracker's fetch.sh", () => {
            const text = skill();
            expect(text.startsWith('---\nname: issue\n')).toBe(true);
            expect(text).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh');
            for (const tracker of ['github', 'linear', 'jira']) {
                expect(text).toContain(`\${CLAUDE_PLUGIN_ROOT}/trackers/${tracker}/fetch.sh`);
            }
            expect(text).toContain('exit 6');
            expect(text).toContain('ask the user once which tracker');
        });

        it('the issue skill always reads the comments, and the parent of a child issue', () => {
            const text = skill();
            expect(text).toContain('**Always read the comments.**');
            expect(text).toContain('**A subtask or child issue is not self-contained.**');
        });

        it('the issue skill stops on every non-zero exit and never guesses', () => {
            const text = skill();
            expect(text).toContain('Every non-zero exit is a STOP');
            expect(text).toContain("quote the script's stderr");
            expect(text).toContain("never guess the issue's contents");
        });

        it("the issue skill names each tracker's login on exit 4", () => {
            const text = skill();
            expect(text).toContain('gh auth login');
            expect(text).toContain('linear auth login');
            expect(text).toContain('acli jira auth login');
        });

        it("the issue skill comments through each tracker's comment.sh, idempotent by default", () => {
            const text = skill();
            for (const tracker of ['github', 'linear', 'jira']) {
                expect(text).toContain(`\${CLAUDE_PLUGIN_ROOT}/trackers/${tracker}/comment.sh`);
            }
            expect(text).toContain('## Comment');
            expect(text).toContain('--key');
            expect(text).toContain('posts at most once');
            expect(text).toContain('Exit 5 is never "not posted"');
        });

        it("fix's Jira After-the-PR comment goes through comment.sh, so a retried run cannot post it twice", () => {
            const readme = read(`${PLUGIN}/trackers/jira/README.md`);
            const after = readme.slice(readme.indexOf('**After the PR**'));
            expect(after).toContain('trackers/jira/comment.sh');
            expect(after).not.toContain('acli jira workitem comment create');
        });

        it("the issue skill searches through each tracker's search.sh, picked by detect.sh --target", () => {
            const text = skill();
            expect(text).toContain('## Search');
            expect(text).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh --target');
            for (const tracker of ['github', 'linear', 'jira']) {
                expect(text).toContain(`\${CLAUDE_PLUGIN_ROOT}/trackers/${tracker}/search.sh`);
            }
            expect(text).toContain('`[]` is "no issues" only on exit 0');
            expect(text).toContain('refuses a filter its tracker cannot express');
        });

        it('the issue skill does not steer the agent away from MCP servers or CLIs', () => {
            const text = skill();
            expect(text).not.toMatch(/MCP/i);
            expect(text).not.toMatch(/\b(do not|don't|never) use\b/i);
        });

        it("the issue skill's frontmatter carries only name and description", () => {
            const head = skill().split('\n---\n')[0] ?? '';
            const keys = head
                .split('\n')
                .filter((line) => /^[A-Za-z]/.test(line))
                .map((line) => line.split(':')[0]);
            expect(keys).toEqual(['name', 'description']);
        });

        it('site documents /dt:issue', () => {
            expect(read('site/guides/skills.mdx')).toContain('/dt:issue <issue>');
        });
    });

    it('github-review-fix runs baseline before it fans out the fix agents', () => {
        const skill = read(`${PLUGIN}/skills/github-review-fix/SKILL.md`);
        const baseline = skill.indexOf('pr-review-gate.sh" baseline');
        // The baseline must sit inside step 5, ahead of the `Agent` calls it precedes: without it
        // `ship` refuses ("no baseline for this run") and a literal reading of the skill dead-ends.
        expect(baseline).toBeGreaterThan(-1);
        expect(skill.indexOf('One `Agent` call')).toBeGreaterThan(baseline);
    });

    it('resolves every ${CLAUDE_PLUGIN_ROOT} path to a file the plugin ships', () => {
        for (const file of files()) {
            const text = readFileSync(file, 'utf8');
            for (const match of text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([A-Za-z0-9_./-]+)/g)) {
                const path = match[1]!;
                expect(existsSync(join(PLUGIN_DIR, path)), `${rel(file)}: ${path}`).toBe(true);
            }
        }
    });

    it("keeps this repository's fix rules in its overlay", () => {
        const overlay = read('.claude/dev-toolkit.md');
        expect(overlay).toContain('npm run build -w core');
        expect(overlay).toContain('sh HEAVY --exclusive');
        expect(overlay).toContain('npm run test:jobs -- --changed origin/main');
        expect(overlay).toContain('A failed lane is not rerun to find its cause');
        expect(read(`${PLUGIN}/skills/fix/practice.md`)).toContain('`<repo root>/.claude/dev-toolkit.md`');
        expect(existsSync(join(ROOT, '.claude', 'factory-fix.md'))).toBe(false);
    });

    // The footer is the session's or the user's to set: no skill hard-codes one executor's line.
    it('no dt skill hard-codes an executor PR footer', () => {
        for (const file of files()) {
            if (!file.endsWith('.md')) continue;
            const text = readFileSync(file, 'utf8');
            expect(text, rel(file)).not.toMatch(/Generated with \[/);
            expect(text, rel(file)).not.toContain('opencode.ai');
        }
    });
    it('fix Phase 5 runs the full gate before the commit and again after a merge that brought commits in', () => {
        const ship = read(`${PLUGIN}/skills/fix/SKILL.md`).split('## Phase 5 — Ship')[1]?.split('## Phase 6')[0] ?? '';
        const preflight = ship.split('Then:')[0] ?? '';
        expect(preflight).toContain("the repository's full gate");
        expect(preflight).toContain('from the overlay, else AGENTS.md / CLAUDE.md');
        expect(preflight).toContain('once, on the exact tree being committed');
        expect(ship.indexOf('full gate')).toBeLessThan(ship.indexOf('Commit with a message'));
        const merge = ship.split('3. Bring the branch up to date')[1]?.split('4. Push the branch')[0] ?? '';
        expect(merge).toContain('re-run the full gate');
    });

    // The rubric is data: changing a penalty, a cap, the duration threshold or a band edits
    // rubric.md only, so the skill carries none of its numbers.
    describe('evaluate-task', () => {
        const skill = (): string => read(`${PLUGIN}/skills/evaluate-task/SKILL.md`);
        const rubric = (): string => read(`${PLUGIN}/skills/evaluate-task/rubric.md`);

        it('ships the rubric beside the skill and reads it from there', () => {
            expect(skill()).toContain('${CLAUDE_PLUGIN_ROOT}/skills/evaluate-task/rubric.md');
            for (const row of ['B1', 'B2', 'B3', 'B4']) expect(rubric(), row).toMatch(new RegExp(`\\| ${row} \\|`));
            for (const band of ['1 — one-shot', '2 — clean, minor rework', '3 — delivered, costly to supervise']) {
                expect(rubric()).toContain(band);
            }
            expect(rubric()).toContain('4 — delivered, rework-heavy');
        });

        it('keeps every rubric number out of the skill', () => {
            const numbers = new Set([...rubric().matchAll(/\d+/g)].map((m) => Number(m[0])).filter((n) => n >= 10));
            expect(numbers.size).toBeGreaterThan(0);
            const text = skill();
            expect(text).not.toMatch(/[−-]\d/);
            for (const n of numbers) expect(text, String(n)).not.toMatch(new RegExp(`(?<![\\w.])${n}(?![\\w.])`));
        });

        it('is read-only, never scores an undelivered task, and never reads an unanswered count as zero', () => {
            const text = skill();
            expect(text).toContain('read-only');
            expect(text).toContain('`not-delivered`');
            expect(text).toContain('`excluded`');
            expect(text).toContain('`unmeasured`');
            expect(text).toContain('`provisional`');
        });

        it('reads a hosted task through the public CLI', () => {
            expect(skill()).toContain('bellows job investigate <id> --json');
        });

        it('site documents /dt:evaluate-task', () => {
            expect(read('site/guides/skills.mdx')).toContain('/dt:evaluate-task');
        });
    });
});
