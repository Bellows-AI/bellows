import type { Sql } from 'postgres';
import { orgSql } from './db/org-sql.js';
import type { AgentReplyStore } from './agent-replies/reply-store.js';
import type { IssueCommentClient } from './github/issue-comment.js';
import type { CommentTriggerGitHub } from './github/trigger-client.js';
import type { ArtifactStore } from './db/artifact-store.js';
import type { SkillStore } from './db/skill-store.js';
import type { OrgExport } from './db/org-export.js';
import { orgRetentionView, type RetentionView } from './db/org-retention.js';
import type { AttachmentStore } from './attachments/attachment-store.js';
import type { ArtifactBackend } from './artifacts/backend.js';
import type { AppConfig } from './config.js';
import type { BatchMerger } from './batch-merger.js';
import type { BatchPrObserver } from './batch-pr-observer.js';
import type { PrFollower } from './pr-follower.js';
import type { BatchStore } from './db/batches/batch-store-types.js';
import type { ConnectionGrants } from './db/connection-grants.js';
import type { OrchestrationWakeStore } from './orchestration/wake-store.js';
import type { OrgConnectionStore } from './db/org-connections.js';
import type { ConnectionStore } from './db/connection-store.js';
import type { EnvVarStore } from './db/env-var-store.js';
import type { ProviderConnectionStore } from './db/provider-connection-store.js';
import type { SecretDiagnostic, SecretStore } from './secrets/secret-store.js';
import type { ClaimObserver } from './db/jobs/job-store-admission.js';
import type { JobStore } from './db/jobs/job-store-types.js';
import { storedRepoNames } from './db/stored-repos.js';
import type { ProviderSetupStore } from './db/provider-setup-store.js';
import type { UserExecutorStore } from './db/user-executor-store.js';
import type { NotificationSubscriptionStore } from './notifications/subscription-store.js';
import type { NotificationOutboxStore } from './notifications/outbox-store.js';
import { createGitHubAppClient, type GitHubAppClient } from './github/app-client.js';
import { installationTokenProvider, type InstallationTokenProvider } from './github/app-token.js';
import { patTokenProvider } from './github/pat-token.js';
import { createRepoSource, type RepoSource } from './github/repo-source.js';
import type { RepoSkillReader } from './skill-catalog.js';
import { trackedRepos } from './db/tracked-repos.js';
import type { CommerceStore } from './db/commerce-store.js';
import type { WorkflowStore } from './db/workflows/workflow-store.js';
import type { AgentStore } from './db/agents/agent-store.js';
import type { AgentTriggerStore } from './db/agents/agent-trigger-store.js';
import type { PrLifecycleStore } from './db/pr-lifecycle-store.js';
import { createStatsService, type StatsService } from './stats-service.js';
import { createPostgresTelemetryClient } from './telemetry/postgres-client.js';
import { createFixtureTelemetryClient, createNullTelemetryClient } from './telemetry/fixture-client.js';
import type { TelemetryClient } from './telemetry/client.js';
import { createPlanReader } from './workspace/bellows-plan.js';
import { createOriginPlanReader } from './workspace/local-origin-plan.js';
import { logger } from './log.js';
import { buildOrgObjectStores, buildOrgStores } from './areas/stores/index.js';

/**
 * Everything one organization needs at runtime, built lazily and cached.
 *
 * Since #99 the org is a property of the caller, but every store below still binds its org at
 * construction — that is their shape, and per-call org parameters would thread a column through
 * several hundred query sites for no second implementation. The registry is how both stay true:
 * construction happens PER ORG, on first request from one, and the result is cached for the life
 * of the process. The cache is safe unbounded because an org id IS an installation id — a stable
 * database key that is never re-pointed — and the population is bounded by the installations the
 * App has.
 */
