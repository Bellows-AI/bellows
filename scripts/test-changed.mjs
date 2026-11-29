#!/usr/bin/env node
// `npm run test:changed [<base>]` — the tests a branch can reach, not the whole suite.
// `--db` plans the `server/test-db` suites instead, as one `npm run test:db` run.
//
// Vitest's `--changed` follows imports only. This adds the two couplings it cannot see: `server`
// and `web` import `@factory-ai/core` from `core/dist`, and tests read docs, shell scripts,
// migrations, charts and skills by path. CI runs it on a pull request; pushes to main, the merge queue, the nightly
// schedule and a release run the full `npm test` and `npm run test:db`.
import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { writeSection } from './gate-report.mjs';
import { inputMatches, stripComments } from './spawn-inputs.mjs';
import { coreEntryOf, importEdges, isCoreEntry, relativeCandidates } from './import-edges.mjs';

const DEFAULT_BASE = 'origin/main';
/** The label prefix of the plan step that runs every project. */
const WIDENED_TO_ALL = 'widened to everything';
const PROJECTS = ['core', 'server', 'web', 'driver', 'cli', 'dom', 'spawn'];
const SPAWN_PROJECT = 'spawn';
/** The spawn-inputs manifest, and the test that pins it against the tree. */
const SPAWN_INPUTS_FILE = 'vitest.spawn-inputs.json';
const SPAWN_INPUTS_TEST = 'core/test/spawn-inputs.test.ts';
// Packages whose in-process suites import `@factory-ai/core/<entry>` from `core/dist`. A core file that no entry
// reaches cannot be narrowed to its importers: it widens to all of them.
const CORE_CONSUMERS = ['server', 'web', 'dom'];
const CORE_SRC = 'core/src/';
const UNIT_TEST = /^(core|server|web|driver|cli)\/test\/.*\.test\.tsx?$/;
const TEST_TREE = /^(core|server|web|driver|cli)\/test\//;
// Names too common for a source to be said to load them, and files every package builds from or
// runs under: a change to one is not narrowed, it runs everything.
const SHARED_NAME = /^(package(-lock)?\.json|tsconfig[\w.]*\.json|Makefile|VERSION|README\.md|Dockerfile[\w.]*|index\.[a-z]+)$/;
const GRAPH_FILE = /\.(ts|tsx|mts|cts)$/;
const SRC_MODULE = /^(core|server|web|driver|cli)\/src\/.*\.tsx?$/;
// Suites that read a whole source tree (`readdirSync`, a recursive read) and import nothing from it,
// so neither the import graph nor a grep reaches them when a module there changes.
const POLLING = 'core/test/polling-authority.test.ts';
// Walks all five packages' trees for the reach ceiling and the area cycles: any source module moves it.
const BLAST_RADIUS = 'core/test/blast-radius.test.ts';
// Reads the job store tree (`readdirSync`) to pin which modules a slice reaches.
const TEST_CHANGED = 'core/test/test-changed.test.ts';
// Walks the whole server tree to pin what a job store slice change selects.
const DB_REACH = 'core/test/test-changed.db-reach.test.ts';
const SOURCE_SCANNERS = {
    core: ['core/test/core-index.test.ts', POLLING, BLAST_RADIUS],
    server: [
        POLLING,
        BLAST_RADIUS,
        'server/test/import-boundaries.test.ts',
        'server/test/area-harness.test.ts',
        'server/test/area-reach.offline.test.ts',
        TEST_CHANGED,
        DB_REACH,
    ],
    driver: [POLLING, BLAST_RADIUS, 'driver/test/loop-fence.test.ts', 'driver/test/k8s/pod-spec.test.ts'],
    web: [BLAST_RADIUS, 'web/test/styles.test.ts', 'web/test/dom-reach.test.ts', TEST_CHANGED],
    cli: [BLAST_RADIUS],
};
// The user docs: this suite walks `site/` with readdirSync and names no page, so no grep finds it
// for a changed page. A suite that does name the page (the k8s docs test) is still found by name.
const SITE_DOCS = 'server/test/site-docs.test.ts';

