import { ADMIN_ROLE } from '@factory-ai/core/contract';
import { useEffect, useRef, useState } from 'react';
import { type UseRepoSearch, useRepoSearch } from '../api/useRepoSearch.js';
import type { EnvVarView, UseEnv } from '../api/useEnv.js';
import { DraftReturnBanner } from '../components/DraftReturnBanner.js';
import { PageHeader } from '../components/PageHeader.js';
import { useUnsavedChanges } from '../components/UnsavedChangesDialog.js';
import {
    RepositoryConfigDetail,
    RepositoryHeaderMeta,
    RepositoryListNotices,
    type RepositoryListNoticesProps,
    RepositorySetupList,
} from '../components/RepositorySetup.js';
import { repoCountText } from '../components/repository-setup.js';
import { EnvVarsSection } from '../panels/EnvVarsSection.js';
import { useSettingsPage } from './SettingsLayout.js';
import { Skeleton } from '../components/Skeleton.js';
import { StateNote } from '../components/StateNote.js';

/** The list's transient postures, worded like the page has always worded them: a load in flight
 * says so, and a hard failure is named rather than rendered as an empty list. */
function listNoticeOf(found: UseRepoSearch): RepositoryListNoticesProps['listNotice'] {
    if (found.status === 'error') return { state: 'error', text: `Could not reach GitHub: ${found.error}` };
    return null;
}

/**
 * The configured repository's environment variables: a loading line while the org-wide env read is
 * still in flight, or the summary once it has landed. Split out of `SettingsRepositoriesPage` so
 * its own loading/data check does not add to the page's cognitive complexity.
 */
function ConfiguredRepoEnv({
    configured,
    owner,
    name,
    scope,
    env,
    readOnly,
}: {
    configured: string;
    owner: string;
    name: string;
    scope: { vars: EnvVarView[] } | undefined;
    env: UseEnv;
    /** A repository scope reaches every member's runs, so only an admin writes it (`PUT /api/env/repo`). */
    readOnly: boolean;
}) {
    if (env.loading && !env.data) return <Skeleton shape="rows" label="Loading environment…" />;
    if (!env.data) return null;
    return (
        <EnvVarsSection
            key={configured}
            title={configured}
            monoTitle
            vars={scope?.vars ?? []}
            onSave={(vars) => env.saveRepo({ owner, name }, vars)}
            draftId={`repo:${configured}`}
            draftLabel={configured}
            readOnly={readOnly}
        />
    );
}

/**
 * The configured-repository detail: which repository is open and the focus handoff. Split out of
 * `SettingsRepositoriesPage` to keep its own state out of the page body. Switching away from a
 * repository whose inline editor holds a dirty draft asks first: the switch remounts the editor,
 * so it happens only after the reader chose Discard changes.
 */
function useConfiguredRepoDetail() {
    const [configured, setConfigured] = useState<string | null>(null);
    const headingRef = useRef<HTMLHeadingElement | null>(null);
    const guard = useUnsavedChanges();

    const configure = async (next: string) => {
        const draft = configured && next !== configured ? guard?.dirtyDraft(`repo:${configured}`) : null;
        if (draft && guard && !(await guard.confirmDiscard(draft))) return;
        setConfigured(next);
    };

    // The handoff: the detail opens below the full-width table, so Configure moves the reader
    // there and the focus follows at every width.
    useEffect(() => {
        if (!configured) return;
        headingRef.current?.focus();
    }, [configured]);

    return { configured, headingRef, configure };
}

/**
 * The Repositories section of the settings tree: the repositories this board tracks, and the
 * organization-wide environment of one of them. Configuration needs no per-member state — the
 * repository env scope is organization-wide and any member edits it; the server validates
 * installation visibility. The variables editor's dirty draft rides the area's unsaved-change
 * guard (issue 182), so leaving the page or switching repositories meets the one discard
 * confirmation.
 */
export function SettingsRepositoriesPage() {
    const { env, session, repos } = useSettingsPage();
    const [search, setSearch] = useState('');
    const { configured, headingRef, configure } = useConfiguredRepoDetail();
    const found = useRepoSearch(search, true);
    // Only the first read stands a skeleton in the list; a later search keeps its place quiet.
    const answered = useRef(false);
    if (found.status !== 'loading') answered.current = true;
    const [owner, name] = configured?.split('/') ?? [];
    const scope = env.data?.repos.find((s) => s.owner === owner && s.name === name);

    return (
        <>
            <PageHeader
                eyebrow="Settings"
                title="Repositories"
                description="Tracked repositories and their environment."
                meta={
                    session || repos.data?.installation ? (
                        <RepositoryHeaderMeta
                            organization={session?.organization.name ?? null}
                            installation={repos.data?.installation ?? null}
                        />
                    ) : undefined
                }
            />
            <DraftReturnBanner />
            {env.error ? <StateNote state="error">{env.error}</StateNote> : null}
            <RepositoryListNotices
                cachedError={repos.data?.meta.error ?? null}
                fetchedAt={repos.data?.meta.fetchedAt ?? null}
                listNotice={listNoticeOf(found)}
            />
            <RepositorySetupList
                shown={found.repos}
                search={search}
                onSearch={setSearch}
                configured={configured}
                onConfigure={configure}
                loaded={found.status === 'ready'}
                firstRead={found.status === 'loading' && !answered.current}
                countText={repoCountText({
                    shown: found.repos.length,
                    total: found.total,
                    matched: found.matched,
                    search,
                })}
                more={{
                    hasMore: found.hasMore,
                    loadingMore: found.loadingMore,
                    error: found.status === 'ready' ? found.error : null,
                    onEnd: found.loadMore,
                    onRetry: found.retry,
                }}
            />
            <RepositoryConfigDetail repo={configured && owner && name ? { owner, name } : null} headingRef={headingRef}>
                {configured && owner && name ? (
                    <ConfiguredRepoEnv
                        configured={configured}
                        owner={owner}
                        name={name}
                        scope={scope}
                        env={env}
                        readOnly={session?.role !== ADMIN_ROLE}
                    />
                ) : null}
            </RepositoryConfigDetail>
        </>
    );
}
