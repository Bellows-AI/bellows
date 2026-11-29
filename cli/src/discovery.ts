import type { VisibleRepos } from './board.js';
import type { WorkspaceView } from './workspace-view.js';

/**
 * The data a discovery command reports, joined from the board's own reads. Pure: nothing here
 * calls the board, and nothing a discovery command calls writes — no sync, no provisioning.
 */

export interface RepoRow {
    repo: string;
    private: boolean;
    defaultBranch: string | null;
}

export interface RepoDiscovery {
    repos: RepoRow[];
    /** The board's named reason the list may be stale or empty, else null. */
    error: string | null;
    fetchedAt: string | null;
}

/** The repositories the board tracks, as the board lists them. */
export function repoDiscovery(visible: VisibleRepos): RepoDiscovery {
    return {
        repos: visible.repos.map((repo) => ({
            repo: `${repo.owner}/${repo.name}`,
            private: repo.private,
            defaultBranch: repo.defaultBranch,
        })),
        error: visible.meta.error,
        fetchedAt: visible.meta.fetchedAt,
    };
}

export interface ExecutorRow {
    /** The `--executor-scope` value that selects it. */
    scope: 'user' | 'org';
    name: string;
    type: string;
    /** The model the profile is configured with; null means it runs on the agent's own default. */
    model: string | null;
    /** The runner class its tasks run on; null means the driver's default. A personal profile never names one. */
    runnerClass: string | null;
    suspended: boolean;
    /** Why the provider migration suspended the row; present only on such a row. */
    suspendedReason?: string;
    /** The provider connection the row runs on; absent only on a row the provider migration suspended. */
    providerConnectionId?: string;
    /** The connection's name, provider and scope — absent when the caller may not see the connection. */
    providerConnectionName?: string;
    providerConnectionProvider?: string;
    providerConnectionScope?: 'org' | 'personal';
    /** Present (true) when pasted config credentials or endpoints take precedence over the connection. */
    configOverridesConnection?: true;
    /** The caller's resolved default: what a task naming no executor gets. */
    default: boolean;
}

/** Personal profiles, then the org's, each with its selection scope; credentials never ride along. */
export function executorDiscovery(workspace: WorkspaceView): { executors: ExecutorRow[] } {
    const row = (scope: ExecutorRow['scope'], profile: WorkspaceView['orgExecutors'][number]): ExecutorRow => ({
        scope,
        name: profile.name,
        type: profile.type,
        model: profile.model ?? null,
        runnerClass: profile.runnerClass ?? null,
        suspended: profile.suspended === true,
        ...(profile.suspendedReason ? { suspendedReason: profile.suspendedReason } : {}),
        ...(profile.providerConnectionId ? { providerConnectionId: profile.providerConnectionId } : {}),
        ...(profile.providerConnectionName ? { providerConnectionName: profile.providerConnectionName } : {}),
        ...(profile.providerConnectionProvider
            ? { providerConnectionProvider: profile.providerConnectionProvider }
            : {}),
        ...(profile.providerConnectionScope ? { providerConnectionScope: profile.providerConnectionScope } : {}),
        ...(profile.configOverridesConnection === true ? { configOverridesConnection: true as const } : {}),
        default: workspace.defaultExecutor?.scope === scope && workspace.defaultExecutor.name === profile.name,
    });
    return {
        executors: [
            ...workspace.executors.map((profile) => row('user', profile)),
            ...workspace.orgExecutors.map((profile) => row('org', profile)),
        ],
    };
}
