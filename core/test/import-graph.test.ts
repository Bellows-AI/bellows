import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * `scripts/import-edges.mjs` (the shared parser) and `scripts/import-graph.mjs` (reach, hubs, cycles,
 * replay), over small fixture trees written under the fork's tmpdir.
 */
interface Edge {
    specifier: string;
    typeOnly: boolean;
}
interface Hub {
    file: string;
    tests: number;
}
interface Stats {
    median: number;
    p75: number;
    p90: number;
}
interface Report {
    tests: number;
    packages: Record<string, Stats & { sources: number }>;
    hubs: Hub[];
    cycles: string[][];
    replay?: Stats & { commits: number; totalTests: number; shareOverHalf: number };
}
interface Edges {
    importEdges: (path: string, text: string) => Edge[];
    relativeCandidates: (file: string, specifier: string) => string[];
}
interface Graph {
    analyze: (
        texts: Record<string, string>,
        options?: { hubs?: number; commits?: { sha: string; files: string[] }[] }
    ) => Report;
    readTexts: (root: string) => Record<string, string>;
    recentCommits: (
        n: number,
        ref: string,
        exec: (cmd: string, args: string[]) => string
    ) => { sha: string; files: string[] }[];
    percentile: (sorted: number[], p: number) => number;
}
const SCRIPTS = new URL('../../scripts/', import.meta.url);
const { importEdges, relativeCandidates } = (await import(new URL('import-edges.mjs', SCRIPTS).href)) as Edges;
const { analyze, readTexts, recentCommits, percentile } = (await import(
    new URL('import-graph.mjs', SCRIPTS).href
)) as Graph;
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

