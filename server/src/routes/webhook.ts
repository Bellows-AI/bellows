import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { handleCommentEvent } from '../agents/comment-trigger.js';
import type { AuthStore } from '../auth/store.js';
import type { JobMergeStore } from '../db/jobs/job-store-merge.js';
import { INSTALLATION_ACTIONS } from '../db/org-status.js';
import type { OrgRegistry } from '../orgs.js';
import { ERROR_CODES, JSON_CONTENT_TYPE } from '@factory-ai/core/contract';
import { INVOKE_CHECKS } from './agent-invoke.js';

/**
 * A payload big enough for any member or PR event and far above what a real delivery can reach.
 */
const BODY_LIMIT = 1_000_000;

const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;

/**
 * The delivery GUID is `pr_merge.delivery_id`, whose check bounds it to 64 characters — a longer
 * value would fail the very insert the merge close relies on for idempotence.
 */
const DELIVERY_ID_LIMIT = 64;

/**
 * GitHub signs the RAW body with the shared secret and sends `sha256=<hex>` — compare the digests
 * in constant time, the `secretsMatch` shape the auth plugin already uses for its string secrets.
 */
function signatureMatches(secret: string, header: unknown, body: Buffer): boolean {
    if (typeof header !== 'string' || !header.startsWith('sha256=')) return false;
    const expected = Buffer.from(createHmac('sha256', secret).update(body).digest('hex'), 'utf8');
    const provided = Buffer.from(header.slice('sha256='.length), 'utf8');
    if (expected.length !== provided.length) return false;
    return timingSafeEqual(expected, provided);
}

/** The fields this route reads, everything else in the delivery is ignored. */
interface WebhookPayload {
    action?: unknown;
    installation?: { id?: unknown } | null;
    membership?: { user?: { id?: unknown } | null } | null;
    repository?: { full_name?: unknown } | null;
    pull_request?: { number?: unknown; merged?: unknown } | null;
    /** An issue # addresses a number here too; the PR clincher is `pull_request` on the issue. */
    issue?: {
        number?: unknown;
        title?: unknown;
        body?: unknown;
        pull_request?: unknown;
        labels?: { name?: unknown }[] | null;
    } | null;
    comment?: {
        id?: unknown;
        html_url?: unknown;
        body?: unknown;
        user?: { login?: unknown; id?: unknown; type?: unknown } | null;
    } | null;
}

/** `'invalid'` rather than throwing: a body GitHub signed that does not parse is a 200, not a fault. */
function parseWebhookPayload(body: Buffer): WebhookPayload | 'invalid' {
    try {
        return JSON.parse(body.toString('utf8')) as WebhookPayload;
    } catch {
        return 'invalid';
    }
}

/** A `@bellows` command in a comment on a pull request or an issue; never throws. */
async function startAgentFromComment(orgs: OrgRegistry, event: unknown, payload: WebhookPayload): Promise<void> {
    if (event === 'issue_comment') await handleCommentEvent({ orgs, payload, checks: INVOKE_CHECKS });
}

async function handleOrganizationEvent(store: AuthStore, payload: WebhookPayload, reply: FastifyReply): Promise<void> {
    if (payload.action !== 'member_removed') {
        reply.code(HTTP_OK).send({ ok: true });
        return;
    }

    // installation.id IS the organization id — the orgs are the App's installations — and
    // membership.user.id is THE identity: github_login is a label (docs/auth.md).
    const installation = payload.installation?.id;
    const githubUserId = payload.membership?.user?.id;
    if (typeof installation !== 'number' || typeof githubUserId !== 'number') {
        reply.code(HTTP_OK).send({ ok: true });
        return;
    }

    // The deletion is the whole act of revocation: findSession and findPersonalToken inner-join
    // through org_membership, so the removed account's every credential dies on its next request —
    // bounded by GitHub's report, not the next sign-in.
    await store.removeMember(String(installation), githubUserId);
    reply.code(HTTP_OK).send({ ok: true });
}

/**
 * An App uninstall (`deleted`) or a GitHub suspension (`suspend`) suspends the installation's org with a deletion
 * deadline and keeps every row; `unsuspend` lifts what the installation set (`org-status.ts`). Every other action,
 * and a delivery naming no installation, is a 200 that changes nothing. A replay changes nothing either.
 */
async function handleInstallationEvent(store: AuthStore, payload: WebhookPayload, reply: FastifyReply): Promise<void> {
    const installation = payload.installation?.id;
    const action = INSTALLATION_ACTIONS.find((known) => known === payload.action);
    if (typeof installation === 'number' && action !== undefined) {
        await store.setInstallationStatus(String(installation), action);
    }
    reply.code(HTTP_OK).send({ ok: true });
}

