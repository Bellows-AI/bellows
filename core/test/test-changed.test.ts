import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** The planner behind `npm run test:changed`; fixtures stand in for git, so nothing here spawns. */
interface Step {
    label: string;
    run?: string[];
    vitest?: string[];
}
interface PlanInput {
    base: string;
    changed: string[];
    added?: string[];
    spawn: string[];
    spawnInputs?: Record<string, string[]>;
    namedBy: (names: string[]) => string[];
    namedInSource: (names: string[]) => string[];
    importers: (files: string[]) => string[];
    coreImporters?: (files: string[]) => string[];
}
const SCRIPT = new URL('../../scripts/test-changed.mjs', import.meta.url).href;
interface DbPlanInput {
    changed: string[];
    dbTests: string[];
    namedByDb: (names: string[]) => string[];
    namedInSource: (names: string[]) => string[];
    importers: (files: string[]) => string[];
}
type DbPlan = { full: string[] } | { tests: string[] };
type Exec = (cmd: string, args: string[], options: { encoding: 'utf8' }) => string;
const { plan, planDb, gitGrep, reverseImports, selectionOf } = (await import(/* @vite-ignore */ SCRIPT)) as {
    selectionOf: (steps: Step[], changedCount: number, base: string) => { mode: string; reason: string };
    plan: (input: PlanInput) => Step[];
    planDb: (input: DbPlanInput) => DbPlan;
    gitGrep: (pathspecs: string[], names: string[], exec?: Exec, read?: (file: string) => string) => string[];
    reverseImports: (texts: Record<string, string>, options?: { valueOnly?: boolean }) => (files: string[]) => string[];
};

const SPAWN = ['driver/test/scripts-gate-shell.test.ts', 'server/test/local-origin-plan.test.ts'];
const NAMED: Record<string, string[]> = {
    'metrics.md': ['core/test/docs.terminology.test.ts', 'driver/test/k8s-docs.test.ts'],
    'gate-loop.sh': ['driver/test/scripts-gate-shell.test.ts'],
    'reader.sql': ['server/test/fixtures/reader.ts', 'server/test/job-store.test.ts'],
    'suspend-outage.ts': ['driver/test/loop-containment.test.ts'],
};
const WIDENED = 'widened to everything';
const none = () => [];
const run = (changed: string[], over: Partial<PlanInput> = {}): Step[] =>
    plan({
        base: 'abc123',
        changed,
        spawn: SPAWN,
        namedBy: (names) => names.flatMap((name) => NAMED[name] ?? []),
        namedInSource: none,
        importers: none,
        ...over,
    });
const vitestArgs = (steps: Step[]) => steps.flatMap((step) => (step.vitest ? [step.vitest] : []));
const projects = (args: string[]) => args.flatMap((arg, at) => (args[at - 1] === '--project' ? [arg] : []));