// The DB suites (`vitest.db.config.ts` includes `server/test-db/**/*.test.ts`).
const DB_ROOT = 'server/test-db';
// The DB config's globalSetup and setupFiles, and the modules they load: every DB suite runs under them.
const DB_SETUP = [
    'global-setup',
    'setup-worker',
    'workers',
    'harness',
    'database-names',
    'database-guard',
    'run-databases',
    'run-lock',
].map((name) => `${DB_ROOT}/${name}.ts`);
// The only paths that guarantee the whole DB suite. Shared store code is reached through the import
// graph instead: the harness imports it, so a change there selects the suites that import the harness.
const DB_FULL = [
    [(file) => file.startsWith('server/migrations/'), 'a migration'],
    [(file) => file === 'vitest.db.config.ts' || DB_SETUP.includes(file), 'the DB suite setup'],
    [(file) => SHARED_NAME.test(baseName(file)), 'shared by every package'],
];

/** Whether `file` is, or is value-imported (through `loaders`) by, a `core/src/entries` file. */
const reachesCoreEntry = (file, loaders) => isCoreEntry(file) || loaders.some(isCoreEntry);

const projectArgs = (projects) => projects.flatMap((name) => ['--project', name]);
const baseName = (file) => file.slice(file.lastIndexOf('/') + 1);

/**
 * The ordered steps for a set of changed files. Fail open: a changed path the selector cannot
 * positively map widens the run (its package, or everything) and says why. Unknown means run more.
 *
 * - `changed`: repo-relative paths changed since the base; `added`: those added or removed.
 * - `spawn`: the spawn-tier test files (`vitest.spawn-tests.json`).
 * - `spawnInputs`: `{ suite: [path or glob] }` (`vitest.spawn-inputs.json`). A suite it lists runs when a declared
 *   input or the suite itself changed, and in no other step; omitted, spawn suites follow the graph and name rules.
 * - `importers(files)`: every file that imports one of `files`, directly or through others.
 * - `coreImporters(files)`: as `importers`, over value imports only (default `importers`): the files that load
 *   a core file at run time, through `@factory-ai/core/<entry>` too. A core file reaching no entry is in no
 *   consumer's graph, so it widens to every consumer of `core/dist`.
 * - `namedInSource(names)`: source files (outside every `test/` directory) that mention any of `names`.
 * - `namedBy(names)`: files under a `test/` directory that mention any of `names`.
 */
