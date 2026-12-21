import { isIP } from 'node:net';
import {
    JSON_HEADERS,
    type NotificationEvent,
    REPLAY_FINISHED_KIND,
    type SendResult,
    WEBHOOK_CHANNEL,
} from '@factory-ai/core/contract';
import {
    bareHost,
    openPinnedRequest,
    PinError,
    pinnedAddress,
    type Resolve,
    systemResolve,
} from '../net/pinned-request.js';
import { isSpecialUseAddress } from '../oauth/special-use-address.js';
import type { ConfigCheck, NotificationConnector } from './connector.js';

/**
 * The webhook channel (docs/replays.md): one https URL per subscription, its URL the subscription's credential and the
 * config always `{}`. It carries the machine events only (`replay.finished`), as one JSON POST. The destination is
 * resolved and pinned (DNS-rebinding safe), a special-use address is refused, a redirect is never followed and the
 * answer's body is never read.
 */

export type WebhookConfig = Record<string, never>;

export interface WebhookAnswer {
    status: number;
    headers: Headers;
}

/** One POST over a connection to `address`; injectable so a test aims it at a local server. */
export type Post = (request: {
    url: URL;
    address: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
}) => Promise<WebhookAnswer>;

const MS_PER_SECOND = 1000;
const HTTP_OK_FIRST = 200;
const HTTP_OK_LAST = 299;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_GONE = 410;
const HTTP_TOO_LARGE = 413;
const HTTP_UNPROCESSABLE = 422;
const HTTP_RATE_LIMITED = 429;
const LOCALHOST = 'localhost';

const refuse = (problem: string): ConfigCheck<never> => ({ ok: false, problems: [problem] });

function validateConfig(raw: unknown): ConfigCheck<WebhookConfig> {
    const plain = typeof raw === 'object' && raw !== null && !Array.isArray(raw);
    return plain && Object.keys(raw).length === 0 ? { ok: true, config: {} } : refuse('config must be {}');
}

function validateCredential(raw: unknown): ConfigCheck<string> {
    if (typeof raw !== 'string') return refuse('credential must be a string');
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return refuse('credential must be an https URL');
    }
    if (url.protocol !== 'https:') return refuse('credential must be an https URL');
    if (url.username !== '' || url.password !== '' || url.hash !== '') {
        return refuse('credential must not carry credentials or a fragment');
    }
    const host = bareHost(url);
    if (host === LOCALHOST || (isIP(host) !== 0 && isSpecialUseAddress(host))) {
        return refuse('credential must name a public host');
    }
    return { ok: true, config: url.toString() };
}

const secondsToMs = (seconds: number): number | undefined =>
    Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * MS_PER_SECOND) : undefined;

/** The answer as a delivery verdict: only a request the receiver itself refused is permanent. */
function verdictOf({ status, headers }: WebhookAnswer): SendResult {
    if (status >= HTTP_OK_FIRST && status <= HTTP_OK_LAST) return { status: 'delivered' };
    if (status === HTTP_RATE_LIMITED) {
        const header = headers.get('retry-after')?.trim();
        const ms = header ? secondsToMs(Number(header)) : undefined;
        return { status: 'retryable', reason: 'rate-limited', ...(ms === undefined ? {} : { retryAfterMs: ms }) };
    }
    if (status === HTTP_BAD_REQUEST || status === HTTP_TOO_LARGE || status === HTTP_UNPROCESSABLE) {
        return { status: 'permanent', reason: 'payload-refused' };
    }
    if (
        status === HTTP_UNAUTHORIZED ||
        status === HTTP_FORBIDDEN ||
        status === HTTP_NOT_FOUND ||
        status === HTTP_GONE
    ) {
        return { status: 'permanent', reason: 'destination-refused' };
    }
    return { status: 'retryable', reason: 'upstream-error' };
}

/** The default `post`: pinned to the checked address, resolves on the first response and never reads its body. */
const pinnedPost: Post = ({ url, address, headers, body, signal }) =>
    new Promise<WebhookAnswer>((resolve, reject) => {
        const outgoing = openPinnedRequest('POST', url, address, {
            headers,
            onResponse: (response) => {
                const answer = { status: response.statusCode ?? 0, headers: new Headers() };
                for (const [name, value] of Object.entries(response.headers)) {
                    if (typeof value === 'string') answer.headers.set(name, value);
                }
                response.destroy();
                resolve(answer);
            },
        });
        const onAbort = () => outgoing.destroy(new Error('aborted'));
        if (signal.aborted) onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        outgoing.on('error', reject);
        outgoing.on('close', () => signal.removeEventListener('abort', onAbort));
        outgoing.end(body);
    });

/** The resolver, strict: an answer that is not a non-empty list of IP literals is a failed lookup, never an address. */
const confirmed =
    (resolve: Resolve): Resolve =>
    async (hostname) => {
        const answers: unknown = await resolve(hostname);
        if (
            !Array.isArray(answers) ||
            answers.length === 0 ||
            answers.some((a) => typeof a !== 'string' || isIP(a) === 0)
        ) {
            throw new Error('lookup unconfirmed');
        }
        return answers as string[];
    };

const bodyOf = (event: NotificationEvent & { replay: NonNullable<NotificationEvent['replay']> }): string =>
    JSON.stringify({
        event: REPLAY_FINISHED_KIND,
        eventId: event.id,
        id: event.jobId,
        sourceId: event.replay.sourceId,
        status: event.replay.status,
        startExact: event.replay.startExact,
        occurredAt: event.occurredAt,
        link: event.link,
    });

export function createWebhookConnector({
    resolve = systemResolve,
    post = pinnedPost,
}: {
    resolve?: Resolve;
    post?: Post;
} = {}): NotificationConnector<WebhookConfig> {
    const strict = confirmed(resolve);
    return {
        kind: WEBHOOK_CHANNEL,
        validateConfig,
        validateCredential,
        async send(event, _config, credential, signal) {
            if (event.kind !== REPLAY_FINISHED_KIND || !event.replay)
                return { status: 'permanent', reason: 'payload-refused' };
            const url = new URL(credential);
            let address: string;
            try {
                address = await pinnedAddress(url, strict, isSpecialUseAddress);
            } catch (e) {
                if (e instanceof PinError && e.failure === 'address') {
                    return { status: 'permanent', reason: 'destination-refused' };
                }
                return { status: 'retryable', reason: 'transport' };
            }
            const body = bodyOf({ ...event, replay: event.replay });
            let answer: WebhookAnswer;
            try {
                answer = await post({
                    url,
                    address,
                    headers: {
                        ...JSON_HEADERS,
                        'content-length': String(Buffer.byteLength(body)),
                        'x-factory-event': REPLAY_FINISHED_KIND,
                        'x-factory-delivery': event.id,
                    },
                    body,
                    signal,
                });
            } catch {
                return { status: 'retryable', reason: signal.aborted ? 'aborted' : 'transport' };
            }
            return verdictOf(answer);
        },
    };
}
