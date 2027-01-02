import type { OrgRuntime } from '../../orgs.js';
import { agentReplyStores } from './agent-replies.js';
import { pullRequestWriteStores } from './pull-requests.js';
import { artifactStores } from './artifacts.js';
import { attachmentStores } from './attachments.js';
import { commerceStores } from './commerce.js';
import { connectionStores } from './connections.js';
import type { OrgObjectContext, OrgStoreContext } from './context.js';
import { envStores } from './env.js';
import { executorStores } from './executors.js';
import { jobStores, prStores } from './jobs.js';
import { orchestrationStores } from './orchestration.js';
import { prFollowerStores } from './pr-follower.js';
import { notificationStores } from './notifications.js';
import { orgDelegationStores, orgExportStores } from './org.js';
import { providerSetupStores } from './provider-setup.js';
import { skillStores } from './skills.js';
import { subagentStores } from './subagents.js';
import { createAgentStore } from '../../db/agents/agent-store.js';
import { createAgentTriggerStore } from '../../db/agents/agent-trigger-store.js';
import { createCommentTriggerClient } from '../../github/trigger-client.js';

/** Exactly these keys, each present (possibly undefined): a builder that drops a store fails to compile. */
type Built<K extends keyof OrgRuntime> = { [Key in K]-?: OrgRuntime[Key] };

/**
 * Every area's per-org stores, composed in one list: the write side built only under `withStores`. An area's stores
 * join by one line here; the ones that read another's take it as an argument, so the order below is the dependency order.
 */
export function buildOrgStores(
    ctx: OrgStoreContext
): Built<
    | 'envVars'
    | 'userExecutors'
    | 'connections'
    | 'connectionGrants'
    | 'providerConnections'
    | 'providerSetup'
    | 'notificationSubscriptions'
    | 'notificationOutbox'
    | 'agentReplies'
    | 'agentReplyComments'
    | 'pullRequestWrites'
    | 'orchestrationWakes'
    | 'taskWaits'
    | 'questionPass'
    | 'requestResults'
    | 'stopCascade'
    | 'archiveCascade'
    | 'askerCascade'
    | 'prs'
    | 'jobs'
    | 'modelRequired'
    | 'prFollower'
    | 'orgSubagents'
    | 'agents'
    | 'agentTriggers'
    | 'agentTriggerGitHub'
    | 'commerce'
    | 'delegation'
> {
    const { envVars } = envStores(ctx);
    const { userExecutors } = executorStores(ctx);
    const connections = connectionStores(ctx);
    const { prs } = prStores(ctx);
    const delegation = orgDelegationStores(ctx);
    const { jobs, modelRequired } = jobStores(ctx, {
        envVars,
        userExecutors,
        providerConnections: connections.providerConnections,
        prs,
    });
    return {
        envVars,
        userExecutors,
        ...connections,
        ...providerSetupStores(ctx),
        ...notificationStores(ctx),
        ...agentReplyStores(ctx),
        ...pullRequestWriteStores(ctx),
        ...orchestrationStores(ctx, { jobs, delegation }),
        prs,
        jobs,
        modelRequired,
        ...prFollowerStores(ctx, { jobs }),
        ...subagentStores(ctx),
        agents: createAgentStore(ctx),
        agentTriggers: createAgentTriggerStore({ sql: ctx.sql, orgId: ctx.orgId, ready: ctx.ready }),
        agentTriggerGitHub:
            ctx.config.github.mode === 'app' && ctx.tokens
                ? createCommentTriggerClient({ apiUrl: ctx.config.github.apiUrl, tokens: ctx.tokens })
                : undefined,
        ...commerceStores(ctx),
        delegation,
    };
}

/** The stores over the process's object store: each is undefined when none was configured. */
export function buildOrgObjectStores(
    ctx: OrgObjectContext
): Built<'artifacts' | 'attachments' | 'skills' | 'orgExport'> {
    return {
        artifacts: artifactStores(ctx),
        attachments: attachmentStores(ctx),
        skills: skillStores(ctx),
        orgExport: orgExportStores(ctx),
    };
}