export function plan({ base, changed, added = [], spawn, spawnInputs, namedBy, namedInSource, importers, coreImporters = importers }) {
    const spawning = new Set(spawn);
    const manifest = Object.entries(spawnInputs ?? {});
    const manifested = new Set(manifest.map(([suite]) => suite));
    const reached = new Set(); // manifest suites whose input, or which themselves, changed
    const declaring = (file) => manifest.filter(([, inputs]) => inputs.some((input) => inputMatches(input, file)));
    const addedSet = new Set(added);
    const named = new Set();
    const helpers = new Set();
    const wide = new Map(); // scope ('all' or a package) -> why
    const widen = (scope, why) => wide.set(scope, [...(wide.get(scope) ?? []), why]);
    const classify = (hits) => {
        for (const hit of hits) {
            if (UNIT_TEST.test(hit)) named.add(hit);
            else if (TEST_TREE.test(hit)) helpers.add(hit);
        }
        return hits.length;
    };
    const loaded = [];

    for (const file of changed) {
        const pkg = file.split('/')[0];
        const declaredBy = declaring(file);
        for (const [suite] of declaredBy) reached.add(suite);
        if (manifested.has(file)) reached.add(file);
        if (TEST_TREE.test(file)) {
            // A test file or helper added, moved or changed moves the project lists and the test scans.
            named.add('core/test/vitest-projects.test.ts');
            if (GRAPH_FILE.test(file)) named.add(BLAST_RADIUS); // a test or helper import moves the reach it measures
            if (spawnInputs && spawning.has(file)) named.add(SPAWN_INPUTS_TEST);
            if (GRAPH_FILE.test(file)) classify(namedBy([baseName(file)])); // launched by path
        } else if (spawnInputs && file === SPAWN_INPUTS_FILE) {
            named.add(SPAWN_INPUTS_TEST); // the manifest is read by that test only; the planner reads it, never a suite
        } else if (SRC_MODULE.test(file)) {
            if (addedSet.has(file)) widen(pkg, `${file} was added or removed: directory scans see it`);
            // Also when the package widens: a scanner of another package (the budget test) is not in that run.
            for (const scanner of SOURCE_SCANNERS[pkg] ?? []) named.add(scanner);
            classify(namedBy([baseName(file)])); // a test that reads the module by path
        } else if (file.startsWith('site/') && !SHARED_NAME.test(baseName(file))) {
            named.add(SITE_DOCS);
            classify(namedBy([baseName(file)])); // a suite that names the page, besides the site-docs walk
        } else if (/\.md$/.test(file) && !SHARED_NAME.test(baseName(file))) {
            classify(namedBy([baseName(file)]));
            if (file.startsWith('docs/design-system/')) named.add('web/test/styles.test.ts');
        } else if (SHARED_NAME.test(baseName(file))) {
            widen('all', `${file}: shared by every package`);
        } else {
            // Read by path, not imported: a test names it, or a source loads it and tests import that.
            const readers = namedBy([baseName(file)]);
            const loaders = namedInSource([baseName(file)]);
            loaded.push(...loaders);
            // Only an exact declaration is a positive mapping: a directory or glob entry selects its suite and still widens.
            const exact = declaredBy.filter(([, inputs]) => inputs.includes(file)).length;
            if (classify(readers) + loaders.length + exact === 0) widen('all', `${file}: nothing in the tests or sources names it`);
        }
    }
    // A source that loads a changed file by name is as good as changed: its importers' suites run.
    const throughLoaders = [...loaded, ...importers(loaded)];
    for (const file of throughLoaders) if (UNIT_TEST.test(file)) named.add(file);
    // A fixture under test/ that imports a changed source, however deep, may be launched by path
    // (`spawn`, `fork`), which no import graph connects: the suites that name it are reached too.
    const reaching = [
        ...importers(changed.filter((file) => GRAPH_FILE.test(file))),
        ...throughLoaders,
    ].filter((file) => TEST_TREE.test(file) && !UNIT_TEST.test(file));
    if (reaching.length > 0) classify(namedBy([...new Set(reaching.map(baseName))]));

    if (spawnInputs && reached.size > 0) named.add(SPAWN_INPUTS_TEST); // a helper that adds a read is pinned here

    const coreChanged = changed.some((file) => file.startsWith(CORE_SRC));
    const coreUnmapped = [];
    for (const file of changed.filter((name) => name.startsWith(CORE_SRC))) {
        const loaders = GRAPH_FILE.test(file) ? coreImporters([file]) : [];
        if (!reachesCoreEntry(file, loaders)) {
            coreUnmapped.push(`${file}: in no core entry, so no consumer's import graph reaches it`);
            continue;
        }
        // Suites outside core load core/dist, which vitest's own graph never follows: name them here.
        for (const loader of loaders) if (UNIT_TEST.test(loader) && !loader.startsWith('core/')) named.add(loader);
    }
    const steps = [];
    const build = { label: 'build core (server and web import core/dist)', run: ['npm', 'run', 'build', '-w', 'core'] };
    if (wide.has('all')) {
        steps.push(build, {
            label: `${WIDENED_TO_ALL}: ${wide.get('all').join('; ')}`,
            vitest: ['run', ...projectArgs(PROJECTS)],
        });
        return steps;
    }
    const covered = new Set(coreUnmapped.length > 0 ? CORE_CONSUMERS : []);
    for (const pkg of wide.keys()) {
        covered.add(pkg);
        if (pkg === 'web') covered.add('dom');
    }
    if (coreChanged) steps.push(build);
    if (covered.size > 0) {
        const why = [...coreUnmapped, ...[...wide.values()].flat()];
        steps.push({
            label: `${coreUnmapped.length > 0 ? 'core changed (server and web import core/dist)' : 'widened'}${why.length > 0 ? `: ${why.join('; ')}` : ''}`,
            vitest: ['run', ...projectArgs([...covered])],
        });
        // The spawn tier is in no package project: its suites of a covered package run too.
        const spawned = spawn
            .filter((file) => !manifested.has(file))
            .filter((file) => [...covered].some((pkg) => file.startsWith(`${pkg === 'dom' ? 'web' : pkg}/`)))
            .sort();
        if (spawned.length > 0) {
            steps.push({ label: 'spawn suites of the widened packages', vitest: ['run', ...spawned] });
        }
    }
    // A manifest suite is in no step but its own: the graph never reaches it. The spawn project leaves the graph
    // step when the manifest covers every spawn suite, else the manifest's suites are excluded from it.
    const uncovered = spawn.filter((file) => !manifested.has(file));
    const keepSpawn = manifested.size === 0 || uncovered.length > 0;
    const excluded = manifest.flatMap(([suite]) => ['--exclude', suite]);
    // Spawn-tier suites outside the manifest join the import-graph step: they run when a file they import
    // changed, or when they changed themselves, and in no other case.
    const graphProjects = PROJECTS.filter((name) => !covered.has(name) && (name !== SPAWN_PROJECT || keepSpawn));
    if (graphProjects.length > 0) {
        steps.push({
            label: `import graph since ${base}`,
            vitest: [
                'run',
                '--changed',
                base,
                '--passWithNoTests',
                ...(graphProjects.includes(SPAWN_PROJECT) ? excluded : []),
                ...projectArgs(graphProjects),
            ],
        });
    }
    const inCovered = (file) => covered.has(file.split('/')[0]) && !spawning.has(file);
    const byPath = [...named].filter((file) => !inCovered(file) && !manifested.has(file)).sort();
    if (byPath.length > 0) steps.push({ label: 'tests that read a changed file by path', vitest: ['run', ...byPath] });
    if (helpers.size > 0) {
        steps.push({
            label: 'tests that import a test helper that reads a changed file by path',
            vitest: ['related', '--run', ...excluded, ...[...helpers].sort()],
        });
    }
    if (reached.size > 0) {
        steps.push({ label: 'spawn suites whose declared input changed', vitest: ['run', ...[...reached].sort()] });
    }
    return steps;
}

