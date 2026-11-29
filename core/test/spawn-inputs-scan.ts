import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const { stripComments } = (await import(
    /* @vite-ignore */ new URL('../../scripts/spawn-inputs.mjs', import.meta.url).href
)) as {
    stripComments: (text: string) => string;
};

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** Where a script named by bare file name (`containerScript('x.cjs')`) lives. */
const SCRIPT_DIRS = ['driver/src/scripts', 'scripts'];
/** What `@factory-ai/core/<entry>` resolves to for a reader: core/dist, which bundles all of core/src. */
const CORE_ENTRY = 'core/src/';
const SCRIPT_NAME = /^[\w.-]+\.(?:sh|cjs|mjs)$/;
const LITERAL = /(['"])((?:\\.|(?!\1)[^\\\n])+)\1/g;
const TEMPLATE = /`((?:\\.|[^`\\])*)`/g;
const EXPRESSION = /\$\{[^}]*\}/;
const CALL = /\b(?:join|resolve)\(((?:[^()]|\([^()]*\))*)\)/g;
/** What a path literal can look like: no spaces, quotes or regexp syntax. */
const PATHLIKE = /^[\w@.+/-]{1,200}$/;

const SKIPPED = /(?:^|\/)(?:node_modules|\.git|\.factory|dist|artifacts)(?:\/|$)/;
const inRepo = (path: string) => path.startsWith(ROOT) && !SKIPPED.test(relative(ROOT, path));
const rel = (path: string) => relative(ROOT, path);
const kinds = new Map<string, 'file' | 'dir' | 'none'>();
const kindOf = (path: string) => {
    let kind = kinds.get(path);
    if (kind === undefined) {
        kind = !existsSync(path) ? 'none' : statSync(path).isFile() ? 'file' : 'dir';
        kinds.set(path, kind);
    }
    return kind;
};
const isFile = (path: string) => kindOf(path) === 'file';

/** The files a relative import, `require` or `import()` specifier of `file` can resolve to. */
function importTargets(file: string, text: string): string[] {
    const found: string[] = [];
    const specifiers =
        /(?:\bfrom|\bimport\s*\(?|require\(|vi\.(?:mock|doMock|importActual|importMock|unmock)\()\s*['"](\.[^'"]*)['"]/g;
    for (const [, specifier = ''] of text.matchAll(specifiers)) {
        const target = resolve(dirname(file), specifier.replace(/\.js$/, ''));
        for (const candidate of [
            `${target}.ts`,
            `${target}.tsx`,
            join(target, 'index.ts'),
            resolve(dirname(file), specifier),
        ]) {
            if (isFile(candidate)) found.push(candidate);
        }
    }
    return found;
}

/** The module closure of `suite` over relative imports: the suite, its test helpers and the sources they load. */
const texts = new Map<string, string>();
const textOf = (file: string): string => {
    let text = texts.get(file);
    if (text === undefined) {
        text = readFileSync(file, 'utf8');
        texts.set(file, text);
    }
    return text;
};
const named = new Map<string, string[]>();
/** The repo paths `file` names by literal, resolved from it. */
function namedFrom(file: string): string[] {
    let found = named.get(file);
    if (found === undefined) {
        const text = stripComments(textOf(file));
        const paths = new Set(stringsOf(text).flatMap((value) => pathsNamedBy(value, file)));
        if (/from\s+'@factory-ai\/core\/[\w-]+'/.test(text)) paths.add(CORE_ENTRY); // resolved through core/dist
        found = [...paths];
        named.set(file, found);
    }
    return found;
}

function closureOf(suite: string): string[] {
    const seen = new Set<string>();
    const queue = [join(ROOT, suite)];
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
        if (seen.has(file) || !/\.(?:tsx?|mjs|cjs)$/.test(file)) continue;
        seen.add(file);
        queue.push(...importTargets(file, textOf(file)));
    }
    return [...seen];
}

interface Spelled {
    value: string;
    /** Spelled as an argument of `join(root, …)`: relative to the repo root, whatever its shape. */
    rooted: boolean;
}
const ROOT_NAME = /^(?:root|repo\w*|ROOT|REPO\w*)$/;

/** Every string a file spells that could name a path: its literals, and the joined arguments of `join`/`resolve`. */
function stringsOf(text: string): Spelled[] {
    const out: Spelled[] = [];
    for (const [, , body = ''] of text.matchAll(LITERAL))
        if (!body.includes('${')) out.push({ value: body, rooted: false });
    for (const [, body = ''] of text.matchAll(TEMPLATE)) {
        const parts = body.split(EXPRESSION);
        const [head = '', next = ''] = parts;
        if (parts.length === 1) out.push({ value: body, rooted: false });
        else if (head.includes('/')) out.push({ value: head.slice(0, head.lastIndexOf('/') + 1), rooted: false });
        else if (head === '' && next.startsWith('/')) {
            // `${ROOT}/x.sh` is one file; `${ROOT}/dir/${name}` reads the directory of its static prefix.
            const tail = next.slice(1);
            if (parts.length === 2) out.push({ value: tail, rooted: true });
            else if (tail.includes('/')) out.push({ value: tail.slice(0, tail.lastIndexOf('/') + 1), rooted: true });
        }
    }
    for (const [, args = ''] of text.matchAll(CALL)) {
        const parts = [...args.matchAll(LITERAL)].map(([, , body = '']) => body);
        if (parts.some((part) => part.includes('${')) || parts.length === 0) continue;
        const rooted = ROOT_NAME.test(args.split(',')[0]?.trim() ?? '');
        if (parts.length > 1 || rooted) out.push({ value: parts.join('/'), rooted });
    }
    return out;
}

/** The existing repo paths one string could name when read from `file`; a directory is reported as `dir/`, whole. */
function pathsNamedBy({ value, rooted }: Spelled, file: string): string[] {
    if (!PATHLIKE.test(value)) return [];
    const candidates: string[] = [];
    if (SCRIPT_NAME.test(value)) candidates.push(...SCRIPT_DIRS.map((dir) => join(ROOT, dir, value)));
    if (/^\.\.?\//.test(value) || value.includes('/'))
        candidates.push(resolve(dirname(file), value), resolve(file, value)); // `join(fileURLToPath(import.meta.url), '..')` starts at the file
    if (rooted || value.includes('/')) candidates.push(resolve(ROOT, value));
    const out: string[] = [];
    for (const path of candidates) {
        if (!inRepo(path) || kindOf(path) === 'none') continue;
        if (isFile(path)) out.push(rel(path));
        else if (
            (rooted || value.endsWith('/')) &&
            !join(ROOT, rel(file)).startsWith(`${path}/`) &&
            path !== ROOT.replace(/\/$/, '')
        ) {
            out.push(`${rel(path)}/`);
        }
    }
    return out;
}

/** Scripts a read script sources or requires from its own directory, by bare name. */
function sourcedBy(script: string): string[] {
    const text = textOf(join(ROOT, script));
    return [...text.matchAll(/[\w.-]+\.(?:sh|cjs|mjs)\b/g)]
        .map(([name = '']) => join(dirname(join(ROOT, script)), name))
        .filter((path) => isFile(path) && rel(path) !== script)
        .map(rel);
}

/** The module closure of a suite, as repo-relative paths: what its imports load. */
export const closureFiles = (suite: string): string[] => closureOf(suite).map(rel).sort();

/**
 * Every repo path a suite, its helpers and the sources it loads read by literal path, and the scripts those source.
 * A directory read is `dir/`, never the files present today: a file added later is read too.
 */
export function readsOf(suite: string): string[] {
    const reads = new Set<string>();
    for (const file of closureOf(suite)) for (const path of namedFrom(file)) reads.add(path);
    const queue = [...reads];
    for (let script = queue.pop(); script !== undefined; script = queue.pop()) {
        if (!/\.(?:sh|cjs|mjs)$/.test(script)) continue;
        for (const next of sourcedBy(script)) {
            if (!reads.has(next)) {
                reads.add(next);
                queue.push(next);
            }
        }
    }
    return [...reads].sort();
}
