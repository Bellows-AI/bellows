import { JSON_HEADERS } from '@factory-ai/core/contract';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { SESSION_COOKIE } from './auth/session.js';
import type { PostHogConfig } from './config-posthog.js';

/**
 * The steps between the marketing site and a signed-in visitor, reported to PostHog for visitors who accepted
 * analytics cookies there. Both cookies are set on the parent domain, so this server reads them and the page needs
 * no script. The hook runs after the response is sent: PostHog can neither delay nor fail a request.
 */

/** Written by the marketing site's cookie banner. */
const CONSENT_COOKIE = 'bellows_consent';
const MAX_COOKIE_LENGTH = 4096;
/** The UUIDs PostHog generates. An email, a login or an account id set through `identify` is never forwarded. */
const POSTHOG_ID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
const TIMEOUT_MS = 3000;
const MAX_IN_FLIGHT = 20;
const HTTP_ERROR = 400;

interface Visitor {
    distinctId: string;
    sessionId: string | undefined;
}

const idOf = (value: unknown): string | undefined =>
    typeof value === 'string' && POSTHOG_ID.test(value) ? value : undefined;

/** The consenting visitor, or null. Both cookies are the caller's to write: anything malformed is no consent. */
function visitorOf(cookies: Record<string, string | undefined>, token: string): Visitor | null {
    if (cookies[CONSENT_COOKIE] !== 'accepted') return null;
    const raw = cookies[`ph_${token}_posthog`];
    if (!raw || raw.length > MAX_COOKIE_LENGTH) return null;
    let parsed: { distinct_id?: unknown; $sesid?: unknown } | null;
    try {
        parsed = JSON.parse(raw) as typeof parsed;
    } catch {
        return null;
    }
    const distinctId = idOf(parsed?.distinct_id);
    if (!distinctId) return null;
    const session = parsed?.$sesid;
    return { distinctId, sessionId: Array.isArray(session) ? idOf(session[1]) : undefined };
}

/** The SPA document, as a page the person opened: not an asset, a prefetch or an API answer. */
function isOpenedPage(request: FastifyRequest): boolean {
    const path = request.url.split('?', 1)[0]!;
    return (
        request.method === 'GET' &&
        request.headers['sec-fetch-dest'] === 'document' &&
        request.headers['sec-purpose'] === undefined &&
        (path === '/' || path === '/index.html' || (request.is404 && !path.startsWith('/api/')))
    );
}

/** Whether this answer handed the browser a session. Clearing the cookie sets it empty. */
function startedSession(reply: FastifyReply): boolean {
    return [reply.getHeader('set-cookie')]
        .flat()
        .some((cookie) => new RegExp(`^${SESSION_COOKIE}=[^;]`).test(String(cookie)));
}

function stepOf(request: FastifyRequest, reply: FastifyReply): [event: string, properties: object] | null {
    if (reply.statusCode >= HTTP_ERROR) return null;
    switch (request.routeOptions.url) {
        case '/api/auth/github':
            return request.method === 'GET' ? ['sign_in_started', {}] : null;
        case '/api/auth/github/callback':
        case '/api/auth/github/complete':
            return startedSession(reply) ? ['sign_in_completed', {}] : null;
        default:
            return isOpenedPage(request)
                ? ['app_opened', { signed_in: Boolean(request.cookies[SESSION_COOKIE]) }]
                : null;
    }
}

export function registerPostHogFunnel(app: FastifyInstance, config: NonNullable<PostHogConfig>): void {
    let inFlight = 0;

    async function send(request: FastifyRequest, visitor: Visitor, event: string, properties: object): Promise<void> {
        inFlight++;
        try {
            const response = await fetch(`${config.host}/i/v0/e/`, {
                method: 'POST',
                headers: JSON_HEADERS,
                body: JSON.stringify({
                    api_key: config.token,
                    event,
                    distinct_id: visitor.distinctId,
                    timestamp: new Date().toISOString(),
                    properties: {
                        ...properties,
                        $session_id: visitor.sessionId,
                        $process_person_profile: false,
                        // The request comes from this server's address, which says nothing about the visitor.
                        $geoip_disable: true,
                    },
                }),
                signal: AbortSignal.timeout(TIMEOUT_MS),
            });
            await response.body?.cancel();
            if (!response.ok) request.log.warn({ event, status: response.status }, 'PostHog refused an event');
        } catch (e) {
            request.log.warn({ err: e, event }, 'could not send an event to PostHog');
        } finally {
            inFlight--;
        }
    }

    app.addHook('onResponse', async (request, reply) => {
        // Absent under AUTH_MODE=none, where no cookie is parsed and there is no sign-in to measure.
        if (!request.cookies || inFlight >= MAX_IN_FLIGHT) return;
        const step = stepOf(request, reply);
        const visitor = step && visitorOf(request.cookies, config.token);
        if (visitor) void send(request, visitor, ...step);
    });
}