describe('test:changed plan', () => {
    it('follows the import graph across every project, and only the source scanners beside it, for a driver module', () => {
        const steps = run(['driver/src/loop.ts']);
        expect(steps.some((step) => step.run)).toBe(false);
        expect(vitestArgs(steps)[0]).toEqual([
            'run',
            '--changed',
            'abc123',
            '--passWithNoTests',
            ...['core', 'server', 'web', 'driver', 'cli', 'dom', 'spawn'].flatMap((name) => ['--project', name]),
        ]);
        expect(vitestArgs(steps)[1]).toEqual([
            'run',
            'core/test/blast-radius.test.ts',
            'core/test/polling-authority.test.ts',
            'driver/test/k8s/pod-spec.test.ts',
            'driver/test/loop-fence.test.ts',
        ]);
        expect(steps).toHaveLength(2);
    });

    it('selects the tree-scanning selector test for a changed server module', () => {
        const steps = run(['server/src/db/jobs/job-store-claim.ts']);
        expect(vitestArgs(steps).at(-1)).toContain('core/test/test-changed.test.ts');
    });

    it('selects the tree-scanning selector test for a changed DB fixture module', () => {
        // `server/test-db` is outside every `<pkg>/test/` tree and nothing names a fixture, so it widens to every project,
        // the core project (and with it that test) included.
        const steps = run(['server/test-db/fixtures-jobs.ts']);
        expect(steps.at(-1)?.label).toContain(WIDENED);
        expect(projects(steps.at(-1)?.vitest ?? [])).toContain('core');
    });

    it('runs only the suites that name a changed doc, for a docs-only branch', () => {
        const steps = run(['docs/metrics.md']);
        expect(vitestArgs(steps).at(-1)).toEqual([
            'run',
            'core/test/docs.terminology.test.ts',
            'driver/test/k8s-docs.test.ts',
        ]);
        expect(steps).toHaveLength(2);
    });

    it('runs the site-docs suite, and does not widen, for a user-docs page', () => {
        const steps = run(['site/guides/connections.mdx']);
        expect(steps.some((step) => step.label.startsWith('widened to everything'))).toBe(false);
        expect(vitestArgs(steps).at(-1)).toEqual(['run', 'server/test/site-docs.test.ts']);
        expect(steps).toHaveLength(2);
    });

    it('adds the suites that name a user-docs page beside the site-docs suite', () => {
        const steps = run(['site/self-host/kubernetes.mdx'], {
            namedBy: (names) => (names.includes('kubernetes.mdx') ? ['driver/test/k8s-docs.test.ts'] : []),
        });
        expect(vitestArgs(steps).at(-1)).toEqual([
            'run',
            'driver/test/k8s-docs.test.ts',
            'server/test/site-docs.test.ts',
        ]);
    });

    it('keeps a user-docs page from widening a branch that also changes a server source', () => {
        const steps = run(['site/guides/connections.mdx', 'server/src/routes/auth.ts']);
        expect(steps.some((step) => step.label.startsWith('widened to everything'))).toBe(false);
        expect(vitestArgs(steps).at(-1)).toEqual([
            'run',
            'core/test/blast-radius.test.ts',
            'core/test/polling-authority.test.ts',
            'core/test/test-changed.db-reach.test.ts',
            'core/test/test-changed.test.ts',
            'server/test/area-harness.test.ts',
            'server/test/area-reach.offline.test.ts',
            'server/test/import-boundaries.test.ts',
            'server/test/site-docs.test.ts',
        ]);
    });

    it('still runs everything for the docs README, a shared name', () => {
        const steps = run(['site/README.md']);
        expect(steps.at(-1)?.label.startsWith('widened to everything')).toBe(true);
        expect(steps.at(-1)?.label).toContain('site/README.md: shared by every package');
    });

    it('builds core and runs every server and web suite, spawn ones included, when core/src changed', () => {
        const steps = run(['core/src/metrics.ts']);
        expect(steps[0]?.run).toEqual(['npm', 'run', 'build', '-w', 'core']);
        expect(projects(steps[1]?.vitest ?? [])).toEqual(['server', 'web', 'dom']);
        expect(vitestArgs(steps)).toContainEqual(['run', 'server/test/local-origin-plan.test.ts']);
        const graph = vitestArgs(steps).find((args) => args.includes('--changed')) ?? [];
        expect(projects(graph)).not.toContain('server');
        expect(projects(graph)).toContain('spawn');
    });

    it('maps a changed script by the generic path-read rule: tests that name it', () => {
        const steps = run(['driver/src/scripts/gate-loop.sh']);
        expect(vitestArgs(steps).at(-1)).toEqual(['run', 'driver/test/scripts-gate-shell.test.ts']);
        expect(steps.some((step) => step.label.startsWith('widened'))).toBe(false);
    });

    it('routes a test helper that reads a changed file through vitest related', () => {
        const steps = run(['server/migrations/reader.sql']);
        expect(vitestArgs(steps).at(-2)).toEqual(['run', 'server/test/job-store.test.ts']);
        expect(vitestArgs(steps).at(-1)).toEqual(['related', '--run', 'server/test/fixtures/reader.ts']);
    });

    it('reaches the suites that import the loader of a changed script body', () => {
        const importers = reverseImports({
            'driver/src/container-scripts.ts': '',
            'driver/src/gate.ts': "import { gateShellScript } from './container-scripts.js';",
            'driver/test/scripts-gate-shell.test.ts': "import { gateShellScript } from '../src/container-scripts.js';",
        });
        const steps = run(['driver/src/scripts/gate-shell.sh'], {
            importers,
            namedInSource: (names) => (names.includes('gate-shell.sh') ? ['driver/src/container-scripts.ts'] : []),
        });
        expect(vitestArgs(steps).flat()).toContain('driver/test/scripts-gate-shell.test.ts');
        expect(steps.some((step) => step.label.startsWith('widened'))).toBe(false);
    });

    it('follows a changed source, through any depth of imports, into a fixture the suites launch by path', () => {
        const importers = reverseImports({
            'driver/src/loop-run.ts': '',
            'driver/src/loop.ts': "import { run } from './loop-run.js';",
            'driver/test/fixtures/suspend-outage.ts': "import { loop } from '../../src/loop.js';",
            'driver/test/loop.test.ts': "import { loop } from '../src/loop.js';",
        });
        expect(importers(['driver/src/loop-run.ts']).sort()).toEqual([
            'driver/src/loop.ts',
            'driver/test/fixtures/suspend-outage.ts',
            'driver/test/loop.test.ts',
        ]);
        const steps = run(['driver/src/loop-run.ts'], { importers });
        expect(vitestArgs(steps).at(-1)).toContain('driver/test/loop-containment.test.ts');
    });

    it('finds the suite that launches a changed test fixture by path, and rescans the test projects', () => {
        const steps = run(['driver/test/fixtures/suspend-outage.ts']);
        expect(vitestArgs(steps).at(-1)).toEqual([
            'run',
            'core/test/blast-radius.test.ts',
            'core/test/vitest-projects.test.ts',
            'driver/test/loop-containment.test.ts',
        ]);
    });

    describe('fails open', () => {
        it('runs everything, and says why, for a path nothing maps', () => {
            const steps = run(['charts/factory/templates/unknown-thing.yaml']);
            expect(vitestArgs(steps)).toEqual([
                [
                    'run',
                    ...['core', 'server', 'web', 'driver', 'cli', 'dom', 'spawn'].flatMap((name) => [
                        '--project',
                        name,
                    ]),
                ],
            ]);
            expect(steps.at(-1)?.label).toContain('widened to everything');
            expect(steps.at(-1)?.label).toContain('charts/factory/templates/unknown-thing.yaml');
        });

        it('runs everything for a file every package builds from, though a test names it', () => {
            const steps = run(['Makefile'], { namedBy: () => ['driver/test/executor-images.test.ts'] });
            expect(steps.at(-1)?.label).toContain('shared by every package');
            expect(vitestArgs(steps)).toHaveLength(1);
        });

        it('widens a package whose source file was added or removed, for the scans that list it', () => {
            const steps = run(['driver/src/unmapped-worker.ts'], { added: ['driver/src/unmapped-worker.ts'] });
            const widened = steps.find((step) => step.label.startsWith('widened'));
            expect(widened?.label).toContain('added or removed');
            expect(projects(widened?.vitest ?? [])).toEqual(['driver']);
            expect(vitestArgs(steps)).toContainEqual(['run', 'driver/test/scripts-gate-shell.test.ts']);
        });

        it('still selects the budget test, which no package run contains, when the added file widens the package', () => {
            const steps = run(['web/src/panels/NewPanel.tsx'], { added: ['web/src/panels/NewPanel.tsx'] });
            expect(steps.some((step) => step.label.startsWith('widened'))).toBe(true);
            expect(vitestArgs(steps).flat()).toContain('core/test/blast-radius.test.ts');
        });
    });

    it('reaches a suite that reads a changed TypeScript source by path, with no import', () => {
        const steps = run(['server/src/routes/jobs/job-limits.ts'], {
            namedBy: (names) => (names.includes('job-limits.ts') ? ['driver/test/board.test.ts'] : []),
        });
        expect(vitestArgs(steps).at(-1)).toContain('driver/test/board.test.ts');
    });

    it('plans only the graph step for an empty change', () => {
        expect(vitestArgs(run([]))).toHaveLength(1);
    });
});