/**
 * How the gate chose its tests, for the gate's report (`selection` section, scripts/gate-report.mjs): `all` when the
 * plan widened to everything, with the reason it printed, else `changed`, naming any package it widened.
 */
export function selectionOf(steps, changedCount, base) {
    const everything = steps.find((step) => step.label.startsWith(WIDENED_TO_ALL));
    if (everything) return { mode: 'all', reason: everything.label.slice(WIDENED_TO_ALL.length).replace(/^: /, '') };
    const widened = steps.filter((step) => /^(widened|core changed)/.test(step.label)).map((step) => step.label);
    return {
        mode: 'changed',
        reason: [`${changedCount} changed file(s) since ${base}`, ...widened].join('; '),
    };
}

/**
 * The DB suites a set of changed files reaches: `{ full: [why] }` for the whole suite, or
 * `{ tests }`, possibly empty. Fails open as `plan` does: a path that is not TypeScript or a doc and that nothing
 * in `server/test-db` or the sources names runs the whole suite.
 *
 * - `dbTests`: every DB test file. `namedByDb(names)`: files under `server/test-db` naming any of `names`.
 * - `namedInSource` and `importers`: as for `plan`.
 */
export function planDb({ changed, dbTests, namedByDb, namedInSource, importers }) {
    const isDbTest = new Set(dbTests);
    const full = [];
    const tests = new Set();
    const select = (files) => {
        for (const file of files) if (isDbTest.has(file)) tests.add(file);
    };
    // DB suites that name one of `names`, or import a test-db helper that does.
    const naming = (names) => {
        const hits = namedByDb(names);
        select(hits);
        select(importers(hits.filter((hit) => hit.startsWith(`${DB_ROOT}/`) && !isDbTest.has(hit))));
        return hits.length;
    };
    // DB suites that import a source, or name it or a non-test importer of it (launched by path).
    const reach = (files) => {
        const above = importers(files);
        select(above);
        const names = [...files, ...above.filter((file) => !/\.test\.tsx?$/.test(file))]
            .map(baseName)
            .filter((name) => !SHARED_NAME.test(name));
        naming([...new Set(names)]);
    };
    for (const file of changed) {
        const rule = DB_FULL.find(([matches]) => matches(file));
        if (rule) full.push(`${file}: ${rule[1]}`);
        if (file.startsWith(CORE_SRC) && !reachesCoreEntry(file, GRAPH_FILE.test(file) ? importers([file]) : [])) {
            full.push(`${file}: in no core entry, so no import graph reaches it from the DB suites`);
        }
        if (full.length > 0) continue;
        if (isDbTest.has(file)) tests.add(file);
        else if (GRAPH_FILE.test(file)) reach([file]);
        else {
            const named = naming([baseName(file)]);
            const loaders = namedInSource([baseName(file)]);
            if (loaders.length > 0) reach(loaders);
            // A doc is read by name only, as in `plan`; any other unnamed path is unclassified.
            if (named + loaders.length === 0 && !/\.md$/.test(file)) full.push(`${file}: nothing in the tests or sources names it`);
        }
    }
    return full.length > 0 ? { full } : { tests: [...tests].sort() };
}

