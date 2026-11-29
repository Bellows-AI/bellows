import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The value-import walk behind every reach test (`area-harness`, `area-reach.*`, `import-boundaries`), built on the
 * parser `scripts/import-edges.mjs` shares with the import graph and `test:changed`. A type-only import is stripped
 * before a test runs, so only a value edge couples a file to what it imports.
 */

const { importEdges } = (await import(new URL('../../scripts/import-edges.mjs', import.meta.url).href)) as {
    importEdges: (path: string, text: string) => { specifier: string; typeOnly: boolean }[];
};

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const APP = 'server/src/app.ts';

/** Route table snapshot, auth applied to every route, the error envelope: the only suites that build the real app. */
export const WHOLE_APP_SMOKE = [
    'server/test/app-routes.test.ts',
    'server/test/auth.enforcement.test.ts',
    'server/test/auth.route-role.test.ts',
    'server/test/routes.error-handler.test.ts',
];

/** The `.ts`/`.tsx` files under `dir` (repo-relative), recursively. */
export const sourceDir = (dir: string): string[] =>
    readdirSync(resolve(ROOT, dir), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
        .map((entry) => relative(ROOT, resolve(entry.parentPath, entry.name)));

/** The `*.test.ts` files directly in `server/test` whose base name matches `pattern`, smoke suites excluded. */
export const offlineSuites = (pattern: RegExp = /./): string[] =>
    sourceDir('server/test')
        .filter(
            (file) => /^server\/test\/[^/]+\.test\.ts$/.test(file) && pattern.test(file.slice('server/test/'.length))
        )
        .filter((file) => !WHOLE_APP_SMOKE.includes(file));

export function resolveSpecifier(from: string, specifier: string): string | null {
    const base = resolve(ROOT, dirname(from), specifier.replace(/\.js$/, ''));
    for (const candidate of [`${base}.ts`, `${base}.tsx`, resolve(base, 'index.ts')]) {
        if (existsSync(candidate)) return relative(ROOT, candidate);
    }
    return null;
}

const importsOfFile = new Map<string, string[]>();

/** The repo files `file` imports by value through a relative specifier. */
export function valueImportsOf(file: string): string[] {
    let imports = importsOfFile.get(file);
    if (imports === undefined) {
        imports = importEdges(file, readFileSync(resolve(ROOT, file), 'utf8'))
            .filter(({ specifier, typeOnly }) => !typeOnly && specifier.startsWith('.'))
            .flatMap(({ specifier }) => resolveSpecifier(file, specifier) ?? []);
        importsOfFile.set(file, imports);
    }
    return imports;
}

/** Every file `entry` loads through value imports, itself included. */
export function closureOf(entry: string): Set<string> {
    const seen = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
        const file = queue.pop()!;
        if (seen.has(file)) continue;
        seen.add(file);
        queue.push(...valueImportsOf(file));
    }
    return seen;
}
