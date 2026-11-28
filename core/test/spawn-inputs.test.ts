import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { ROOT, closureFiles, readsOf } from './spawn-inputs-scan.js';

/** The spawn tier's input manifest, pinned against the tree: see `vitest.spawn-inputs.json`. */
const scripts = (name: string) => import(/* @vite-ignore */ new URL(`../../scripts/${name}`, import.meta.url).href);
const { inputMatches } = (await scripts('spawn-inputs.mjs')) as {
    inputMatches: (pattern: string, file: string) => boolean;
};
const { loadSpawnInputs } = (await scripts('test-changed.mjs')) as {
    loadSpawnInputs: (url?: URL) => Record<string, string[]>;
};

const spawnSuites = (JSON.parse(readFileSync(join(ROOT, 'vitest.spawn-tests.json'), 'utf8')) as { tests: string[] })
    .tests;
const manifest = JSON.parse(readFileSync(join(ROOT, 'vitest.spawn-inputs.json'), 'utf8')) as Record<string, string[]>;
const declaredBy = (suite: string, path: string) => (manifest[suite] ?? []).some((p) => inputMatches(p, path));

describe('spawn inputs manifest', () => {
    it('declares a non-empty input list for every spawn suite and nothing else', () => {
        expect(Object.keys(manifest).sort()).toEqual(spawnSuites);
        for (const suite of spawnSuites) expect(manifest[suite]?.length, suite).toBeGreaterThan(0);
    });

    it('declares only paths that exist in the tree', () => {
        for (const [suite, inputs] of Object.entries(manifest)) {
            for (const input of inputs) {
                expect(existsInTree(input), `${suite} declares ${input}, which matches no file`).toBe(true);
            }
        }
    });

    it.each(spawnSuites)('%s declares every repo path it reads by literal', (suite) => {
        const undeclared = [...readsOf(suite), ...closureFiles(suite)].filter(
            (path) => path !== suite && !declaredBy(suite, path)
        );
        expect(undeclared, `${suite} reads these paths without declaring them`).toEqual([]);
    });
});

describe('the scan', () => {
    it('finds the script a suite joins by segments, and the helper it imports', () => {
        const reads = readsOf('driver/test/scripts-checkpoint.test.ts');
        expect(reads).toContain('driver/src/scripts/checkpoint.cjs');
        expect(closureFiles('driver/test/scripts-checkpoint.test.ts')).toContain(
            'driver/test/fixtures/git-worktree-support.ts'
        );
    });

    it('fails a suite whose declared inputs miss a read path', () => {
        const without = (manifest['driver/test/scripts-checkpoint.test.ts'] ?? []).filter(
            (p) => !p.endsWith('checkpoint.cjs')
        );
        expect(without.some((p) => inputMatches(p, 'driver/src/scripts/checkpoint.cjs'))).toBe(false);
    });
});

describe('inputMatches', () => {
    it('matches an exact path, a directory and a glob', () => {
        expect(inputMatches('a/b.sh', 'a/b.sh')).toBe(true);
        expect(inputMatches('a/b.sh', 'a/bb.sh')).toBe(false);
        expect(inputMatches('a/', 'a/b/c.txt')).toBe(true);
        expect(inputMatches('a', 'a/b.txt')).toBe(true);
        expect(inputMatches('a', 'ab/c.txt')).toBe(false);
        expect(inputMatches('a/*.mjs', 'a/x.mjs')).toBe(true);
        expect(inputMatches('a/*.mjs', 'a/b/x.mjs')).toBe(false);
        expect(inputMatches('a/**', 'a/b/x.mjs')).toBe(true);
    });
});

describe('loadSpawnInputs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spawn-inputs-'));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const at = (name: string, body?: string) => {
        if (body !== undefined) writeFileSync(join(dir, name), body);
        return pathToFileURL(join(dir, name));
    };

    it('reads the manifest', () => {
        expect(loadSpawnInputs(at('ok.json', '{"a.test.ts":["x.sh"]}'))).toEqual({ 'a.test.ts': ['x.sh'] });
    });

    it('throws, never selects nothing, for a missing file, bad JSON or a malformed entry', () => {
        expect(() => loadSpawnInputs(at('missing.json'))).toThrow();
        expect(() => loadSpawnInputs(at('bad.json', '{'))).toThrow();
        expect(() => loadSpawnInputs(at('str.json', '{"a.test.ts":"x.sh"}'))).toThrow(/a\.test\.ts/);
        expect(() => loadSpawnInputs(at('empty.json', '{"a.test.ts":[]}'))).toThrow(/a\.test\.ts/);
        expect(() => loadSpawnInputs(at('arr.json', '[]'))).toThrow();
    });
});

/** Whether a declared input names something in the tree: a path or directory, or a glob with a match. */
function existsInTree(input: string): boolean {
    const [stem = ''] = input.split('*');
    const dir = stem.includes('/') ? stem.slice(0, stem.lastIndexOf('/')) : '';
    if (!input.includes('*')) return existsSync(join(ROOT, input));
    return readdirSync(join(ROOT, dir), { recursive: true }).some((name) =>
        inputMatches(input, `${dir}/${name}`.replace(/^\//, ''))
    );
}