describe('a changed core module selects the consumers of its entry', () => {
    const tree = {
        'core/src/entries/batch.ts': `export * from '../batch-plan.js';`,
        'core/src/entries/contract.ts': `export * from '../roles.js';`,
        'core/src/batch-plan.ts': 'export const plan = 1;',
        'core/src/roles.ts': 'export const ADMIN_ROLE = 1;',
        'core/src/orphan.ts': 'export const orphan = 1;',
        'web/src/batch-panel.ts': `import { plan } from '@factory-ai/core/batch';`,
        'web/src/roles-panel.ts': `import { ADMIN_ROLE } from '@factory-ai/core/contract';`,
        'web/src/types-only.ts': `import type { plan } from '@factory-ai/core/batch';`,
        'web/test/batch-panel.test.tsx': `import '../src/batch-panel.js';`,
        'web/test/roles-panel.test.tsx': `import '../src/roles-panel.js';`,
        'web/test/types-only.test.tsx': `import '../src/types-only.js';`,
        'server/test/batch.test.ts': `import { plan } from '@factory-ai/core/batch';`,
        'server/test/roles.test.ts': `import { ADMIN_ROLE } from '@factory-ai/core/contract';`,
    };
    const planFor = (changed: string[]) =>
        run(changed, {
            importers: reverseImports(tree),
            coreImporters: reverseImports(tree, { valueOnly: true }),
        });
    const selected = (steps: Step[]) => vitestArgs(steps).flat();

    it('resolves a core entry specifier to the entry file, and follows the entry to its modules', () => {
        const importers = reverseImports(tree);
        expect(importers(['core/src/entries/batch.ts']).sort()).toEqual([
            'server/test/batch.test.ts',
            'web/src/batch-panel.ts',
            'web/src/types-only.ts',
            'web/test/batch-panel.test.tsx',
            'web/test/types-only.test.tsx',
        ]);
        expect(importers(['core/src/batch-plan.ts'])).toContain('web/src/batch-panel.ts');
    });

    it('runs only the importers of the batch entry for a batch-only module, never widening a package', () => {
        const steps = planFor(['core/src/batch-plan.ts']);
        expect(steps[0]?.run).toEqual(['npm', 'run', 'build', '-w', 'core']);
        expect(steps.some((step) => step.label.startsWith('core changed') || step.label.startsWith('widened'))).toBe(
            false
        );
        const paths = selected(steps);
        expect(paths).toContain('server/test/batch.test.ts');
        expect(paths).toContain('web/test/batch-panel.test.tsx');
        expect(paths).not.toContain('web/test/roles-panel.test.tsx');
        expect(paths).not.toContain('server/test/roles.test.ts');
        // A type-only importer never loads the module under test, so it does not run.
        expect(paths).not.toContain('web/test/types-only.test.tsx');
        const graph = vitestArgs(steps).find((args) => args.includes('--changed')) ?? [];
        expect(projects(graph)).toEqual(expect.arrayContaining(['server', 'web', 'dom']));
    });

    it('selects the consumers of the entry that exports the changed file, and no other entry', () => {
        const paths = selected(planFor(['core/src/roles.ts']));
        expect(paths).toContain('server/test/roles.test.ts');
        expect(paths).toContain('web/test/roles-panel.test.tsx');
        expect(paths).not.toContain('server/test/batch.test.ts');
    });

    it('fails open: a core file that no entry reaches widens to every consumer', () => {
        const steps = planFor(['core/src/orphan.ts']);
        const widened = steps.find((step) => step.label.startsWith('core changed'));
        expect(projects(widened?.vitest ?? [])).toEqual(['server', 'web', 'dom']);
        expect(widened?.label).toContain('core/src/orphan.ts: in no core entry');
    });

    it('fails open for a core file that is not TypeScript', () => {
        const steps = planFor(['core/src/data.json']);
        expect(steps.some((step) => step.label.startsWith(WIDENED))).toBe(true);
    });

    it('selects the DB suites that import the entry, not the whole DB suite, for a batch-only module', () => {
        const dbTree = {
            ...tree,
            'server/test-db/batch-store.test.ts': `import { plan } from '@factory-ai/core/batch';`,
        };
        const result = planDb({
            changed: ['core/src/batch-plan.ts'],
            dbTests: ['server/test-db/batch-store.test.ts', 'server/test-db/other.test.ts'],
            namedByDb: none,
            namedInSource: none,
            importers: reverseImports(dbTree, { valueOnly: true }),
        });
        expect(result).toEqual({ tests: ['server/test-db/batch-store.test.ts'] });
    });

    it('runs the whole DB suite for a core file that no entry reaches', () => {
        const result = planDb({
            changed: ['core/src/orphan.ts'],
            dbTests: ['server/test-db/batch-store.test.ts'],
            namedByDb: none,
            namedInSource: none,
            importers: reverseImports(tree, { valueOnly: true }),
        });
        expect(result).toHaveProperty('full');
    });
});

