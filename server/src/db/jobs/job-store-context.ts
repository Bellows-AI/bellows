/**
 * The job store factory's dependencies and the context every method function receives, and the one function that builds
 * the context. It value-imports no slice: a suite builds one context and spreads only the `<slice>Methods` it calls.
 */

import type { OrchestrationLimits } from './job-store-orchestration.js';
import { SELF_HOSTED, subscriptionTokenAllowed } from '@factory-ai/core/contract';
import type { Fragment, Sql, TransactionSql } from 'postgres';
import type { DeploymentMode, ExecutorScope } from '@factory-ai/core/contract';
import type { BellowsConfig } from '../../workspace/bellows.js';
import type { ServiceSpec } from '../../workspace/bellows-services.js';
import type { EvidencePolicy } from '../evidence-policy.js';
import type { ReviewerSpec } from './job-store-reviews.js';
import type { ClaimConnectionReader } from './job-store-claim-executor.js';
import type { AdmissionBudgets, ClaimObserver } from './job-store-admission.js';
import type { PlanLimits } from '../plan-limits.js';
import type { PublicationState, WaitState } from '../pr-lifecycle-store.js';
import { DEFAULT_REPLAY_MAX_ACTIVE_PER_ORG } from '../../config-limits.js';
import { providerHoldJoin, wallTickFragment } from './job-store-sql-fragments.js';
import {
    authorJoinFragment,
    authorColumnsFragment,
    taskPreviewColumnsFragment,
    waitLateralFragment,
    publicationJoinFragment,
    publicationColumnsFragment,
} from './job-store-rows.js';

/**
 * The organization is bound at construction: it is a constant for the life of the process, and a
 * per-call parameter is one more thing a write path can forget.
 */
export interface CreateJobStoreDeps {
    sql: Sql;
    orgId: string;
    /**
     * `config.batches.enabled`, default on. Off, the claim skips every job of a batch thread and
     * retry, follow-up and Done refuse one with `batches_disabled`; a job outside a batch is unchanged.
     */
    batches?: boolean;
    /** `config.deploymentMode`, default self-hosted. Cloud refuses a claim whose effective env or profile carries a Claude subscription OAuth token. */
    deploymentMode?: DeploymentMode;
    /** `config.cloudSubscriptionOrgIds`, default none: the cloud orgs whose claims may carry that token. */
    cloudSubscriptionOrgIds?: ReadonlySet<string>;
    ready?: Promise<unknown>;
    /**
     * The env-var store's resolver, when the deployment stores runner environment. Present in
     * main.ts, absent in the tests that predate it — a claim then simply carries no `env`. The
     * second parameter is the executor the resolver MUST run on: the claim's own transaction, so
     * a claim holds one connection rather than two (a resolver on the pool would let enough
     * concurrent claims wedge the pool against itself).
     */
    env?: {
        resolveFor(
            target: { userId: string | null; repo: string | null },
            exec: Sql | TransactionSql,
            /** The run's agent: Claude Code takes its model names from one scope (`stackClaudeCodeEnv`). */
            options?: { agentType?: string | null }
        ): Promise<Record<string, string>>;
    };
    /**
     * Whether the org holds a GitHub App installation — the `github` skill connection, which the
     * runner spends through the board's credential endpoint (docs/connections.md). Absent offline
     * and in the tests that predate it: a skill needing GitHub is then refused at claim.
     */
    githubApp?: boolean;
    /**
     * The execution-plan reader, when the deployment has a GitHub App installation to read through.
     * Declared inline like `env`, because `db/` imports nothing from `workspace/` at runtime — a
     * claim hands it the repo label and the thread's base branch and gets the plan at that
     * branch's tip, or the reason it cannot be honoured. A GitHub outage rejects, so the claim is
     * retried. Present in main.ts, absent in the tests that predate it — a claim then carries none.
     */
    plan?: {
        readFor(
            repo: string,
            baseBranch: string | null
        ): Promise<{
            config: BellowsConfig | null;
            services: readonly ServiceSpec[];
            revision: string | null;
            error: string | null;
            policy?: EvidencePolicy;
            reviewers?: readonly ReviewerSpec[];
        }>;
    };
    /**
     * The member executor store's claim-time reader. Declared inline like `env`, because `db/`
     * must not import from `db/user-executor-store.ts`'s surface — the claim needs exactly one
     * question answered: the row the task's executor LABEL names in the STAMPED scope (issue 391;
     * absent scope reads as 'user'). Its type selects the task's runner and its config travels
     * under that runner's config env name. A reader failure throws, and the same rollback that
     * guards the env resolver leaves the job queued with its attempt unburned.
     */
    executorConfig?: {
        /** Awaited before a claim or review transaction opens: the profiles' plaintext conversion. */
        ready?(): Promise<void>;
        /** Every stored credential resolved from the secret store; an unconfirmed read throws. */
        claimConfigFor(
            userId: string,
            name: string,
            scope: ExecutorScope,
            exec: Sql | TransactionSql
        ): Promise<{
            type: string;
            config: Record<string, unknown>;
            suspended: boolean;
            runnerClass: string | null;
            providerConnectionId?: string;
            /** The paths whose stored credential the read resolved into `config` (kept off disk by the claim). */
            storedPaths?: readonly (readonly string[])[];
        } | null>;
    };
    /** The provider connection store's claim-time reader (`ClaimConnectionReader`); absent, a profile naming a connection is refused at claim. */
    providerConnections?: ClaimConnectionReader;
    /**
     * The PR lifecycle store, when the deployment records publications and PR waits (036).
     * Declared inline like `env`, because only the completion surface (the publication upsert),
     * the stop/remove sweep (wait cancellation) and the read model (the thread's wait) touch it —
     * the rest of the job store has no opinion of it. Present in main.ts under `withStores`,
     * absent in the tests that predate it: a verdict then simply records no publication.
     */
    prs?: JobStorePrs;
    /** The shared admission budgets every claim enforces; absent is unlimited. */
    admission?: AdmissionBudgets;
    /** The board's plan default (the Free plan) for an org whose pushed plan sets no limit; absent is none. */
    planDefaults?: PlanLimits;
    /** The most replays this organization may have queued or running at once; absent is `DEFAULT_REPLAY_MAX_ACTIVE_PER_ORG`. */
    replayMaxActivePerOrg?: number;
    /** The orchestration caps; absent is ORCHESTRATION_DEFAULTS (applied in job-store-thread-actions.ts). */
    orchestration?: OrchestrationLimits;
    /** What the claim reports about itself; absent in the tests that predate it. */
    metrics?: ClaimObserver;
    /** This organization's key, sent on every claim (`Claim.orgKey`); absent, claims carry none. */
    orgKey?: string;
}

