import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** The shared parser over the real tracked tree, read with the real `git ls-files` (so it lives in the spawn tier). */
interface Edges {
    importEdges: (path: string, text: string) => { specifier: string }[];
    relativeCandidates: (file: string, specifier: string) => string[];
}
const SCRIPTS = new URL('../../scripts/', import.meta.url);
const { importEdges, relativeCandidates } = (await import(new URL('import-edges.mjs', SCRIPTS).href)) as Edges;
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

describe('importEdges over the tracked tree', () => {
    it('finds every edge the old regex found that resolves to a tracked file', () => {
        const tracked = execFileSync('git', ['-C', ROOT, 'ls-files', '*.ts', '*.tsx'], { encoding: 'utf8' })
            .split('\n')
            .filter(Boolean);
        const texts: Record<string, string> = {};
        for (const file of tracked) {
            try {
                texts[file] = readFileSync(`${ROOT}${file}`, 'utf8');
            } catch {
                // deleted in the tree
            }
        }
        const known = new Set(Object.keys(texts));
        // The regex also matched import text inside strings and comments; those name no file.
        // A file naming itself in a comment is no edge either.
        const resolves = (file: string, specifier: string) =>
            relativeCandidates(file, specifier).some((candidate) => candidate !== file && known.has(candidate));
        const dropped: string[] = [];
        for (const [file, text] of Object.entries(texts)) {
            const found = new Set(importEdges(file, text).map((edge) => edge.specifier));
            for (const [, specifier] of text.matchAll(/(?:from|import\()\s*['"](\.[^'"]*)['"]/g)) {
                if (!found.has(specifier ?? '') && resolves(file, specifier ?? ''))
                    dropped.push(`${file}: ${specifier}`);
            }
        }
        expect(dropped).toEqual([]);
    });
});
