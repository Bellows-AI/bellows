import type { VisibleRepos } from './board.js';

/** One `GET /api/repos` answer: a page and the next page's position (null on the last). */
interface RepoPage extends VisibleRepos {
    cursor: string | null;
}

/** The board answers one page at a time; the CLI lists them all, so it follows the cursor to the end. */
export async function readEveryRepoPage(get: (path: string) => Promise<unknown>): Promise<VisibleRepos> {
    const first = (await get('/api/repos')) as RepoPage;
    const byName = new Map(first.repos.map((repo) => [`${repo.owner}/${repo.name}`, repo]));
    let error = first.meta.error;
    const seen = new Set<string>();
    for (let cursor = first.cursor; cursor !== null; ) {
        if (seen.has(cursor)) throw new Error('the board repeated a repository page cursor');
        seen.add(cursor);
        const page = (await get(`/api/repos?cursor=${encodeURIComponent(cursor)}`)) as RepoPage;
        for (const repo of page.repos) byName.set(`${repo.owner}/${repo.name}`, repo);
        error ??= page.meta.error;
        cursor = page.cursor;
    }
    return {
        repos: [...byName.values()],
        installation: first.installation,
        meta: { fetchedAt: first.meta.fetchedAt, error },
    };
}
