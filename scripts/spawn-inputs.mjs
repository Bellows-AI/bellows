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