/** The PR lifecycle store's claim-time surface — named once so a helper can take it explicitly. */
export interface JobStorePrs {
    recordPublication(
        input: {
            root: string;
            repo: string;
            prNumber: number;
            prUrl: string;
            headBranch: string;
            baseBranch: string;
        },
        exec?: Sql | TransactionSql
    ): Promise<void>;
    /**
     * The thread's recorded publication, when it has one (036) — the structured PR identity a
     * block-helper claim injects generically (see `resolveClaimHelperPlans`), issue #122's
     * merge-conflict-autofix block being the first consumer. Null on a thread that never
     * published.
     */
    publicationOf(root: string, exec?: Sql | TransactionSql): Promise<PublicationState | null>;
    /**
     * Ends a durable wait as completed (issue #133's `runtime-settle.ts`, the counterpart to
     * `enterWait` below): idempotent, like every other terminal wait call — an already-terminal or
     * missing wait is left alone.
     */
    finishWait(root: string, reason: string, terminalReason?: string, exec?: Sql | TransactionSql): Promise<boolean>;
    cancelWaitsForRoot(
        root: string,
        terminalReason?: string,
        exec?: Sql | TransactionSql,
        cancelledBy?: string | null
    ): Promise<number>;
    /**
     * Cancels every open wait addressed to one repository's PR (036) — the webhook's close sweep,
     * and issue #390's merge closure (reason `pr merged`) rides the same call inside the closure
     * transaction. Returns the count.
     */
    cancelForRepoPr(
        repo: string,
        prNumber: number,
        terminalReason?: string,
        exec?: Sql | TransactionSql
    ): Promise<number>;
    /**
     * Enters (or re-enters) a durable wait for a workflow-block runtime boundary —
     * the transition's park, in the same transaction as the verdict that triggered it.
     */
    enterWait(
        input: { root: string; reason: string; repo: string; prNumber: number },
        exec?: Sql | TransactionSql
    ): Promise<WaitState>;
    /**
     * Atomically claims a wait's folded deliveries for the wake sweep: the pending
     * count returns and resets to zero in the same lock, coalescing whatever folded since the last
     * claim.
     */
    claimReview(
        root: string,
        reason: string,
        exec?: Sql | TransactionSql
    ): Promise<{ pending: number; lastDeliveryId: string | null }>;
}

