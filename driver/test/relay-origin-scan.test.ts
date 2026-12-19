import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Biome does not reach `docker/executor-common/`, so this is the relay-side twin of
 * `lint/no-origin-prefix-match.grit`: keep the two rules in step. A URL, origin or base is compared through
 * `sameOrigin` in `forward-rules.cjs`, never by prefix or substring. A literal starting with `/` is a path check.
 */
const COMMON = join(dirname(fileURLToPath(import.meta.url)), '../../docker/executor-common');
const RECEIVER = String.raw`[\w.$\]\)]*(?:url|origin|base|host)\w*`;
const MATCHERS = [
    new RegExp(String.raw`\b${RECEIVER}\s*\.\s*(?:startsWith|includes)\s*\((?!\s*['"\x60]/)`, 'i'),
    new RegExp(String.raw`\.\s*(?:startsWith|includes)\s*\(\s*['"\x60](?:https?:|[^'"\x60]*:[0-9]+)`),
];

const withoutComments = (text: string): string =>
    text
        .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
        .replace(/(^|[^:'"\x60])\/\/.*$/gm, '$1');

/** The source lines that match a URL, origin, base or host by prefix or substring. */
export function prefixMatches(text: string): string[] {
    return withoutComments(text)
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => MATCHERS.some((matcher) => matcher.test(line)));
}

const relayFiles = readdirSync(COMMON).filter(
    (name) => /relay.*\.cjs$/.test(name) || name === 'gateway-client.cjs' || name === 'forward-rules.cjs'
);
const source = (name: string): string => readFileSync(join(COMMON, name), 'utf8');

describe('the relay origin scan', () => {
    it.each([
        "if (pair.url.startsWith('http://gateway')) go();",
        "if (baseUrl.includes(':8081')) go();",
        'if (origin.startsWith(expected)) go();',
        "if (target.startsWith('https://x')) go();",
    ])('flags a prefix or substring match on a base URL: %s', (line) => {
        expect(prefixMatches(line)).toEqual([line]);
    });

    it.each([
        'if (sameOrigin(pair.url, expected)) go();',
        "if (req.url.split('?')[0] === GRAPHQL_PATH) go();",
        "if (!path.startsWith('/')) go();",
        "if (!url.startsWith('/')) go();",
        "// baseUrl.startsWith('http://x') is banned",
    ])('passes a parsed-origin comparison and a path prefix: %s', (line) => {
        expect(prefixMatches(line)).toEqual([]);
    });

    it('scans the relays and the shared rules', () => {
        expect(relayFiles).toEqual(expect.arrayContaining(['gh-relay.cjs', 'model-relay.cjs', 'forward-rules.cjs']));
    });

    it.each(relayFiles)('the relays use the shared forward rules and match nothing: %s', (name) => {
        expect(prefixMatches(source(name))).toEqual([]);
    });

    it.each(['gh-relay.cjs', 'model-relay.cjs'])('%s requires forward-rules.cjs and declares no header set', (name) => {
        const text = source(name);
        expect(text).toContain("require('./forward-rules.cjs')");
        expect(text).not.toMatch(/new Set\(\s*\[[^\]]*'authorization'/);
    });
});
