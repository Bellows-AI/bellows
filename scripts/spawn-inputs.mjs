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
 * `text` with its WHOLE-LINE comments blanked (line count kept): a line starting `//`, or a block comment starting
 * a line, through its closing `*` + `/`. Never strips from mid-line: without a real parser a regexp or template literal
 * could be mistaken for a comment and swallow code, so a trailing comment stays text. That over-selects, never under.
 */
export function stripComments(text) {
    let inBlock = false;
    return text
        .split('\n')
        .map((line) => {
            let rest = line;
            if (!inBlock) {
                const head = line.trimStart();
                if (head.startsWith('//')) return '';
                if (!head.startsWith('/*')) return line;
                inBlock = true;
                rest = head.slice(2);
            }
            const end = rest.indexOf('*/');
            if (end === -1) return '';
            inBlock = false;
            return rest.slice(end + 2);
        })
        .join('\n');
}