describe('test:db changed plan', () => {
    const DB_TESTS = [
        'server/test-db/commerce-store.test.ts',
        'server/test-db/job-store.test.ts',
        'server/test-db/run-lock.test.ts',
        'server/test-db/seed-cli.test.ts',
    ];
    const runDb = (changed: string[], over: Partial<DbPlanInput> = {}): DbPlan =>
        planDb({ changed, dbTests: DB_TESTS, namedByDb: none, namedInSource: none, importers: none, ...over });

    it('runs the whole DB suite for a migration', () => {
        const result = runDb(['server/migrations/170_x.sql']);
        expect('full' in result && result.full.join(' ')).toContain('server/migrations/170_x.sql');
    });

    it.each([
        'server/test-db/global-setup.ts',
        'server/test-db/setup-worker.ts',
        'server/test-db/workers.ts',
        'server/test-db/harness.ts',
        'server/test-db/database-names.ts',
        'server/test-db/database-guard.ts',
        'server/test-db/run-databases.ts',
        'server/test-db/run-lock.ts',
        'vitest.db.config.ts',
    ])('runs the whole DB suite for the harness and the global setup: %s', (file) => {
        expect(runDb([file])).toHaveProperty('full');
    });

    it('runs the whole DB suite when core/src changed', () => {
        expect(runDb(['core/src/metrics.ts'])).toHaveProperty('full');
    });

    it('runs the whole DB suite for a file every package builds from', () => {
        expect(runDb(['package.json'])).toHaveProperty('full');
    });

    it('selects the suites that import a changed store module, through any depth', () => {
        const importers = reverseImports({
            'server/src/db/commerce-store.ts': '',
            'server/src/db/x.ts': "import { store } from './commerce-store.js';",
            'server/test-db/commerce-store.test.ts': "import { x } from '../src/db/x.js';",
        });
        expect(runDb(['server/src/db/commerce-store.ts'], { importers })).toEqual({
            tests: ['server/test-db/commerce-store.test.ts'],
        });
    });

    it('selects the harness importers, not the full suite, for a module the harness imports', () => {
        const reached = ['server/test-db/commerce-store.test.ts', 'server/test-db/job-store.test.ts'];
        const result = runDb(['server/src/db/pool.ts'], {
            dbTests: [...reached, 'server/test-db/run-lock.test.ts'],
            importers: (files) =>
                files.includes('server/src/db/pool.ts') ? ['server/test-db/harness.ts', ...reached] : [],
        });
        expect(result).toEqual({ tests: reached });
    });

    it('selects a changed DB test itself', () => {
        expect(runDb(['server/test-db/job-store.test.ts'])).toEqual({ tests: ['server/test-db/job-store.test.ts'] });
    });

    it('selects a suite that launches a changed source by path', () => {
        const result = runDb(['server/src/seed/x.ts'], {
            importers: (files) => (files.includes('server/src/seed/x.ts') ? ['server/src/seed/cli.ts'] : []),
            namedByDb: (names) =>
                names.includes('cli.ts') && names.includes('x.ts') ? ['server/test-db/seed-cli.test.ts'] : [],
        });
        expect(result).toEqual({ tests: ['server/test-db/seed-cli.test.ts'] });
    });

    it('selects nothing for a web-only change', () => {
        expect(runDb(['web/src/panels/Foo.tsx'])).toEqual({ tests: [] });
    });

    it('selects nothing for a doc no DB suite names', () => {
        expect(runDb(['docs/metrics.md'])).toEqual({ tests: [] });
    });

    it('runs the whole DB suite for a path nothing names, as unit mode does', () => {
        const result = runDb(['docker/x/unknown.conf']);
        expect('full' in result && result.full.join(' ')).toContain('docker/x/unknown.conf');
        expect(run(['docker/x/unknown.conf']).at(-1)?.label).toContain('widened to everything');
    });

    it('runs the whole DB suite for a workflow file: only unit suites read it, and none is in a DB project', () => {
        expect(runDb(['.github/workflows/ci.yml'])).toHaveProperty('full');
    });

    it('does not run the whole DB suite for a path a DB suite names', () => {
        const result = runDb(['server/src/seed/data.json'], {
            namedByDb: (names) => (names.includes('data.json') ? ['server/test-db/seed-cli.test.ts'] : []),
        });
        expect(result).toEqual({ tests: ['server/test-db/seed-cli.test.ts'] });
    });

    it('selects the suites that import a test-db helper naming a changed file', () => {
        const result = runDb(['server/src/seed/data.json'], {
            namedByDb: (names) => (names.includes('data.json') ? ['server/test-db/fixtures.ts'] : []),
            importers: (files) =>
                files.includes('server/test-db/fixtures.ts') ? ['server/test-db/job-store.test.ts'] : [],
        });
        expect(result).toEqual({ tests: ['server/test-db/job-store.test.ts'] });
    });

    it('selects the suites that import a source loading a changed file', () => {
        const result = runDb(['server/src/skills/catalog.yaml'], {
            namedInSource: (names) => (names.includes('catalog.yaml') ? ['server/src/skill-catalog.ts'] : []),
            importers: (files) =>
                files.includes('server/src/skill-catalog.ts') ? ['server/test-db/commerce-store.test.ts'] : [],
        });
        expect(result).toEqual({ tests: ['server/test-db/commerce-store.test.ts'] });
    });
});

