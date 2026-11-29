// The spawn tier's input manifest (`vitest.spawn-inputs.json`): which repo paths a spawning suite reads,
// so `scripts/test-changed.mjs` can run it only when one of them, or the suite itself, changed.

/** The regular expression for a declared input: an exact path, a directory (`dir/` or `dir`), or a glob. */
function patternOf(pattern) {
    if (pattern.includes('*')) {
        const body = pattern
            .split('**')
            .map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'))
            .join('.*');
        return new RegExp(`^${body}$`);
    }
    const dir = pattern.replace(/\/$/, '').replace(/[.+^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^${dir}(/.*)?$`);
}

/** Whether the declared `pattern` covers the repo-relative `file`. */
export const inputMatches = (pattern, file) => patternOf(pattern).test(file);

/**
 * `text` with its line and block comments blanked (newlines kept). String and template literals are walked so a
 * `//` or `/*` inside one stays; a quote inside a regexp literal can only leave a comment unstripped, never drop code.
 */
export function stripComments(text) {
    let out = '';
    let i = 0;
    while (i < text.length) {
        const char = text[i];
        const next = text[i + 1];
        if (char === '/' && next === '/') {
            while (i < text.length && text[i] !== '\n') i++;
        } else if (char === '/' && next === '*') {
            const end = text.indexOf('*/', i + 2);
            const stop = end === -1 ? text.length : end + 2;
            out += text.slice(i, stop).replace(/[^\n]/g, ' ');
            i = stop;
        } else if (char === '"' || char === "'" || char === '`') {
            let j = i + 1;
            while (j < text.length && text[j] !== char && (char === '`' || text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1;
            out += text.slice(i, j + 1);
            i = j + 1;
        } else {
            out += char;
            i++;
        }
    }
    return out;
}
