import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** The job-family route suites build the job-family harness, so none of them reaches the whole app. */

const { importEdges } = (await import(new URL('../../scripts/import-edges.mjs', import.meta.url).href)) as {
    importEdges: (path: string, text: string) => { specifier: string; typeOnly: boolean }[];
};

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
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

const SUITES = [
    'agent-default',
    'agent-title',
    'artifacts-read',
    'artifacts',
    'attachment-content',
    'attachments',
    'gate-log',
    'ingest',
    'job-conclusion',
    'job-gate-runs',
    'job-phase-checkpoints',
    'job-pr-operations',
    'job-preflight',
    'job-title',
    'operation-receipts',
    'restore',
].map((name) => `server/test/routes.${name}.test.ts`);

describe('job-family reach', () => {
    it('the job-family harness does not reach app.ts', () => {
        expect(closureOf('server/test/harness-job-family.ts').has(APP)).toBe(false);
    });

    it.each(SUITES)('%s does not reach app.ts', (suite) => {
        expect(closureOf(suite).has(APP)).toBe(false);
    });
});