export interface OrgRuntime {
    orgId: string;
    /** The org's own repo list: one cached installation client's answer, or the stored fallback. */
    repos: RepoSource;
    telemetry: TelemetryClient;
    /** The org's stats cache, over the org's repos and telemetry. */
    service: StatsService;
    /** Present in the live server; absent in route tests that pass no stores. */
    jobs?: JobStore | undefined;
    /** The workflow definitions (027) this org's tasks may walk; present with the other stores. */
    workflows?: WorkflowStore | undefined;
    /** The saved agents (180) an outside event starts a task from; present with the other stores. */
    agents?: AgentStore | undefined;
    /** The comment triggers and their pending commands (185); present with the other stores. */
    agentTriggers?: AgentTriggerStore | undefined;
    /** The comment trigger's GitHub calls over the org's installation; absent offline or uninstalled. */
    agentTriggerGitHub?: CommentTriggerGitHub | undefined;
    /** The PR lifecycle (036): the thread's publication identity and its PR waits. */
    prs?: PrLifecycleStore | undefined;
    envVars?: EnvVarStore | undefined;
    /** A task must bring its own model credential (`modelKeyRequired`: cloud, no platform model); absent is false. */
    modelRequired?: boolean | undefined;
    /** The batch plans (059) the batch routes read and freeze; present with the other stores. */
    batches?: BatchStore | undefined;
    /** Reads each batch task's PR from GitHub and records the observations (063); present with the batch store. */
    batchObserver?: BatchPrObserver | undefined;
    /** Reads the PRs the webhook alone used to move (waits, merged non-batch threads); absent with no PR store. */
    prFollower?: PrFollower | undefined;
    /** Merges the PRs of automerge stages and verifies each merged stage (064); absent offline, where the board cannot merge. */
    batchMerger?: BatchMerger | undefined;
    /** A page of the repository's branch names (or a prefix search) through the org's installation; absent offline. */
    listBranches?: GitHubAppClient['listBranches'] | undefined;
    /** The repository's own skills at a branch tip through the org's installation; rejects when unconfirmed; absent offline. */
    repoSkills?: RepoSkillReader | undefined;
    /** A branch's tip through the org's installation, null when it cannot be read; absent offline. */
    branchHead?: ((repo: string, branch: string) => Promise<string | null>) | undefined;
    /** A pull request's merge-base through the org's installation: null when GitHub says it is absent, rejects when unconfirmed; absent offline. */
    prMergeBase?: ((repo: string, number: number) => Promise<string | null>) | undefined;
    /** The artifact index over the object store (070): the org's chunks and manifests; present with the other stores. */
    artifacts?: ArtifactStore | undefined;
    /** The member uploads (115) over the same object store; present with the artifact index. */
    attachments?: AttachmentStore | undefined;
    /** The org and workspace skills (128) over the same object store; present with the artifact index. */
    skills?: SkillStore | undefined;
    /** The organization's export archive (`GET /api/org/export`); present with the artifact index. */
    orgExport?: OrgExport | undefined;
    /** The org's retention window and any pending lower one (`GET /api/org/retention`). */
    retention?: (() => Promise<RetentionView>) | undefined;
    /** The managed connector connections (054) a task may select; present with the other stores. */
    connections?: ConnectionStore | undefined;
    /** The organization's own Jira connections (196), made by an admin; present with the other stores. */
    orgConnections?: OrgConnectionStore | undefined;
    /** The provider connections (167) a member may bring and an executor may reference; present with the other stores. */
    providerConnections?: ProviderConnectionStore | undefined;
    /** The integration grants (094) connections hang off: the refresh lineage store; present with the other stores. */
    connectionGrants?: ConnectionGrants | undefined;
    /** The org's installation mint, behind the runner GitHub credential route; absent offline or uninstalled. */
    githubToken?: InstallationTokenProvider | undefined;
    userExecutors?: UserExecutorStore | undefined;
    /** The provider setup command (170, 173): a connection, its executor and the default in one transaction; present with the other stores. */
    providerSetup?: ProviderSetupStore | undefined;
    /** The org's notification subscriptions (103); present with the other stores. */
    notificationSubscriptions?: NotificationSubscriptionStore | undefined;
    /** The org's notification outbox (104); present with the other stores. */
    notificationOutbox?: NotificationOutboxStore | undefined;
    /** The org's agent reply queue (183); present with the other stores. */
    agentReplies?: AgentReplyStore | undefined;
    /** The issue-comment client over the org's installation; absent offline or uninstalled. */
    agentReplyComments?: IssueCommentClient | undefined;
    /** The org's orchestration wakes (189); present with the other stores. */
    orchestrationWakes?: OrchestrationWakeStore | undefined;
    /** The usage outbox and the pushed plan (094); present with the other stores, and only when COMMERCE_ENABLED. */
    commerce?: CommerceStore | undefined;
}