describe('importEdges', () => {
    const edges = (text: string) => importEdges('core/test/x.test.ts', text);

    it('treats `import type` and an all-type named import as type-only', () => {
        expect(edges(`import type { X } from './a.js';`)).toEqual([{ specifier: './a.js', typeOnly: true }]);
        expect(edges(`import { type X, type Y } from './a.js';`)).toEqual([{ specifier: './a.js', typeOnly: true }]);
    });

    it('treats a value import, a mixed import and an export-from as value edges', () => {
        expect(edges(`import { X } from './a.js';`)).toEqual([{ specifier: './a.js', typeOnly: false }]);
        expect(edges(`import { type X, y } from './a.js';`)).toEqual([{ specifier: './a.js', typeOnly: false }]);
        expect(edges(`import './a.js';`)).toEqual([{ specifier: './a.js', typeOnly: false }]);
        expect(edges(`export * from './d.js';`)).toEqual([{ specifier: './d.js', typeOnly: false }]);
        expect(edges(`export type { T } from './d.js';`)).toEqual([{ specifier: './d.js', typeOnly: true }]);
    });

    it('finds a dynamic import anywhere in the file as a value edge', () => {
        const text = `
            vi.mock('./m.js', async () => {
                const real = await import('./b.js');
                return real;
            });
            it('loads', async () => {
                const m = await import('./c.js');
            });`;
        expect(edges(text).filter((edge) => !edge.typeOnly)).toEqual([
            { specifier: './b.js', typeOnly: false },
            { specifier: './c.js', typeOnly: false },
        ]);
    });

    it('treats an import type node as type-only', () => {
        expect(edges(`type T = typeof import('./c.js'); type U = import('./e.js').U;`)).toEqual([
            { specifier: './c.js', typeOnly: true },
            { specifier: './e.js', typeOnly: true },
        ]);
    });

    it('resolves a relative specifier to ts, tsx and index candidates', () => {
        expect(relativeCandidates('server/src/a/b.ts', '../c/d.js')).toEqual([
            'server/src/c/d.ts',
            'server/src/c/d.tsx',
            'server/src/c/d/index.ts',
        ]);
    });

    it('finds every edge the old regex found that resolves to a tracked file', () => {
        const tracked = Object.keys(readTexts(ROOT));
        const trackedSet = new Set(tracked);
        // The regex also matched import text inside strings and comments; those name no file.
        // A file naming itself in a comment is no edge either.
        const resolves = (file: string, specifier: string) =>
            relativeCandidates(file, specifier).some((candidate) => candidate !== file && trackedSet.has(candidate));
        const dropped: string[] = [];
        for (const file of tracked) {
            let text: string;
            try {
                text = readFileSync(join(ROOT, file), 'utf8');
            } catch {
                continue; // deleted in the tree
            }
            const found = new Set(importEdges(file, text).map((edge) => edge.specifier));
            for (const [, specifier] of text.matchAll(/(?:from|import\()\s*['"](\.[^'"]*)['"]/g)) {
                if (!found.has(specifier ?? '') && resolves(file, specifier ?? ''))
                    dropped.push(`${file}: ${specifier}`);
            }
        }
        expect(dropped).toEqual([]);
    });
});

/** A tree: the source files are one-line modules, so each test names the imports it wants. */
const fixture = (files: Record<string, string>): Record<string, string> => files;

describe('analyze', () => {
    // core/src/index.ts re-exports a and b; b imports c. server/test/x imports core (value), y only its type.
    const tree = fixture({
        'core/src/index.ts': `export * from './a.js'; export * from './b.js';`,
        'core/src/a.ts': `export const a = 1;`,
        'core/src/b.ts': `import { c } from './c.js'; export const b = c;`,
        'core/src/c.ts': `export const c = 1;`,
        'core/src/d.ts': `export const d = 1;`,
        'core/test/a.test.ts': `import { a } from '../src/a.js';`,
        'core/test/c.test.ts': `import { c } from '../src/c.js';`,
        'core/test/types.test.ts': `import type { d } from '../src/d.js'; type T = typeof import('../src/a.js');`,
        'server/src/s.ts': `export const s = 1;`,
        'server/test/x.test.ts': `import { a } from '@factory-ai/core'; import { s } from '../src/s.js';`,
        'server/test/y.test.ts': `import type { a } from '@factory-ai/core';`,
        'server/test/z.test.ts': `const m = await import('../src/s.js');`,
    });

    it('reaches core/src through the core/dist edge from a server test', () => {
        const { hubs } = analyze(tree, { hubs: 10 });
        const reach = Object.fromEntries(hubs.map((hub) => [hub.file, hub.tests]));
        // a: core a.test, server x.test (through the index). b, c: x.test via index; c also c.test.
        expect(reach['core/src/a.ts']).toBe(2);
        expect(reach['core/src/b.ts']).toBe(1);
        expect(reach['core/src/c.ts']).toBe(2);
        expect(reach['core/src/index.ts']).toBe(1);
        expect(reach['core/src/d.ts']).toBe(0);
        expect(reach['server/src/s.ts']).toBe(2); // x.test and the dynamic z.test
    });

    it('computes per-package percentiles and orders the hubs', () => {
        const report = analyze(tree, { hubs: 3 });
        expect(report.tests).toBe(6);
        // core sources reach 1 (index), 2 (a), 1 (b), 2 (c), 0 (d): sorted 0 1 1 2 2.
        expect(report.packages.core).toEqual({ sources: 5, median: 1, p75: 2, p90: 2 });
        expect(report.packages.server).toEqual({ sources: 1, median: 2, p75: 2, p90: 2 });
        expect(report.hubs).toEqual([
            { file: 'core/src/a.ts', tests: 2 },
            { file: 'core/src/c.ts', tests: 2 },
            { file: 'server/src/s.ts', tests: 2 },
        ]);
    });

    it('reports an area cycle and not a one-way pair', () => {
        const cyclic = analyze(
            fixture({
                'server/src/a/x.ts': `import './../b/y.js';`,
                'server/src/b/y.ts': `import './../a/x.js';`,
                'server/src/c/z.ts': `import './../a/x.js';`,
            })
        );
        expect(cyclic.cycles).toEqual([['server/src/a', 'server/src/b']]);
        const oneWay = analyze(
            fixture({ 'server/src/a/x.ts': `import './../b/y.js';`, 'server/src/b/y.ts': `export {};` })
        );
        expect(oneWay.cycles).toEqual([]);
    });

    it('does not count a type-only import as an area edge', () => {
        const typed = analyze(
            fixture({
                'server/src/a/x.ts': `import './../b/y.js';`,
                'server/src/b/y.ts': `import type { X } from './../a/x.js';`,
            })
        );
        expect(typed.cycles).toEqual([]);
    });

    it('replays commits over the graph: median, percentiles and the share selecting more than half', () => {
        const commits = [
            { sha: '1', files: ['core/src/d.ts'] }, // 0 tests
            { sha: '2', files: ['core/src/c.ts'] }, // 2
            { sha: '3', files: ['core/src/a.ts', 'core/test/c.test.ts'] }, // a.test, x.test, c.test = 3
            {
                sha: '4',
                files: ['core/src/index.ts', 'core/src/a.ts', 'core/src/c.ts', 'server/src/s.ts', 'docs/x.md'],
            }, // 4
        ];
        const { replay } = analyze(tree, { commits });
        expect(replay).toEqual({ commits: 4, totalTests: 6, median: 2, p75: 3, p90: 4, shareOverHalf: 0.25 });
    });

    it('selects the importers of a changed test helper, and a changed test itself', () => {
        const helperTree = fixture({
            'server/test/helpers.ts': `export const h = 1;`,
            'server/test/fixtures/f.ts': `import { h } from '../helpers.js'; export const f = h;`,
            'server/test/a.test.ts': `import { h } from './helpers.js';`,
            'server/test/b.test.ts': `import { f } from './fixtures/f.js';`,
            'server/test/c.test.ts': `export {};`,
        });
        const commits = [
            { sha: '1', files: ['server/test/helpers.ts'] },
            { sha: '2', files: ['server/test/c.test.ts'] },
        ];
        const { replay, packages } = analyze(helperTree, { commits });
        expect(replay).toMatchObject({ totalTests: 3, median: 1, p90: 2 });
        expect(packages).toEqual({}); // helpers are not sources: the per-package reach stays source-only
    });

    it('rank-orders percentiles on the nearest rank', () => {
        expect(percentile([1, 2, 3, 4], 0.5)).toBe(2);
        expect(percentile([1, 2, 3, 4], 0.75)).toBe(3);
        expect(percentile([], 0.5)).toBe(0);
    });
});

describe('readTexts and recentCommits', () => {
    it('reads the five packages of a bare tree and skips node_modules and dist', () => {
        const root = mkdtempSync(join(tmpdir(), 'import-graph-'));
        const write = (file: string) => {
            mkdirSync(dirname(join(root, file)), { recursive: true });
            writeFileSync(join(root, file), 'export {};');
        };
        for (const file of [
            'core/src/a.ts',
            'web/src/b.tsx',
            'core/dist/a.ts',
            'core/node_modules/x/y.ts',
            'other/src/z.ts',
        ]) {
            write(file);
        }
        expect(Object.keys(readTexts(root)).sort()).toEqual(['core/src/a.ts', 'web/src/b.tsx']);
    });

    it('lists the files each commit changed from git', () => {
        const exec = (_cmd: string, args: string[]): string =>
            args[0] === 'log'
                ? 'aaa\nbbb\n'
                : args.at(-1) === 'aaa'
                  ? 'core/src/a.ts\n'
                  : 'server/src/b.ts\ndocs/c.md\n';
        expect(recentCommits(2, 'main', exec)).toEqual([
            { sha: 'aaa', files: ['core/src/a.ts'] },
            { sha: 'bbb', files: ['server/src/b.ts', 'docs/c.md'] },
        ]);
    });

    it('lets a failed git diff throw rather than count the commit as empty', () => {
        const exec = (_cmd: string, args: string[]): string => {
            if (args[0] === 'log') return 'aaa\n';
            throw new Error('bad revision');
        };
        expect(() => recentCommits(1, 'main', exec)).toThrow('bad revision');
    });
});
