import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The settings and integration route suites build the base app plus the area they test, never the whole `buildApp`:
 * the value-import closure of each excludes `server/src/app.ts`.
 */

const { importEdges } = (await import(new URL('../../scripts/import-edges.mjs', import.meta.url).href)) as {
    importEdges: (path: string, text: string) => { specifier: string; typeOnly: boolean }[];
};

const SERVER = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = resolve(SERVER, '..');
const APP = 'server/src/app.ts';

function resolveSpecifier(from: string, specifier: string): string | null {
    const base = resolve(ROOT, dirname(from), specifier.replace(/\.js$/, ''));
    for (const candidate of [`${base}.ts`, `${base}.tsx`, resolve(base, 'index.ts')]) {
        if (existsSync(candidate)) return relative(ROOT, candidate);
    }
    return null;
}

function closureOf(entry: string): Set<string> {
    const seen = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
        const file = queue.pop()!;
        if (seen.has(file)) continue;
        seen.add(file);
        for (const { specifier, typeOnly } of importEdges(file, readFileSync(resolve(ROOT, file), 'utf8'))) {
            if (typeOnly || !specifier.startsWith('.')) continue;
            const target = resolveSpecifier(file, specifier);
            if (target) queue.push(target);
        }
    }
    return seen;
}

const SETTINGS_SUITES =
    /\/(routes\.(batches|commerce|connection-credential|connections|env|executor-lifecycle|github-credential|integration-catalog|integrations|model-setup|onboarding-setup|org-|provider-connections|repo-skills|repos|skills-store|tasks|workflows)[^/]*|webhook[^/]*)\.test\.ts$/;

const suites = readdirSync(resolve(SERVER, 'test'))
    .map((name) => `server/test/${name}`)
    .filter((file) => SETTINGS_SUITES.test(file));

describe('settings route suites reach', () => {
    it('finds the settings suites', () => {
        expect(suites.length).toBeGreaterThanOrEqual(25);
    });

    it('the settings harness reaches no whole app', () => {
        expect(closureOf('server/test/harness-settings.ts').has(APP)).toBe(false);
    });

    it.each(suites)('%s does not reach app.ts', (suite) => {
        expect(closureOf(suite).has(APP)).toBe(false);
    });
});
