/** The repository page's pure decision layer: the count line and the key. */

/** What an unmeasured fact says — never a zero, and never a bare dash with no text behind it. */
export const NOT_AVAILABLE = 'Not available';

export const repoKey = (repo: { owner: string; name: string }): string => `${repo.owner}/${repo.name}`;

const COUNT = new Intl.NumberFormat('en-US');

/** The list's count line: what a browse has shown of the tracked total, or what a search matched; null before an answer. */
export function repoCountText(read: {
    shown: number;
    total: number | null;
    matched: number | null;
    search: string;
}): string | null {
    if (read.total === null || read.matched === null) return null;
    if (read.search.trim() === '') return `${COUNT.format(read.shown)} of ${COUNT.format(read.total)} shown`;
    return `${COUNT.format(read.matched)} match · ${COUNT.format(read.shown)} shown`;
}