describe('gitGrep', () => {
    const failing =
        (status: number): Exec =>
        () => {
            throw Object.assign(new Error(`git grep exited ${status}`), { status });
        };

    it('lists the matching files', () => {
        const exec: Exec = () => 'server/test-db/a.test.ts\nserver/test-db/b.test.ts\n';
        expect(gitGrep(['server/test-db/*'], ['a.ts'], exec)).toEqual([
            'server/test-db/a.test.ts',
            'server/test-db/b.test.ts',
        ]);
    });

    it('drops a file that names the file only in a comment, and keeps one that cannot be read', () => {
        const exec: Exec = () => 'a/code.ts\na/comment.ts\na/block.ts\na/trail.ts\na/gone.ts\n';
        const texts: Record<string, string> = {
            'a/code.ts': "// see x.ts\nimport './x.js'; const p = 'x.ts';",
            'a/comment.ts': '// Copied from `x.ts` rather than imported\nconst y = 1;',
            'a/trail.ts': 'foo(); // x.ts',
            'a/block.ts': '/**\n * x.ts is read elsewhere\n */\nconst y = 1;',
        };
        const read = (file: string) => {
            const text = texts[file];
            if (text === undefined) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
            return text;
        };
        expect(gitGrep(['a/*'], ['x.ts'], exec, read)).toEqual(['a/code.ts', 'a/trail.ts', 'a/gone.ts']);
    });

    it('returns [] when git grep exits 1', () => {
        expect(gitGrep(['server/test-db/*'], ['a.ts'], failing(1))).toEqual([]);
    });

    it('throws when git grep fails otherwise (status 128)', () => {
        expect(() => gitGrep(['server/test-db/*'], ['a.ts'], failing(128))).toThrow(/exited 128/);
    });
});

