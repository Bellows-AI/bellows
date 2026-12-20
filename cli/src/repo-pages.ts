import type { VisibleRepos } from './board.js';

/** One `GET /api/repos` answer: a page, the whole list's size and the next page's position (null on the last). */
interface RepoPage extends VisibleRepos {
    cursor: string | null;
    total: number;
}

const MALFORMED_PAGE = 'the board answered a malformed repository page';
const PAGES_PAST_TOTAL = 'the board kept answering repository pages past its own total';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** A page the CLI can use, or the named error: a malformed read is a failed read, never a partial list. */
function repoPage(raw: unknown): RepoPage {
    if (!isObject(raw) || !Array.isArray(raw.repos) || !isObject(raw.meta)) throw new Error(MALFORMED_PAGE);
    if (!Number.isSafeInteger(raw.total) || (raw.total as number) < 0) throw new Error(MALFORMED_PAGE);
    // A non-final page with no rows would never advance the count the bound divides by.
    if (!(raw.cursor === null || (typeof raw.cursor === 'string' && raw.repos.length > 0))) {
        throw new Error(MALFORMED_PAGE);
    }
    const nullableString = (value: unknown) => value === null || typeof value === 'string';
    if (Array.isArray(raw.meta) || !nullableString(raw.meta.error) || !nullableString(raw.meta.fetchedAt)) {
        throw new Error(MALFORMED_PAGE);
    }
    for (const row of raw.repos as unknown[]) {
        if (!isObject(row) || typeof row.owner !== 'string' || typeof row.name !== 'string') {
            throw new Error(MALFORMED_PAGE);
        }
    }
    return raw as unknown as RepoPage;
}

/** The board answers one page at a time; the CLI lists them all, so it follows the cursor to the end. */
export async function readEveryRepoPage(get: (path: string) => Promise<unknown>): Promise<VisibleRepos> {
    const first = repoPage(await get('/api/repos'));
    const byName = new Map(first.repos.map((repo) => [`${repo.owner}/${repo.name}`, repo]));
    let error = first.meta.error;
    const seen = new Set<string>();
    // The board's own count bounds the walk: no fixed ceiling, no endless stream of fresh cursors. The list can
    // refresh between pages, so the bound follows the largest total seen.
    let maxTotal = first.total;
    for (let cursor = first.cursor; cursor !== null; ) {
        if (seen.has(cursor)) throw new Error('the board repeated a repository page cursor');
        if (seen.size >= Math.ceil(maxTotal / first.repos.length) + 1) throw new Error(PAGES_PAST_TOTAL);
        seen.add(cursor);
        const page = repoPage(await get(`/api/repos?cursor=${encodeURIComponent(cursor)}`));
        for (const repo of page.repos) byName.set(`${repo.owner}/${repo.name}`, repo);
        error ??= page.meta.error;
        maxTotal = Math.max(maxTotal, page.total);
        cursor = page.cursor;
    }
    return {
        repos: [...byName.values()],
        installation: first.installation,
        meta: { fetchedAt: first.meta.fetchedAt, error },
    };
}