/**
 * What every `JobStore` method function closes over: the connection, the bound org, the
 * precompiled SQL fragments, and the optional collaborators. `createJobStore` builds one and each
 * method is a thin delegation to its function in the sibling `job-store-*.ts` files.
 */
/** `admission`, `planDefaults` and `replayMaxActivePerOrg` are the deps', each defaulted (to none, or to the default cap). */
export interface JobStoreContext
    extends Required<Pick<CreateJobStoreDeps, 'admission' | 'planDefaults' | 'replayMaxActivePerOrg'>> {
    /** The orchestration caps; absent is ORCHESTRATION_DEFAULTS, applied where the create reads them. */
    orchestration?: OrchestrationLimits | undefined;
    sql: Sql;
    orgId: string;
    /** The deployment's batch flag (`CreateJobStoreDeps.batches`). */
    batches: boolean;
    /** `CreateJobStoreDeps.deploymentMode`, defaulted. */
    deploymentMode: DeploymentMode;
    /** `CreateJobStoreDeps.cloudSubscriptionOrgIds`, defaulted. */
    cloudSubscriptionOrgIds: ReadonlySet<string>;
    env: CreateJobStoreDeps['env'];
    githubApp: boolean;
    planReader: CreateJobStoreDeps['plan'];
    executorConfig: CreateJobStoreDeps['executorConfig'];
    providerConnections: CreateJobStoreDeps['providerConnections'];
    prs: JobStorePrs | undefined;
    metrics: ClaimObserver | undefined;
    orgKey: string | undefined;
    wallTick: Fragment;
    authorJoin: Fragment;
    authorColumns: Fragment;
    taskPreviewColumns: Fragment;
    /** The thread's wait (036), joined by the detail reads (`get`, `thread`) — one definition. */
    waitLateral: Fragment;
    /** The provider hold's join (`providerHoldJoin`), the detail reads only. */
    providerHoldJoin: Fragment;
    /** The thread's publication join (`job_pr`, 036), the same two reads only. */
    publicationJoin: Fragment;
    /** The publication columns that ride beside it, comma-leading like `authorColumns`. */
    publicationColumns: Fragment;
}

/**
 * The one context of a store: every slice of that store closes over it, so its pool, org and per-store state are shared.
 * Slices composed from separate contexts would split that state.
 */
export function createJobStoreContext(deps: CreateJobStoreDeps): JobStoreContext {
    const {
        sql,
        orgId,
        env,
        githubApp = false,
        plan: planReader,
        executorConfig,
        providerConnections,
        prs,
        admission = {},
        planDefaults = {},
        replayMaxActivePerOrg = DEFAULT_REPLAY_MAX_ACTIVE_PER_ORG,
        orchestration,
        batches = true,
        deploymentMode = SELF_HOSTED,
        cloudSubscriptionOrgIds = new Set<string>(),
        metrics,
        orgKey,
    } = deps;
    return {
        sql,
        orgId,
        env,
        githubApp,
        planReader,
        executorConfig,
        providerConnections,
        prs,
        metrics,
        orgKey,
        wallTick: wallTickFragment(sql),
        authorJoin: authorJoinFragment(sql),
        authorColumns: authorColumnsFragment(sql),
        taskPreviewColumns: taskPreviewColumnsFragment(sql),
        waitLateral: waitLateralFragment(sql, orgId),
        providerHoldJoin: providerHoldJoin(
            sql,
            subscriptionTokenAllowed({ deploymentMode, cloudSubscriptionOrgIds }, orgId)
        ),
        publicationJoin: publicationJoinFragment(sql),
        publicationColumns: publicationColumnsFragment(sql),
        admission,
        planDefaults,
        replayMaxActivePerOrg,
        orchestration,
        batches,
        deploymentMode,
        cloudSubscriptionOrgIds,
    };
}