/** The events that move an org or its members rather than a PR: answered here. */
const ORG_EVENTS = new Map<string, (store: AuthStore, payload: WebhookPayload, reply: FastifyReply) => Promise<void>>([
    ['organization', handleOrganizationEvent],
    ['installation', handleInstallationEvent],
]);

interface PrActivity {
    installation: number;
    repo: string;
    number: number;
    deliveryId: string;
}

/** A delivery without a clean installation/repo/number/guid names no PR of ours. */
function parsePrActivity(payload: WebhookPayload, deliveryId: unknown): PrActivity | null {
    const installation = payload.installation?.id;
    const repo = payload.repository?.full_name;
    const number = payload.pull_request?.number;
    if (
        typeof installation !== 'number' ||
        typeof repo !== 'string' ||
        repo === '' ||
        typeof number !== 'number' ||
        number < 1 ||
        typeof deliveryId !== 'string' ||
        deliveryId === '' ||
        deliveryId.length > DELIVERY_ID_LIMIT
    ) {
        return null;
    }
    return { installation, repo, number, deliveryId };
}

/**
 * A MERGED close closes the tasks whose recorded publication names this PR. Strict `=== true`: a
 * missing or non-boolean flag is not a merge — only a real merge is an automatic Done.
 */
function isMergedClose(event: unknown, payload: WebhookPayload): boolean {
    return event === 'pull_request' && payload.action === 'closed' && payload.pull_request?.merged === true;
}

async function handlePrMerged(
    orgs: OrgRegistry,
    payload: WebhookPayload,
    deliveryIdHeader: unknown,
    reply: FastifyReply
): Promise<void> {
    const activity = parsePrActivity(payload, deliveryIdHeader);
    if (!activity) {
        reply.code(HTTP_OK).send({ ok: true });
        return;
    }

    // The org is the installation the delivery addresses; a runtime without a job store acks.
    const runtime = await orgs.for(String(activity.installation));
    const merges: JobMergeStore | undefined = runtime?.jobs;
    if (merges === undefined) {
        reply.code(HTTP_OK).send({ ok: true });
        return;
    }

    await merges.closeMergedPr(activity.repo, activity.number, activity.deliveryId);
    reply.code(HTTP_OK).send({ ok: true });
}

export const webhookRoutes =
    ({ store, orgs, secret }: { store: AuthStore; orgs: OrgRegistry; secret: string }): FastifyPluginAsync =>
    async (app) => {
        // The signature is computed over the raw bytes, so this scope's parser hands the route the
        // Buffer and verification runs before any parse. Scoped to this plugin: every other route
        // keeps Fastify's own JSON parser.
        app.addContentTypeParser(JSON_CONTENT_TYPE, { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

        app.post('/api/github/webhook', { bodyLimit: BODY_LIMIT }, async (request, reply) => {
            // The signature IS the credential here — the route is open to the auth hook
            // (OPEN_ROUTES) precisely so it can do its own authentication.
            const body = request.body as Buffer;
            if (!signatureMatches(secret, request.headers['x-hub-signature-256'], body)) {
                return reply
                    .code(HTTP_UNAUTHORIZED)
                    .send({ error: 'Invalid signature', code: ERROR_CODES.UNAUTHENTICATED });
            }

            // A body GitHub signed that does not parse is not fixed by a redelivery, so it is
            // 200 and a log line — never a 4xx/5xx for GitHub to retry forever.
            const payload = parseWebhookPayload(body);
            if (payload === 'invalid') {
                request.log.warn('webhook body did not parse');
                return reply.code(HTTP_OK).send({ ok: true });
            }

            const event = request.headers['x-github-event'];

            const orgEvent = ORG_EVENTS.get(String(event));
            if (orgEvent) return orgEvent(store, payload, reply);

            // A `@bellows` command on a pull request or an issue; never changes the answer.
            await startAgentFromComment(orgs, event, payload);

            // Every other delivery is a 200 that changes nothing: a non-2xx makes GitHub retry a
            // delivery this deployment will never handle. A merged close closes the tasks whose
            // publication names the PR; a PR closed unmerged is left to the PR follower.
            if (isMergedClose(event, payload)) {
                return handlePrMerged(orgs, payload, request.headers['x-github-delivery'], reply);
            }
            return reply.code(HTTP_OK).send({ ok: true });
        });
    };
