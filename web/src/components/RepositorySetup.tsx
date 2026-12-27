import type { ReactNode, RefObject } from 'react';
import type { InstallationRepo } from '../api/useRepos.js';
import { Icon } from './Icon.js';
import { Skeleton } from './Skeleton.js';
import { StateNote } from './StateNote.js';
import { commitDate } from '../format.js';
import { NOT_AVAILABLE, repoKey } from './repository-setup.js';
import { ScrollRegion } from './ScrollRegion.js';
import { useEndReached } from './use-end-reached.js';

/**
 * The presentational halves of the repository page: the notices over the list, the searchable
 * tracked-repository table, and the selected repository's environment detail.
 *
 * Hooks-free and fetch-free by the PageHeader contract, so a static render is a complete render;
 * the sentences are pinned in repository-setup.render.test.tsx. The board tracks repositories, it
 * does not check them out, so nothing here states a selection, a clone or a size.
 */

/** An unreported fact, in words (never `0`, never a bare dash). */
function NotAvailable() {
    return <span className="repo-na">{NOT_AVAILABLE}</span>;
}

type Installation = { account: string | null; repositorySelection: 'all' | 'selected' | null } | null;

export interface RepositoryListNoticesProps {
    cachedError: string | null;
    /** When the cached list was fetched — shown beside the cached warning, never faked. */
    fetchedAt?: string | null;
    /**
     * The list's hard failure with no rows in hand. Stated here because an absent list is not an empty
     * one; the first read's loading is the list's own skeleton, below the search field.
     */
    listNotice: { state: 'error'; text: string } | null;
}

/** The installation line's sentence, or null when there is no installation to name yet. */
function installationNote(installation: Installation): string | null {
    if (!installation) return null;
    const scope = installation.repositorySelection
        ? ` — access to ${installation.repositorySelection} repositories`
        : '';
    return `Installation: ${installation.account ?? 'GitHub App'}${scope}.`;
}

/** The header's one muted line: the organization and the GitHub installation it reads from. */
export function RepositoryHeaderMeta({
    organization,
    installation,
}: {
    organization: string | null;
    installation: Installation;
}) {
    const parts = [organization ? `Organization: ${organization}` : null, installationNote(installation)];
    const line = parts.filter(Boolean).join(' · ');
    return line ? <span className="muted">{line}</span> : null;
}

export function RepositoryListNotices({ cachedError, fetchedAt, listNotice }: RepositoryListNoticesProps) {
    return (
        <>
            {listNotice ? <StateNote state="error">{listNotice.text}</StateNote> : null}
            {cachedError ? (
                <StateNote state="error">
                    Showing a cached list{fetchedAt ? ` from ${commitDate(fetchedAt)}` : ''}: {cachedError}
                </StateNote>
            ) : null}
        </>
    );
}

export interface RepositorySetupListProps {
    /** The rows the server search has loaded so far, in its order. */
    shown: readonly InstallationRepo[];
    search: string;
    onSearch: (query: string) => void;
    configured: string | null;
    onConfigure: (key: string) => void;
    /** A successful response arrived: only then may "no match" be stated. */
    loaded: boolean;
    /** The first read is in flight with nothing to show: the list's place holds a skeleton, never above the search. */
    firstRead: boolean;
    /** The count line beside the search; null before the search answered. */
    countText: string | null;
    /** The next page: the end sentinel and its failure. */
    more: { hasMore: boolean; loadingMore: boolean; error: string | null; onEnd: () => void; onRetry: () => void };
}

/** One repository's row: identity, branch and Configure. */
function RepositoryRow({
    repo,
    configured,
    onConfigure,
}: { repo: InstallationRepo } & Pick<RepositorySetupListProps, 'configured' | 'onConfigure'>) {
    const key = repoKey(repo);
    return (
        <tr className={configured === key ? 'repo-row-configured' : undefined}>
            <td data-label="Repository">
                <span className="repo-name" title={key}>
                    <Icon name="repo" />
                    {key}
                </span>{' '}
                <span className="muted">{repo.private ? 'Private' : 'Public'}</span>
            </td>
            <td data-label="Branch">
                <span className="repo-branch">
                    <Icon name="git-branch" />
                    {repo.defaultBranch ?? <NotAvailable />}
                </span>
            </td>
            <td>
                <button type="button" aria-current={configured === key} onClick={() => onConfigure(key)}>
                    Configure
                    <Icon name="chevron-right" />
                </button>
            </td>
        </tr>
    );
}