export interface OrgRegistry {
    /** The runtime for an organization row, or null when no such row exists. */
    for(orgId: string): Promise<OrgRuntime | null>;
    /** Every organization row — the ingest resolver's matching set. */
    list(): Promise<{ id: string; name: string; installationId: string | null }[]>;
    /** Warms every existing org's stats cache, once migrations have landed. */
    warmAll(): Promise<void>;
    /** One scheduling pass over every org's open batches (docs/batches.md); one org's failure is logged, not thrown. */
    reconcileBatches(): Promise<void>;
    /** One observation pass, then one merge pass, over every org's batch PRs (docs/batches.md); one org's failure is logged, not thrown. */
    observeBatchPrs(): Promise<void>;
    /** One PR-follower pass over every org's single-task PRs (docs/workflows.md); runs whether or not batches are enabled. */
    followPrs(): Promise<void>;
}

export type OrgRegistryDeps = {
    sql: Sql;
    ready: Promise<unknown>;
    config: AppConfig;
    /** The object store behind each org's artifact index; absent (route tests), no org has one. */
    artifacts?: ArtifactBackend;
    /** What each org's job store reports about its claims. */
    claimMetrics?: ClaimObserver;
    /** The per-organization key every claim carries (`auth/org-key.ts`); absent (route tests), claims carry none. */
    orgKeyOf?: (orgId: string) => string;
} & (
    | {
          withStores: true;
          /** Holds every environment secret; the env store's claim-time resolve reads it (docs/env.md). */
          secrets: SecretStore;
          /** Where the env store reports a compensation it could not finish: the secret store's sink. */
          secretLog: (diagnostic: SecretDiagnostic) => void;
      }
    | {
          /** False in the route-test mode: the stats routes resolve, the stores stay unregistered. */
          withStores: false;
          secrets?: SecretStore;
      }
);

/**
 * The execution-plan source: the App installation's API read, else (code-only `none` arm) a git
 * read from the origin named by `REPO_CLONE_BASE`, else none.
 */
export function planReaderOf(config: AppConfig, client: Parameters<typeof createPlanReader>[0] | undefined) {
    if (client) return createPlanReader(client);
    if (config.github.mode === 'none' && config.github.originBase) {
        return createOriginPlanReader(config.github.originBase);
    }
    return null;
}

/** The org's token provider and client: the PAT on a PAT board, an installation's token under the App, none offline. */
function githubOf(
    github: AppConfig['github'],
    installationId: string | null
): { tokens: InstallationTokenProvider | undefined; client: GitHubAppClient | undefined } {
    if (github.mode === 'none') return { tokens: undefined, client: undefined };
    const tokens =
        github.mode === 'pat'
            ? patTokenProvider(github)
            : installationId !== null
              ? installationTokenProvider({ github, installationId })
              : undefined;
    return { tokens, client: tokens ? createGitHubAppClient(github, tokens) : undefined };
}

