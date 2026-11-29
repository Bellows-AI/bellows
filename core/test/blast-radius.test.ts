import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The blast-radius budget: how many tests reach a source file through value imports (`scripts/import-graph.mjs`),
 * per package, may not exceed the ceiling in `scripts/import-graph-budget.json`, and no area-level cycle may appear
 * beyond the recorded ones. The ceiling only moves down: lower it with the change that lowers the reach, never raise
 * it to fit a new import. In-process: the tree is walked here, so no git is spawned.
 */
interface Report {
    packages: Record<string, { median: number }>;
    hubs: { file: string; tests: number }[];
}
interface Graph {
    analyze: (texts: Record<string, string>, options: { hubs: number }) => Report;
    buildGraph: (texts: Record<string, string>) => { imports: Map<string, string[]> };
    areaCycles: (graph: { imports: Map<string, string[]> }) => string[][];
    PACKAGES: string[];
}
interface Budget {
    packages: Record<string, { median: number; max: number }>;
    areaCycles: string[][];
}

const ROOT = new URL('../../', import.meta.url);
const { analyze, buildGraph, areaCycles, PACKAGES } = (await import(
    new URL('scripts/import-graph.mjs', ROOT).href
)) as Graph;
const budget = JSON.parse(readFileSync(new URL('scripts/import-graph-budget.json', ROOT), 'utf8')) as Budget;

// The ignored directories of .gitignore, so the walk sees what `git ls-files` lists without spawning git.
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'coverage', 'playwright-report', 'artifacts']);

function walk(dir: string, prefix: string, into: Record<string, string>): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path, `${prefix}${entry.name}/`, into);
        else if (/\.tsx?$/.test(entry.name)) into[`${prefix}${entry.name}`] = readFileSync(path, 'utf8');
    }
}

let tree: Record<string, string> | undefined;
const treeTexts = (): Record<string, string> => {
    if (tree === undefined) {
        tree = {};
        for (const pkg of PACKAGES) walk(join(fileURLToPath(ROOT), pkg), `${pkg}/`, tree);
    }
    return tree;
};

/** Per package: the median and the largest reach, with the file that has it. */
function measure(texts: Record<string, string>): Record<string, { median: number; max: number; file: string }> {
    const { packages, hubs } = analyze(texts, { hubs: Number.POSITIVE_INFINITY });
    const measured: Record<string, { median: number; max: number; file: string }> = {};
    for (const [pkg, { median }] of Object.entries(packages)) {
        const top = hubs.find((hub) => hub.file.startsWith(`${pkg}/`));
        measured[pkg] = { median, max: top?.tests ?? 0, file: top?.file ?? '' };
    }
    return measured;
}

/** What exceeds the ceiling, each naming the package, the file that reaches most and the count. */
function reachBreaches(texts: Record<string, string>, ceiling: Budget['packages']): string[] {
    return Object.entries(measure(texts)).flatMap(([pkg, { median, max, file }]) => {
        const allowed = ceiling[pkg];
        if (allowed === undefined) return [`${pkg}: no ceiling recorded`];
        return [
            ...(median > allowed.median
                ? [`${pkg}: median reach ${median} exceeds the ceiling ${allowed.median}`]
                : []),
            ...(max > allowed.max ? [`${pkg}: ${file} is reached by ${max} tests, the ceiling is ${allowed.max}`] : []),
        ];
    });
}

/** The area cycles `scripts/import-graph.mjs` reports (a root file is its own node), minus the recorded ones. */
function cycleBreaches(texts: Record<string, string>, allowed: string[][]): string[] {
    return areaCycles(buildGraph(texts))
        .filter((cycle) => !allowed.some((known) => cycle.every((area) => known.includes(area))))
        .map((cycle) => `area cycle: ${cycle.join(' <-> ')}`);
}

describe('the reach budget', () => {
    const modules = (extra: Record<string, string>): Record<string, string> => ({
        'server/src/app.ts': `import { config } from './config.js'; export const app = config;`,
        'server/src/config.ts': `export const config = 1;`,
        'server/src/area/thing.ts': `export const thing = 1;`,
        'server/test/helpers-area.ts': `import { thing } from '../src/area/thing.js'; export const helper = thing;`,
        'server/test/a.test.ts': `import { helper } from './helpers-area.js';`,
        'server/test/b.test.ts': `import { helper } from './helpers-area.js';`,
        'server/test/app-routes.test.ts': `import { app } from '../src/app.js';`,
        ...extra,
    });
    const ceiling = { server: { median: 2, max: 2 } };

    it('passes a tree whose helpers load only their own area', () => {
        expect(reachBreaches(modules({}), ceiling)).toEqual([]);
    });

    it('fails a per-area helper that imports the application root, naming the file and the count', () => {
        const wholeApp = modules({
            'server/test/helpers-area.ts': `import { app } from '../src/app.js'; export const helper = app;`,
        });
        expect(reachBreaches(wholeApp, ceiling)).toContain(
            'server: server/src/app.ts is reached by 3 tests, the ceiling is 2'
        );
    });

    it('holds the real tree under the recorded ceiling, per package', () => {
        expect(reachBreaches(treeTexts(), budget.packages)).toEqual([]);
    });
});

describe('area cycles', () => {
    it('reports a cycle between named areas, and none for a one-way edge', () => {
        const one = { 'server/src/a/x.ts': `import './../b/y.js';`, 'server/src/b/y.ts': `export {};` };
        const two = { ...one, 'server/src/b/y.ts': `import '../a/x.js';` };
        expect(cycleBreaches(one, [])).toEqual([]);
        expect(cycleBreaches(two, [])).toEqual(['area cycle: server/src/a <-> server/src/b']);
        expect(cycleBreaches(two, [['server/src/a', 'server/src/b']])).toEqual([]);
    });

    it('a root file importing an area is no cycle while no area imports it back', () => {
        const rooted = {
            'server/src/config.ts': `import './a/x.js';`,
            'server/src/a/x.ts': `export {};`,
        };
        expect(cycleBreaches(rooted, [])).toEqual([]);
    });

    it('catches a cycle routed through a root file', () => {
        const through = {
            'server/src/a/x.ts': `import '../shared.js';`,
            'server/src/shared.ts': `import './b/y.js';`,
            'server/src/b/y.ts': `import '../a/x.js';`,
        };
        expect(cycleBreaches(through, [])).toEqual([
            'area cycle: server/src/a <-> server/src/b <-> server/src/shared.ts',
        ]);
    });

    it('finds no cycle among the driver areas, and records none', () => {
        const driverCycles = areaCycles(buildGraph(treeTexts())).filter((cycle) =>
            cycle.some((area) => area.startsWith('driver/'))
        );
        expect(driverCycles).toEqual([]);
        expect(budget.areaCycles.flat().filter((area) => area.startsWith('driver/'))).toEqual([]);
    });

    it('holds the real tree to the recorded cycles; routes, notifications and the web api are in none', () => {
        expect(cycleBreaches(treeTexts(), budget.areaCycles)).toEqual([]);
        const recorded = budget.areaCycles.flat();
        for (const area of ['server/src/routes', 'server/src/notifications', 'web/src/api']) {
            expect(recorded).not.toContain(area);
        }
    });
});
