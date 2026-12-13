import { invocationStatusOf, parseReplyTarget, renderAgentReply, type ReplyResult } from '@factory-ai/core/contract';
import { startIntervalLoop } from '../interval-loop.js';
import { logger } from '../log.js';
import type { ServerMetrics } from '../metrics.js';
import { LEASE_MS, NOTIFICATION_INTERVAL_MS, PASS_BUDGET_MS } from '../notifications/delivery-loop.js';
import type { OrgRegistry } from '../orgs.js';
import type { Track } from '../shutdown.js';
import { replySinks } from './github-sink.js';
import type { AgentReplyItem, AgentReplyStore } from './reply-store.js';
import type { IssueCommentClient } from '../github/issue-comment.js';

/**
 * Agent reply delivery (docs/agent-replies.md): every org's due replies are leased, rendered from the thread as it
 * stands, sent through the target kind's sink and settled one at a time. Safe on every replica; a pass never
 * overlaps the previous one and never throws; the next tick is the retry.
 */

export const AGENT_REPLY_INTERVAL_MS = NOTIFICATION_INTERVAL_MS;
/** One delivery is up to a read, a marker scan of ten pages and a write; the lease outlasts it. */
export const ITEM_TIMEOUT_MS = 60_000;
const BATCH_SIZE = 25;
/** A write starts only with this much lease left: longer than a request's own 20 s timeout, so it ends before the lease can lapse. */
export const WRITE_MARGIN_MS = 40_000;

export interface AgentReplyDelivererDeps {
    orgs: Pick<OrgRegistry, 'list' | 'for'>;
    publicUrl: string;
    now?: (() => number) | undefined;
    passBudgetMs?: number | undefined;
    itemTimeoutMs?: number | undefined;
}

interface ItemContext {
    store: AgentReplyStore;
    sinks: ReturnType<typeof replySinks>;
    publicUrl: string;
}

async function deliverItem(
    { store, sinks, publicUrl }: ItemContext,
    item: AgentReplyItem,
    io: { signal: AbortSignal; canWrite: () => Promise<boolean> }
): Promise<ReplyResult | null> {
    const target = parseReplyTarget(item.replyTarget);
    if (!target.ok) return { status: 'permanent', reason: 'target-invalid' };
    const facts = await store.facts(item.invocationId);
    // The invocation was removed with its task: its reply row is gone with it.
    if (facts === null) return null;
    const body = renderAgentReply({
        invocationId: item.invocationId,
        version: item.version,
        agentName: facts.agentName,
        status: invocationStatusOf(facts),
        summary: facts.summary,
        questions: facts.questions,
        prUrl: facts.prUrl,
        taskUrl: new URL(`/tasks/${facts.rootJobId}`, publicUrl).toString(),
    });
    return sinks[target.kind]({ ref: target.ref, item, body, ...io });
}

/** Records one delivery under the lease; a settle the lease no longer backs is repaired, a parked reply is logged. */
async function settleItem(
    { orgId, store }: { orgId: string; store: AgentReplyStore },
    token: string,
    item: AgentReplyItem,
    result: ReplyResult
): Promise<void> {
    const applied = await store.settle(token, item, result);
    // The lease lapsed during the delivery: a request may have landed late, so a fresh delivery re-checks it.
    if (!applied && result.status === 'delivered') await store.requeue(item.invocationId);
    if (!applied || result.status !== 'permanent') return;
    const state = (await store.states([item.invocationId])).get(item.invocationId);
    // Ids and the closed reason only: the target names a repository. Logged once the reply is parked.
    if (state?.state === 'failed') {
        logger('agent-replies').warn(
            { orgId, invocationId: item.invocationId, reason: result.reason },
            'agent reply failed'
        );
    }
}

interface OrgDelivery {
    orgId: string;
    store: AgentReplyStore;
    comments: IssueCommentClient;
}

async function deliverOrg(
    { orgId, store, comments }: OrgDelivery,
    { publicUrl, now, itemTimeoutMs }: { publicUrl: string; now: () => number; itemTimeoutMs: number },
    deadlineAt: number
): Promise<void> {
    const ctx: ItemContext = { store, sinks: replySinks(comments), publicUrl };
    while (now() < deadlineAt) {
        const lease = await store.lease(BATCH_SIZE, LEASE_MS);
        if (!lease) return;
        try {
            for (const item of lease.items) {
                if (now() >= deadlineAt) break;
                const signal = AbortSignal.timeout(Math.max(1, Math.min(itemTimeoutMs, deadlineAt - now())));
                let result: ReplyResult | null;
                try {
                    result = await deliverItem(ctx, item, {
                        signal,
                        canWrite: () => store.holds(lease.token, item.invocationId, WRITE_MARGIN_MS),
                    });
                } catch {
                    // An unconfirmed read of the thread settles nothing final: the row is retried.
                    result = { status: 'retryable', reason: 'transport' };
                }
                if (result !== null) await settleItem({ orgId, store }, lease.token, item, result);
            }
        } finally {
            await store.release(lease.token);
        }
    }
}

/** One delivery pass over every org; one org's failure is logged, not thrown. */
export function createAgentReplyDeliverer({
    orgs,
    publicUrl,
    now = Date.now,
    passBudgetMs = PASS_BUDGET_MS,
    itemTimeoutMs = ITEM_TIMEOUT_MS,
}: AgentReplyDelivererDeps): () => Promise<void> {
    return async () => {
        for (const org of await orgs.list()) {
            try {
                const runtime = await orgs.for(org.id);
                if (runtime?.agentReplies && runtime.agentReplyComments) {
                    await deliverOrg(
                        { orgId: org.id, store: runtime.agentReplies, comments: runtime.agentReplyComments },
                        { publicUrl, now, itemTimeoutMs },
                        now() + passBudgetMs
                    );
                }
            } catch (e) {
                logger('agent-replies').error({ orgId: org.id, err: e }, 'agent reply pass failed');
            }
        }
    };
}

/** Starts delivery on this replica after the migrations; nothing starts without a public URL for the task link. */
export function startAgentReplyDelivery({
    publicUrl,
    orgs,
    metrics,
    ready,
    track,
}: {
    publicUrl: string | null;
    orgs: OrgRegistry;
    metrics: Pick<ServerMetrics, 'timedPass'>;
    ready: Promise<unknown>;
    track: Track;
}): void {
    if (publicUrl === null) {
        logger('agent-replies').warn('PUBLIC_URL unset: agent reply delivery off');
        return;
    }
    const pass = createAgentReplyDeliverer({ orgs, publicUrl });
    void ready.then(() =>
        track(() =>
            startIntervalLoop(
                'agent-replies',
                () => metrics.timedPass('agent_reply_delivery', pass),
                AGENT_REPLY_INTERVAL_MS
            )
        )
    );
}
