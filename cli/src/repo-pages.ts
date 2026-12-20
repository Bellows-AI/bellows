import type { VisibleRepos } from './board.js';
import { PagedWalkError, walkPages } from './paged-walk.js';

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
    let first: RepoPage | undefined;
    // The walk's bound follows the largest total seen (the list can refresh between pages): no fixed ceiling,
    // no endless stream of fresh cursors.
    const walked = await walkPages<VisibleRepos['repos'][number], string>(
        (cursor) => get(cursor === null ? '/api/repos' : `/api/repos?cursor=${encodeURIComponent(cursor)}`),
        (raw) => {
            const page = repoPage(raw);
            first ??= page;
            return { items: page.repos, next: page.cursor, total: page.total, error: page.meta.error };
        },
        (cursor) => cursor
    ).catch((error: unknown) => {
        if (!(error instanceof PagedWalkError)) throw error;
        if (error.fault === 'repeated') throw new Error('the board repeated a repository page cursor');
        throw new Error(error.fault === 'past-total' ? PAGES_PAST_TOTAL : MALFORMED_PAGE);
    });
    const byName = new Map(walked.items.map((repo) => [`${repo.owner}/${repo.name}`, repo]));
    return {
        repos: [...byName.values()],
        installation: (first as RepoPage).installation,
        meta: { fetchedAt: (first as RepoPage).meta.fetchedAt, error: walked.error },
    };
}
