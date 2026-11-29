import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Every module in `core/src` must be exported by exactly one entry in `core/src/entries`, and
 * `core/package.json` must export exactly those entries. The server and web resolve
 * `@factory-ai/core/<entry>` to `core/dist/entries`, so a new file that no entry re-exports is invisible
 * to them, and the failure it produces — "module has no exported member" — reads exactly like a stale
 * `core/dist` or a source bug, which is the trap AGENTS.md warns about under "Build coupling".
 *
 * This is a set comparison between a directory listing and the entries' export lines, so it is not
 * expressible as a Biome/Grit pattern (those are per-file); it lives here beside the other
 * meta-tests instead, and fails with the name of the file that was forgotten.
 */

const dir = new URL('../src/', import.meta.url);
const entriesDir = new URL('entries/', dir);

const listing = (url: URL, prefix: string): string[] =>
    readdirSync(url, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
            ? listing(new URL(`${entry.name}/`, url), `${prefix}${entry.name}/`)
            : entry.name.endsWith('.ts')
              ? [`${prefix}${entry.name.replace(/\.ts$/, '')}`]
              : []
    );

// Modules that are re-exported by an entry, or are the internals of one module (`error-codes/*`).
const modules = listing(dir, '').filter((name) => !name.startsWith('entries/') && !name.startsWith('error-codes/'));
const entryNames = listing(entriesDir, '');
const entries = Object.fromEntries(
    entryNames.map((name) => [name, readFileSync(new URL(`${name}.ts`, entriesDir), 'utf8')])
);
const exporters = (module: string) => entryNames.filter((name) => entries[name]?.includes(`from '../${module}.js'`));

describe('core/src/entries', () => {
    it('exports every module in core/src from exactly one entry', () => {
        const unowned = modules.filter((name) => exporters(name).length === 0);
        const shared = modules.filter((name) => exporters(name).length > 1);
        expect({ unowned, shared }).toEqual({ unowned: [], shared: [] });
    });

    it('has modules and entries to check', () => {
        // Guards the assertions around it against a listing that silently went empty.
        expect(modules.length).toBeGreaterThan(0);
        expect(entryNames.length).toBeGreaterThan(0);
    });

    it('is the whole of the package exports, with no root entry', () => {
        const { exports } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
            exports: Record<string, { types: string; import: string }>;
        };
        expect(Object.keys(exports).sort()).toEqual(entryNames.map((name) => `./${name}`).sort());
        for (const name of entryNames) {
            expect(exports[`./${name}`]).toEqual({
                types: `./dist/entries/${name}.d.ts`,
                import: `./dist/entries/${name}.js`,
            });
        }
    });
});