describe('what the gate records of its selection', () => {
    it('says `all` and why when the plan widened to everything', () => {
        const steps = run(['vitest.config.ts']);
        expect(selectionOf(steps, 1, 'abc123')).toEqual({
            mode: 'all',
            reason: expect.stringContaining('vitest.config.ts'),
        });
        expect(selectionOf(steps, 1, 'abc123').reason).not.toMatch(/^widened to everything/);
    });

    it('says `changed` with the count and base, naming a widened package', () => {
        const narrow = selectionOf(run(['core/test/a.test.ts']), 1, 'abc123');
        expect(narrow).toEqual({ mode: 'changed', reason: '1 changed file(s) since abc123' });
        const core = selectionOf(run(['core/src/a.ts']), 2, 'abc123');
        expect(core.mode).toBe('changed');
        expect(core.reason).toContain('core changed');
    });
});

describe('what a changed web panel selects over the real tree', () => {
    const ROOT = new URL('../../', import.meta.url).pathname;
    const texts = Object.fromEntries(
        readdirSync(`${ROOT}web`, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
            .map((entry) => `${entry.parentPath}/${entry.name}`.slice(ROOT.length))
            .filter((file) => /^web\/(src|test)\//.test(file))
            .map((file) => [file, readFileSync(`${ROOT}${file}`, 'utf8')])
    );
    const domSuites = Object.keys(texts).filter((file) => file.endsWith('.dom.test.tsx'));

    it('selects the DOM suites of the pages rendering the panel, and no other', () => {
        const selected = reverseImports(texts)(['web/src/components/JiraConnectionDialog.tsx']).filter((file) =>
            file.endsWith('.dom.test.tsx')
        );
        // The suites mounting the page that renders it, and the suites that mount the whole app.
        expect(selected.sort()).toEqual([
            'web/test/auth.dom.test.tsx',
            'web/test/integrations-catalog.dom.test.tsx',
            'web/test/integrations-overview.dom.test.tsx',
            'web/test/integrations-state-matrix.dom.test.tsx',
            'web/test/navigation.dom.test.tsx',
            'web/test/onboarding-steps.dom.test.tsx',
        ]);
        expect(domSuites.length).toBeGreaterThan(selected.length);
    });
});

describe('test:changed plan with the spawn-inputs manifest', () => {
    const GATE = 'driver/test/scripts-gate-shell.test.ts';
    const LOCAL = 'server/test/local-origin-plan.test.ts';
    const MANIFEST = { [GATE]: ['driver/src/scripts/gate-loop.sh'], [LOCAL]: ['scripts/local-origin-plan.mjs'] };
    const manifestRun = (changed: string[], over: Partial<PlanInput> = {}): Step[] =>
        run(changed, { spawnInputs: MANIFEST, ...over });
    const mentions = (steps: Step[], suite: string) => vitestArgs(steps).some((args) => args.includes(suite));
    const graphStep = (steps: Step[]) => vitestArgs(steps).find((args) => args.includes('--changed')) ?? [];

    it('leaves the spawn project and every manifest suite out of the graph step for an unrelated change', () => {
        const steps = manifestRun(['server/src/routes/env.ts']);
        expect(projects(graphStep(steps))).not.toContain('spawn');
        for (const suite of Object.keys(MANIFEST)) expect(mentions(steps, suite)).toBe(false);
    });

    // The suite scans every tracked file for ticket keys, so a key can arrive with any changed path.
    it.each(['server/src/routes/env.ts', 'docs/metrics.md'])(
        'selects the tree-wide ticket-key scan for %s, from the real manifest',
        (file) => {
            const manifestUrl = new URL('../../vitest.spawn-inputs.json', import.meta.url);
            const real = JSON.parse(readFileSync(manifestUrl, 'utf8')) as Record<string, string[]>;
            const steps = run([file], { spawnInputs: real, spawn: Object.keys(real), namedBy: () => [] });
            expect(mentions(steps, 'core/test/no-ticket-keys.test.ts')).toBe(true);
        }
    );

    it('excludes manifest suites from the graph step when a spawn suite is not in the manifest', () => {
        const steps = manifestRun(['server/src/routes/env.ts'], { spawn: [...SPAWN, 'cli/test/package.test.ts'] });
        expect(projects(graphStep(steps))).toContain('spawn');
        const args = graphStep(steps);
        for (const suite of Object.keys(MANIFEST)) expect(args.join(' ')).toContain(`--exclude ${suite}`);
    });

    it('runs exactly the suites that declare a changed input', () => {
        const steps = manifestRun(['driver/src/scripts/gate-loop.sh'], { namedBy: () => [GATE, LOCAL] });
        expect(vitestArgs(steps).at(-1)).toEqual(['run', GATE]);
        expect(mentions(steps, LOCAL)).toBe(false);
    });

    it('selects a suite for a file under a declared directory or glob', () => {
        const manifest = { [GATE]: ['driver/test/fixtures/'], [LOCAL]: ['scripts/*.mjs'] };
        const dir = manifestRun(['driver/test/fixtures/a/b.txt'], {
            spawnInputs: manifest,
            namedBy: () => ['core/test/x.test.ts'],
        });
        expect(vitestArgs(dir)).toContainEqual(['run', GATE]);
        expect(mentions(dir, LOCAL)).toBe(false);
        const glob = manifestRun(['scripts/other.mjs'], {
            spawnInputs: manifest,
            namedBy: () => ['core/test/x.test.ts'],
        });
        expect(vitestArgs(glob)).toContainEqual(['run', LOCAL]);
        expect(mentions(glob, GATE)).toBe(false);
    });

    it('runs a manifest suite that changed itself', () => {
        const steps = manifestRun([GATE]);
        expect(vitestArgs(steps)).toContainEqual(['run', GATE]);
        expect(mentions(steps, LOCAL)).toBe(false);
    });

    it('does not drag the spawn suites of a widened package', () => {
        const steps = manifestRun(['driver/src/unmapped-worker.ts'], { added: ['driver/src/unmapped-worker.ts'] });
        expect(steps.some((step) => step.label.startsWith('widened'))).toBe(true);
        expect(mentions(steps, GATE)).toBe(false);
    });

    it('does not put a suite that names a changed file by path in the by-path step unless it declares it', () => {
        const steps = manifestRun(['docs/metrics.md'], { namedBy: () => [GATE, 'core/test/docs.terminology.test.ts'] });
        expect(mentions(steps, GATE)).toBe(false);
        expect(vitestArgs(steps).at(-1)).toContain('core/test/docs.terminology.test.ts');
    });

    it('excludes manifest suites from the vitest related helper step', () => {
        const steps = manifestRun(['server/migrations/reader.sql']);
        const related = vitestArgs(steps).find((args) => args[0] === 'related') ?? [];
        expect(related).toContain('server/test/fixtures/reader.ts');
        for (const suite of Object.keys(MANIFEST)) expect(related.join(' ')).toContain(`--exclude ${suite}`);
    });

    it('adds the manifest pin test beside the project pin for a changed spawn suite or manifest', () => {
        for (const file of [GATE, 'vitest.spawn-inputs.json']) {
            expect(vitestArgs(manifestRun([file])).flat()).toContain('core/test/spawn-inputs.test.ts');
        }
        expect(vitestArgs(manifestRun(['driver/test/loop.test.ts'])).flat()).not.toContain(
            'core/test/spawn-inputs.test.ts'
        );
    });

    it('does not widen a changed file that only the manifest declares', () => {
        const steps = manifestRun(['scripts/local-origin-plan.mjs'], { namedBy: none });
        expect(steps.some((step) => step.label.startsWith(WIDENED))).toBe(false);
        expect(vitestArgs(steps).at(-1)).toEqual(['run', LOCAL]);
    });

    it('selects the suites declaring a directory, glob or core entry, and still widens a file nothing else names', () => {
        const manifest = { [GATE]: ['scripts/'], [LOCAL]: ['core/src/'] };
        const stray = manifestRun(['scripts/lanes/x.sh'], { spawnInputs: manifest });
        expect(stray.at(-1)?.label).toContain(WIDENED);
        expect(vitestArgs(stray).flat()).not.toContain(GATE);
        const core = manifestRun(['core/src/batch-plan.ts'], { spawnInputs: manifest });
        expect(vitestArgs(core)).toContainEqual(['run', LOCAL]);
        expect(vitestArgs(core).flat()).not.toContain(GATE);
    });

    it('adds the manifest pin test whenever a manifest suite is reached', () => {
        expect(vitestArgs(manifestRun(['driver/src/scripts/gate-loop.sh'])).flat()).toContain(
            'core/test/spawn-inputs.test.ts'
        );
    });

    it('still runs everything for a shared file', () => {
        expect(manifestRun(['package.json']).at(-1)?.label).toContain('shared by every package');
    });
});

describe('value-only import edges', () => {
    const texts = {
        'server/src/db/slice.ts': '',
        'server/src/db/typed.ts': "import type { Slice } from './slice.js';",
        'server/src/db/inline-typed.ts': "import { type Slice } from './slice.js';",
        'server/src/db/valued.ts': "import { slice } from './slice.js';",
        'server/src/db/mixed.ts': "import { type Slice, slice } from './slice.js';",
        'server/src/db/lazy.ts': "export const load = () => import('./slice.js');",
        'server/test-db/typed.test.ts': "import { t } from '../src/db/typed.js';",
        'server/test-db/valued.test.ts': "import { v } from '../src/db/valued.js';",
    };

    it('keeps every edge by default, type-only ones included', () => {
        expect(reverseImports(texts)(['server/src/db/slice.ts']).sort()).toEqual([
            'server/src/db/inline-typed.ts',
            'server/src/db/lazy.ts',
            'server/src/db/mixed.ts',
            'server/src/db/typed.ts',
            'server/src/db/valued.ts',
            'server/test-db/typed.test.ts',
            'server/test-db/valued.test.ts',
        ]);
    });

    it('drops only `import type` edges when asked: an import of inline type names alone still loads the module', () => {
        expect(reverseImports(texts, { valueOnly: true })(['server/src/db/slice.ts']).sort()).toEqual([
            'server/src/db/inline-typed.ts',
            'server/src/db/lazy.ts',
            'server/src/db/mixed.ts',
            'server/src/db/valued.ts',
            'server/test-db/valued.test.ts',
        ]);
    });

    it('selects a DB suite through a value import of a changed store module but not through a type import', () => {
        const dbTests = ['server/test-db/typed.test.ts', 'server/test-db/valued.test.ts'];
        const importers = reverseImports(texts, { valueOnly: true });
        expect(
            planDb({
                changed: ['server/src/db/slice.ts'],
                dbTests,
                namedByDb: () => [],
                namedInSource: () => [],
                importers,
            })
        ).toEqual({
            tests: ['server/test-db/valued.test.ts'],
        });
    });
});

describe('what the job store slices keep out of a DB suite that does not call them', () => {
    const ROOT = new URL('../../', import.meta.url).pathname;
    const readTree = (dir: string): [string, string][] =>
        readdirSync(`${ROOT}${dir}`)
            .filter((name) => name.endsWith('.ts'))
            .map((name) => [`${dir}/${name}`, readFileSync(`${ROOT}${dir}/${name}`, 'utf8')]);
    const texts = Object.fromEntries([
        ...readTree('server/src/db/jobs'),
        ...readTree('server/src/db'),
        ...readTree('server/test-db'),
    ]);
    it('lets no slice module or domain fixture value-reach the composed store', () => {
        const composed = 'server/src/db/jobs/job-store.ts';
        const importers = reverseImports(texts, { valueOnly: true })([composed]);
        expect(importers.filter((file) => /job-store-[\w-]+\.ts$|fixtures-[\w-]+\.ts$/.test(file))).toEqual([]);
    });

    it('builds the context without value-importing a slice', () => {
        const context = 'server/src/db/jobs/job-store-context.ts';
        const reach = reverseImports(texts, { valueOnly: true });
        const slices = Object.keys(texts).filter((file) =>
            /job-store-(?!context|rows|sql-fragments|staged)[\w-]+\.ts$/.test(file)
        );
        expect(slices.filter((slice) => reach([slice]).includes(context))).toEqual([]);
    });
});
