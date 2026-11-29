import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * A DOM suite mounts the page under test, not the whole SPA: `web/test/dom.tsx` must not reach
 * `App.tsx`, or a change to any panel selects every DOM suite. Only the suites that cover routing
 * and the shell import `web/test/dom-app.tsx`, which does.
 */
const WEB = new URL('../', import.meta.url).pathname;
const APP = 'web/src/App.tsx';
const WHOLE_APP_SUITES = [
    'web/test/onboarding-steps.dom.test.tsx',
    'web/test/navigation.dom.test.tsx',
    'web/test/auth.dom.test.tsx',
];

const walk = (dir: string): string[] =>
    readdirSync(`${WEB}${dir}`, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
        .map((entry) =>
            `web/${dir}/${entry.parentPath.slice(`${WEB}${dir}`.length + 1)}/${entry.name}`.replace('//', '/')
        );

const SCRIPT = new URL('../../scripts/import-graph.mjs', import.meta.url).href;
const { buildGraph } = (await import(/* @vite-ignore */ SCRIPT)) as {
    buildGraph: (texts: Record<string, string>) => { files: string[]; imports: Map<string, string[]> };
};

const graph = buildGraph(
    Object.fromEntries(
        [...walk('src'), ...walk('test')].map((file) => [file, readFileSync(`${WEB}../${file}`, 'utf8')])
    ) as Record<string, string>
);

function closure(file: string): Set<string> {
    const seen = new Set([file]);
    const queue = [file];
    while (queue.length > 0) {
        for (const next of graph.imports.get(queue.pop()!) ?? []) {
            if (!seen.has(next)) {
                seen.add(next);
                queue.push(next);
            }
        }
    }
    return seen;
}

const domSuites = graph.files.filter((file) => file.endsWith('.dom.test.tsx'));

describe('DOM suites reach', () => {
    it('finds the suites and the app', () => {
        expect(domSuites.length).toBeGreaterThan(40);
        expect(graph.files).toContain(APP);
    });

    it('the whole-app suites reach App', () => {
        for (const suite of WHOLE_APP_SUITES) expect(closure(suite).has(APP), suite).toBe(true);
    });

    it('no other DOM suite reaches App through its value imports', () => {
        const reaching = domSuites.filter((suite) => !WHOLE_APP_SUITES.includes(suite) && closure(suite).has(APP));
        expect(reaching).toEqual([]);
    });
});
