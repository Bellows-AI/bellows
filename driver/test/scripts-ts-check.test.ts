import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPTS = fileURLToPath(new URL('../src/scripts/', import.meta.url));

const optedIn = (file: string): boolean =>
    readFileSync(join(SCRIPTS, file), 'utf8').split('\n', 3).includes('// @ts-check');

// `npm run typecheck` checks only the files that opt in, so a script that never does is untyped without a signal.
describe('driver container scripts carry // @ts-check', () => {
    const scripts = readdirSync(SCRIPTS).filter((file) => file.endsWith('.cjs'));

    it.each(scripts)('%s opts in', (file) => {
        expect(optedIn(file)).toBe(true);
    });
});