export function createOrgRegistry(deps: OrgRegistryDeps): OrgRegistry {
    const { sql: pool, ready, config, artifacts, claimMetrics } = deps;
    const runtimes = new Map<string, Promise<OrgRuntime | null>>();

    const build = async (orgId: string): Promise<OrgRuntime | null> => {
        // Every statement below runs as this org, so the policies bind each store built here.
        const sql = orgSql(pool, orgId);
        await ready;
        const rows = await sql<{ id: string; name: string; installation_id: string | null }[]>`
            select id, name, installation_id::text as installation_id from organization where id = ${orgId}
        `;
        const row = rows[0];
        if (!row) return null;

        // The repo-read credential, per org: minted from THIS org's installation, never a
        // process-wide one. Offline there is no App to mint from, and the stored fallback keeps
        // a seeded database browsable — the same bargain the single-org repo source made. On a PAT board, the PAT itself.
        const { tokens, client } = githubOf(config.github, row.installation_id);

        const repos = createRepoSource({
            client,
            stored: () => storedRepoNames({ sql, orgId, ready }),
            // The onboarding screen's per-org choice: the installation report intersected
            // with `tracked_repo`. Empty table = track everything, so a deployment that never
            // narrows reads exactly as it did before the screen existed.
            allowlist: () => trackedRepos({ sql, orgId, ready }),
        });

        const telemetry =
            config.telemetrySource === 'off'
                ? createNullTelemetryClient()
                : config.telemetrySource === 'fixture'
                  ? createFixtureTelemetryClient()
                  : createPostgresTelemetryClient({ sql, orgId, ready, log: (m) => logger('telemetry').info(m) });

        const runtime: OrgRuntime = {
            orgId,
            repos,
            telemetry,
            service: createStatsService({ config, repos, telemetry }),
            retention: () => orgRetentionView(sql, orgId, config.planDefaults),
            ...(client
                ? {
                      branchHead: (repo: string, branch: string) => client.readBranchHead(repo, branch),
                      prMergeBase: (repo: string, number: number) => client.readPrMergeBase(repo, number),
                      listBranches: (repo, request) => client.listBranches(repo, request),
                      repoSkills: (repo, branch, dirs, signal) => client.listRepoSkills(repo, branch, dirs, signal),
                  }
                : {}),
            githubToken: tokens,
        };

        if (deps.withStores) {
            Object.assign(
                runtime,
                buildOrgStores({
                    sql,
                    orgId,
                    ready,
                    config,
                    tokens,
                    client,
                    planReader: planReaderOf(config, client),
                    claimMetrics,
                    orgKey: deps.orgKeyOf?.(orgId),
                    secrets: deps.secrets,
                    secretLog: deps.secretLog,
                }),
                buildOrgObjectStores({ sql, orgId, ready, config, backend: artifacts })
            );
        }

        return runtime;
    };

    return {
        for(orgId) {
            let runtime = runtimes.get(orgId);
            if (!runtime) {
                runtime = build(orgId)
                    .then((built) => {
                        // Do not cache a MISS either: `for` is called with principal-carried ids
                        // (FK-guaranteed today), but a caller that asks before the org row lands
                        // would otherwise remember null for the process's whole life.
                        if (built === null) runtimes.delete(orgId);
                        return built;
                    })
                    .catch((e: Error) => {
                        // Do not cache a failure either: the next request retries, and the log
                        // line is what tells the operator which org could not be built.
                        logger('org').error({ orgId, err: e }, 'runtime failed');
                        runtimes.delete(orgId);
                        return null;
                    });
                runtimes.set(orgId, runtime);
            }
            return runtime;
        },

        async list() {
            await ready;
            const rows = await pool<{ id: string; name: string; installation_id: string | null }[]>`
                select id, name, installation_id::text as installation_id from organization order by name
            `;
            return rows.map((row) => ({ id: row.id, name: row.name, installationId: row.installation_id }));
        },

        async warmAll() {
            await ready;
            // In parallel: the whole point is to beat the first visitor to the cold read, and a
            // cold `for()` is a real build — serialising them hands org #2 onward the very wait
            // this exists to remove. `for` never rejects (it logs and answers null), so one
            // broken org cannot take the sweep down with it.
            await Promise.all(
                (await this.list()).map(async (org) => {
                    const rt = await this.for(org.id);
                    rt?.service.ensureFresh();
                })
            );
        },

        async reconcileBatches() {
            await ready;
            await Promise.all(
                (await this.list()).map(async (org) => {
                    try {
                        await (await this.for(org.id))?.batches?.reconcileOpen();
                    } catch (e) {
                        logger('batches').error({ orgId: org.id, err: e }, 'reconcile failed');
                    }
                })
            );
        },

        async observeBatchPrs() {
            await ready;
            await Promise.all(
                (await this.list()).map(async (org) => {
                    try {
                        const runtime = await this.for(org.id);
                        // Observe first: a merge decision is only as good as the observation it reads.
                        await runtime?.batchObserver?.observeDue().finally(() => runtime?.batchMerger?.mergeDue());
                    } catch (e) {
                        logger('batches').error({ orgId: org.id, err: e }, 'observe failed');
                    }
                })
            );
        },

        async followPrs() {
            await ready;
            await followOrgPrs(this);
        },
    };
}

/** One PR-follower pass over every org; one org's failure is logged, not thrown. */
async function followOrgPrs(registry: Pick<OrgRegistry, 'list' | 'for'>): Promise<void> {
    await Promise.all(
        (await registry.list()).map(async (org) => {
            try {
                await (await registry.for(org.id))?.prFollower?.observeDue();
            } catch (e) {
                logger('pr-follow').error({ orgId: org.id, err: e }, 'pass failed');
            }
        })
    );
}