/**
 * `importers` over `texts` ({ path: source }): the relative imports of TypeScript files, reversed. Type-only
 * edges count by default: this selects tests, and a type change must still reach its importers. `valueOnly` drops
 * them, for a selection of suites that run (never of what typechecks): a type-only edge is erased before a suite loads.
 */
export function reverseImports(texts, { valueOnly = false } = {}) {
    const paths = new Set(Object.keys(texts));
    const importedBy = new Map();
    for (const [file, text] of Object.entries(texts)) {
        for (const { specifier, typeOnly } of importEdges(file, text, { runtime: valueOnly })) {
            if (valueOnly && typeOnly) continue;
            const entry = coreEntryOf(specifier);
            if (entry !== undefined && paths.has(entry)) importedBy.set(entry, [...(importedBy.get(entry) ?? []), file]);
            if (!specifier.startsWith('.')) continue;
            for (const candidate of relativeCandidates(file, specifier)) {
                if (paths.has(candidate)) importedBy.set(candidate, [...(importedBy.get(candidate) ?? []), file]);
            }
        }
    }
    return (files) => {
        const seen = new Set();
        const queue = [...files];
        while (queue.length > 0) {
            for (const parent of importedBy.get(queue.pop()) ?? []) {
                if (!seen.has(parent)) {
                    seen.add(parent);
                    queue.push(parent);
                }
            }
        }
        return [...seen];
    };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).split('\n').filter(Boolean);

/** Changed paths since `mergeBase`, and those of them added or removed (directory scans see those). */
function changedFiles(mergeBase) {
    const untracked = git('ls-files', '--others', '--exclude-standard');
    const status = git('diff', '--no-renames', '--name-status', mergeBase).map((line) => line.split('\t'));
    return {
        changed: [...new Set([...status.map(([, file]) => file), ...untracked])],
        added: [...status.filter(([code]) => code !== 'M').map(([, file]) => file), ...untracked],
    };
}

/** Whether `file` names any of `names` outside its comments; a file that cannot be read still counts. */
function namesInCode(file, names, read) {
    let text;
    try {
        text = read(file, 'utf8');
    } catch {
        return true; // an unconfirmed read never drops a hit
    }
    const code = stripComments(text);
    return names.some((name) => code.includes(name));
}

/**
 * Files under `pathspecs` that mention any of `names` outside a comment. Only git grep's exit 1 means none;
 * any other failure throws.
 */
export function gitGrep(pathspecs, names, exec = execFileSync, read = readFileSync) {
    if (names.length === 0) return [];
    try {
        const args = ['grep', '-l', '-F', ...names.flatMap((name) => ['-e', name]), '--', ...pathspecs];
        const hits = exec('git', args, { encoding: 'utf8' }).split('\n').filter(Boolean);
        return hits.filter((file) => namesInCode(file, names, read));
    } catch (error) {
        if (error?.status === 1) return [];
        throw error;
    }
}

const namedBy = (names) => gitGrep(['*/test/*'], names);
const namedByDb = (names) => gitGrep([`${DB_ROOT}/*`], names);
const namedInSource = (names) => gitGrep(['*.ts', '*.tsx', ':(exclude)*/test/*'], names);

/** Every DB test file. A missing directory throws: the DB project always exists. */
const listDbTests = () =>
    readdirSync(DB_ROOT, { recursive: true })
        .map((file) => `${DB_ROOT}/${file}`)
        .filter((file) => file.endsWith('.test.ts'))
        .sort();

const SPAWN_INPUTS_URL = new URL(`../${SPAWN_INPUTS_FILE}`, import.meta.url);