/** The list's empty postures: no match for the query, or an installation that reports nothing. */
function RepositoryListEmpty({ loaded, search }: { loaded: boolean; search: string }) {
    if (!loaded) return null;
    if (search.trim() !== '') return <StateNote state="empty">No repositories match “{search}”</StateNote>;
    return (
        <StateNote state="empty">
            This GitHub App is not installed on any repositories yet. Ask an administrator to update the installation on
            GitHub.
        </StateNote>
    );
}

export function RepositorySetupList({
    shown,
    search,
    onSearch,
    configured,
    onConfigure,
    loaded,
    firstRead,
    countText,
    more,
}: RepositorySetupListProps) {
    const endRef = useEndReached(more.onEnd, more.hasMore && !more.loadingMore && more.error === null);
    return (
        <section aria-label="Tracked repositories">
            <div className="repo-search">
                <label htmlFor="repo-setup-search" className="visually-hidden">
                    Search repositories
                </label>
                <span className="search-field">
                    <Icon name="search" />
                    <input
                        id="repo-setup-search"
                        className="field"
                        type="text"
                        placeholder="Search repositories"
                        value={search}
                        onChange={(e) => onSearch(e.target.value)}
                    />
                </span>
                {search ? (
                    <button type="button" onClick={() => onSearch('')}>
                        Clear search
                    </button>
                ) : null}
                {countText === null ? null : (
                    <span className="muted" role="status">
                        {countText}
                    </span>
                )}
            </div>
            {shown.length ? (
                <>
                    <ScrollRegion className="table-wrap" aria-label="Repositories">
                        <table className="data data-compact repo-table">
                            <thead>
                                <tr>
                                    <th scope="col">Repository</th>
                                    <th scope="col">Branch</th>
                                    <th scope="col">
                                        <span className="visually-hidden">Configure</span>
                                    </th>
                                </tr>
                            </thead>
                            <tbody>
                                {shown.map((repo) => (
                                    <RepositoryRow
                                        key={repoKey(repo)}
                                        repo={repo}
                                        configured={configured}
                                        onConfigure={onConfigure}
                                    />
                                ))}
                            </tbody>
                        </table>
                    </ScrollRegion>
                    {more.error !== null ? (
                        <p className="repo-list-end" role="alert">
                            Couldn’t load more: {more.error}{' '}
                            <button type="button" onClick={more.onRetry}>
                                Retry
                            </button>
                        </p>
                    ) : more.hasMore ? (
                        <div ref={endRef} className="repo-list-end" role="status">
                            {more.loadingMore ? 'Loading more…' : null}
                        </div>
                    ) : null}
                </>
            ) : firstRead ? (
                <Skeleton shape="rows" label="Loading repositories…" />
            ) : (
                <RepositoryListEmpty loaded={loaded} search={search} />
            )}
        </section>
    );
}

export interface RepositoryConfigDetailProps {
    /** The configured repository, or null — nothing renders before a choice. */
    repo: { owner: string; name: string } | null;
    /** Focus target for the configure handoff; the page moves focus, never the component. */
    headingRef?: RefObject<HTMLHeadingElement | null>;
    children?: ReactNode;
}

/**
 * The selected repository's environment detail, below the table. The scope truth — what it applies
 * to, who may edit it, the precedence order — renders in the mounted editor's head (the shared
 * ConfigurationScope, issue 180), which arrives as children, so a save's echoed rows and its confirmation survive.
 */
export function RepositoryConfigDetail({ repo, headingRef, children }: RepositoryConfigDetailProps) {
    if (!repo) return null;
    return (
        <section className="panel repo-detail">
            <h2 ref={headingRef} tabIndex={-1}>
                Selected repository: {repoKey(repo)}
            </h2>
            {children}
        </section>
    );
}
