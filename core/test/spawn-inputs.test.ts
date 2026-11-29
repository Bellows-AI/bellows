import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { ROOT, closureFiles, readsOf } from './spawn-inputs-scan.js';

/** The spawn tier's input manifest, pinned against the tree: see `vitest.spawn-inputs.json`. */
const scripts = (name: string) => import(/* @vite-ignore */ new URL(`../../scripts/${name}`, import.meta.url).href);
const { inputMatches } = (await scripts('spawn-inputs.mjs')) as {
    inputMatches: (pattern: string, file: string) => boolean;
};
const { stripComments } = (await scripts('spawn-inputs.mjs')) as { stripComments: (text: string) => string };
const { loadSpawnInputs } = (await scripts('test-changed.mjs')) as {
    loadSpawnInputs: (url?: URL) => Record<string, string[]>;
};

const spawnSuites = (JSON.parse(readFileSync(join(ROOT, 'vitest.spawn-tests.json'), 'utf8')) as { tests: string[] })
    .tests;
const manifest = JSON.parse(readFileSync(join(ROOT, 'vitest.spawn-inputs.json'), 'utf8')) as Record<string, string[]>;
/** Whether `inputs` cover a read: a file by a match, a `dir/` read by an entry matching any depth beneath it. */
const covered = (inputs: string[], read: string) =>
    inputs.some((p) =>
        read.endsWith('/') ? inputMatches(p, `${read}x`) && inputMatches(p, `${read}x/y`) : inputMatches(p, read)
    );
const undeclared = (suite: string, reads: string[], inputs = manifest[suite] ?? []) =>
    reads.filter((read) => read !== suite && !covered(inputs, read));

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
        expect(
            undeclared(suite, [...readsOf(suite), ...closureFiles(suite)]),
            `${suite} reads these paths without declaring them`
        ).toEqual([]);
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

    it('fails a suite whose declared inputs miss a read path or only list a directory read as files', () => {
        const reads = ['driver/src/scripts/checkpoint.cjs', 'docker/skills/'];
        expect(undeclared('x', reads, ['driver/src/scripts/checkpoint.cjs', 'docker/skills/a/SKILL.md'])).toEqual([
            'docker/skills/',
        ]);
        expect(undeclared('x', reads, ['driver/src/scripts/'])).toEqual(['docker/skills/']);
        expect(undeclared('x', reads, ['driver/src/scripts/checkpoint.cjs', 'docker/skills/'])).toEqual([]);
    });

    it('reports a directory read, a template literal prefix and the core bundle as reads', () => {
        const scan = readsOf('driver/test/executor-images.test.ts');
        expect(scan).toContain('docker/skills/');
        expect(readsOf('server/test/local-origin-plan.test.ts')).toContain('core/src/');
    });

    it('does not count a repo path named only in a comment as a read', () => {
        const dir = mkdtempSync(join(ROOT, 'core/test/.scan-'));
        try {
            writeFileSync(
                join(dir, 'a.test.ts'),
                '// Copied from `server/src/db/jobs/job-store-claim-types.ts` rather than imported\n' +
                    "/* also docs/architecture.md */\nconst read = 'docs/api.md'; const url = 'http://x/*y';\n"
            );
            const reads = readsOf(`${relative(ROOT, dir)}/a.test.ts`);
            expect(reads).toContain('docs/api.md');
            expect(reads).not.toContain('server/src/db/jobs/job-store-claim-types.ts');
            expect(reads).not.toContain('docs/architecture.md');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('declares the whole of core/src for every suite that loads @factory-ai/core', () => {
        for (const suite of spawnSuites.filter((name) => readsOf(name).includes('core/src/'))) {
            expect(covered(manifest[suite] ?? [], 'core/src/'), suite).toBe(true);
        }
    });
});

describe('stripComments', () => {
    it('blanks whole-line comments, and keeps comment markers inside literals', () => {
        const text = "// a\n  /* b\n * c\n */ d\ne 'f // g' `h // i`";
        expect(stripComments(text)).toBe("\n\n\n d\ne 'f // g' `h // i`");
    });

    it('never strips from mid-line: a trailing comment, a regexp and a stray backtick keep their code', () => {
        expect(stripComments('foo(); // server/x.ts')).toContain('server/x.ts');
        expect(stripComments("/https?:\\/\\//.test(x); read('a/b.md')")).toContain("read('a/b.md')");
        const tick = "const r = /`/;\nconst t = `${root}/a/b.md`;\n/** doc */\nread('c/d.md');";
        expect(stripComments(tick)).toContain('a/b.md');
        expect(stripComments(tick)).toContain("read('c/d.md')");
        expect(stripComments('// see server/x.ts')).not.toContain('server/x.ts');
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