/**
 * The spawn-inputs manifest: `{ suite: [path or glob] }`. A missing file, bad JSON or an entry that is not a
 * non-empty array of strings throws: a manifest that cannot be read must not select nothing.
 */
export function loadSpawnInputs(url = SPAWN_INPUTS_URL) {
    const manifest = JSON.parse(readFileSync(url, 'utf8'));
    if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new Error(`${SPAWN_INPUTS_FILE}: expected an object of suite -> input paths`);
    }
    for (const [suite, inputs] of Object.entries(manifest)) {
        if (!Array.isArray(inputs) || inputs.length === 0 || inputs.some((input) => typeof input !== 'string')) {
            throw new Error(`${SPAWN_INPUTS_FILE}: ${suite} must list its input paths as a non-empty array of strings`);
        }
    }
    return manifest;
}

/** The DB plan as runnable steps: none when no DB suite is reached. */
function dbSteps(planned, passthrough) {
    if ('full' in planned) {
        const extra = passthrough.length > 0 ? ['--', ...passthrough] : [];
        return [{ label: `the whole DB suite: ${planned.full.join('; ')}`, run: ['npm', 'run', 'test:db', ...extra] }];
    }
    if (planned.tests.length === 0) return [];
    return [
        { label: 'DB suites the change reaches', run: ['npm', 'run', 'test:db', '--', ...planned.tests, ...passthrough] },
    ];
}

function main(argv) {
    const dash = argv.indexOf('--');
    const passthrough = dash === -1 ? [] : argv.slice(dash + 1);
    const args = dash === -1 ? argv : argv.slice(0, dash);
    const show = args.includes('--plan');
    const fromStdin = args.includes('--files');
    const db = args.includes('--db');
    const positional = args.filter((arg) => !arg.startsWith('--'));
    if (positional.length > 1) {
        console.error('usage: test-changed.mjs [<base>] [--db] [--plan] [--files] [-- <vitest args>]');
        return 2;
    }
    const base = positional[0] ?? process.env.TEST_CHANGED_BASE ?? DEFAULT_BASE;
    let changed;
    let added = [];
    let mergeBase = base;
    if (fromStdin) changed = readFileSync(0, 'utf8').split('\n').filter(Boolean);
    else {
        // From the merge base, so a branch behind <base> is not charged with <base>'s newer commits.
        [mergeBase] = git('merge-base', base, 'HEAD');
        ({ changed, added } = changedFiles(mergeBase));
    }
    const spawn = JSON.parse(readFileSync(new URL('../vitest.spawn-tests.json', import.meta.url), 'utf8')).tests;
    const texts = Object.fromEntries(
        git('ls-files', '*.ts', '*.tsx').map((file) => {
            try {
                return [file, readFileSync(file, 'utf8')];
            } catch (error) {
                if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [file, '']; // deleted in the tree
                throw error;
            }
        })
    );
    const importers = reverseImports(texts);
    const steps = db
        ? dbSteps(
              planDb({
                  changed,
                  dbTests: listDbTests(),
                  namedByDb,
                  namedInSource,
                  importers: reverseImports(texts, { valueOnly: true }),
              }),
              passthrough
          )
        : plan({ base: mergeBase, changed, added, spawn, spawnInputs: loadSpawnInputs(), namedBy, namedInSource, importers, coreImporters: reverseImports(texts, { valueOnly: true }) });
    if (show) {
        process.stdout.write(`${JSON.stringify({ changed, steps }, null, 2)}\n`);
        return 0;
    }
    console.error(`[test:changed] ${changed.length} changed file(s) since ${base}`);
    writeSection('selection', selectionOf(steps, changed.length, base));
    if (steps.length === 0) console.error('[test:changed] no test:db suite reached; nothing to run');
    for (const step of steps) {
        const argvOf = step.run ?? ['npx', 'vitest', ...step.vitest, ...passthrough];
        console.error(`[test:changed] ${step.label}: ${argvOf.join(' ')}`);
        const [cmd, ...rest] = argvOf;
        const result = spawnSync(cmd, rest, { stdio: 'inherit' });
        if (result.status !== 0) return result.status ?? 1;
    }
    return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    process.exitCode = main(process.argv.slice(2));
}
