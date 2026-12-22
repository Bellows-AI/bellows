import { pipeline, Readable, Transform } from 'node:stream';
import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { forwardedRequestHeaders, forwardedResponseHeaders } from './forward-rules.js';
import { credentialValues, scrubSecrets } from './gateway-credentials.js';
import { type BodyGuard, GATEWAY_ERROR, type GatewayRouteId, type GatewayUpstream } from './gateway-route.js';

const HTTP_BAD_REQUEST = 400;
const HTTP_BAD_GATEWAY = 502;
const HTTP_GATEWAY_TIMEOUT = 504;
const HTTP_ERROR_FLOOR = 400;
const MAX_ERROR_DEPTH = 5;
const BODY_NOT_ACCEPTED_MESSAGE = 'The upstream did not accept the request body.';
const UNREACHABLE_MESSAGE = 'The upstream could not be reached.';
/** The most of an upstream error body the gateway reads to scrub it. */
export const ERROR_BODY_MAX_BYTES = 1_048_576;

export interface RelayOptions {
    /** Wall-clock bound for connect, TLS and the first response header. */
    headersTimeoutMs: number;
    /** The longest an upstream body may stay silent. */
    idleTimeoutMs: number;
    fetchImpl: typeof fetch;
}

const failure = (reply: FastifyReply, status: number, code: string, error: string) =>
    reply.code(status).send({ error, code });

/** Destroys the stream when nothing passes through it for `ms`. */
function idleGuard(ms: number): Transform {
    let timer: NodeJS.Timeout | undefined;
    const arm = (guard: Transform) => {
        clearTimeout(timer);
        timer = setTimeout(() => guard.destroy(new Error('the upstream stream went idle')), ms);
    };
    const guard = new Transform({
        transform(chunk, _encoding, done) {
            arm(this);
            done(null, chunk);
        },
        flush(done) {
            clearTimeout(timer);
            done();
        },
        destroy(error, done) {
            clearTimeout(timer);
            done(error);
        },
    });
    arm(guard);
    return guard;
}

async function readCapped(stream: Readable, max: number): Promise<string | null> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
        size += (chunk as Buffer).length;
        if (size > max) {
            stream.destroy();
            return null;
        }
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
}

/** Transmission state of one upstream call: whether a request body is being sent to it. */
interface Transmission {
    hasBody: boolean;
}

const CONNECT_PHASE_SYSCALLS = new Set(['connect', 'getaddrinfo']);
const CONNECT_PHASE_CODES = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

interface ErrorNode {
    code?: unknown;
    syscall?: unknown;
    cause?: unknown;
    errors?: unknown;
}

/** Whether any error in the `cause` chain, or in an `AggregateError`'s `errors`, is a connect-phase failure. */
const failedConnecting = (error: unknown, depth = 0): boolean => {
    const node = error as ErrorNode | null;
    if (typeof node !== 'object' || node === null || depth > MAX_ERROR_DEPTH) return false;
    if (CONNECT_PHASE_SYSCALLS.has(String(node.syscall)) || CONNECT_PHASE_CODES.has(String(node.code))) return true;
    const nested = Array.isArray(node.errors) ? (node.errors as unknown[]) : [];
    return [node.cause, ...nested].some((inner) => failedConnecting(inner, depth + 1));
};

/**
 * A failure once connected, with a request body in flight, is a mid-body close whatever its code (EPIPE, ECONNRESET,
 * a socket closed): the upstream's answer, if any, is gone with the socket. Otherwise it never connected.
 */
const unavailableMessage = (transmission: Transmission, error: unknown): string =>
    transmission.hasBody && !failedConnecting(error) ? BODY_NOT_ACCEPTED_MESSAGE : UNREACHABLE_MESSAGE;

function callUpstream(
    request: FastifyRequest,
    upstream: GatewayUpstream,
    body: Readable | undefined,
    options: { routeId: GatewayRouteId; signal: AbortSignal; fetchImpl: typeof fetch }
): Promise<Response> {
    const forwardsBody = request.method !== 'GET' && request.method !== 'HEAD' && body !== undefined;
    const init = {
        method: request.method,
        headers: { ...forwardedRequestHeaders(request.headers, options.routeId), ...upstream.headers },
        body: forwardsBody ? (Readable.toWeb(body) as ReadableStream<Uint8Array>) : undefined,
        duplex: 'half',
        redirect: 'manual',
        signal: options.signal,
    } as RequestInit;
    return options.fetchImpl(upstream.url, init);
}

async function relayError(
    reply: FastifyReply,
    response: { status: number; headers: Record<string, string>; body: Readable },
    upstream: GatewayUpstream
): Promise<FastifyReply> {
    let text: string | null;
    try {
        text = await readCapped(response.body, ERROR_BODY_MAX_BYTES);
    } catch {
        return failure(
            reply,
            HTTP_BAD_GATEWAY,
            GATEWAY_ERROR.upstreamUnavailable,
            'The upstream error could not be read.'
        );
    }
    if (text === null) {
        return failure(
            reply,
            HTTP_BAD_GATEWAY,
            GATEWAY_ERROR.upstreamErrorTooLarge,
            'The upstream error was too large to relay.'
        );
    }
    return reply
        .code(response.status)
        .headers(response.headers)
        .send(scrubSecrets(text, credentialValues(upstream.headers)));
}

/** Tells the route the upstream's status; a hook that fails is logged and never changes the answer. */
async function notifyStatus(request: FastifyRequest, upstream: GatewayUpstream, status: number): Promise<void> {
    if (!upstream.onStatus) return;
    try {
        await upstream.onStatus(status);
    } catch (error) {
        request.log.warn({ err: error }, 'the upstream status hook failed');
    }
}

/**
 * Calls the resolved upstream and streams the answer back. The client closing aborts the call; no first header
 * within `headersTimeoutMs` answers 504; a body silent for `idleTimeoutMs` is destroyed; a 4xx or 5xx body is read
 * (at most 1 MiB), scrubbed of the route's credential values and sent whole. Redirects are returned, not followed.
 */
export async function relay(
    request: FastifyRequest,
    reply: FastifyReply,
    upstream: GatewayUpstream,
    options: RelayOptions & { routeId: GatewayRouteId }
): Promise<FastifyReply> {
    // The client may have gone while the token and the route were being resolved: its `close` already fired.
    if (reply.raw.destroyed) return reply;
    const controller = new AbortController();
    reply.raw.once('close', () => {
        if (!reply.raw.writableFinished) controller.abort();
    });
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, options.headersTimeoutMs);
    let response: Response;
    let guard: BodyGuard | undefined;
    const transmission: Transmission = { hasBody: false };
    try {
        guard = upstream.guardBody?.();
        const source = request.body as Readable | undefined;
        if (guard && source === undefined) {
            return failure(reply, HTTP_BAD_REQUEST, ERROR_CODES.BAD_BODY, 'The push body is missing.');
        }
        const body = guard && source ? pipeline(source, guard.stream, () => {}) : source;
        transmission.hasBody = body !== undefined && request.method !== 'GET' && request.method !== 'HEAD';
        response = await callUpstream(request, upstream, body, {
            routeId: options.routeId,
            signal: controller.signal,
            fetchImpl: options.fetchImpl,
        });
    } catch (error) {
        const refused = guard?.refusal();
        if (refused) return failure(reply, refused.status, refused.code, refused.message);
        return timedOut
            ? failure(
                  reply,
                  HTTP_GATEWAY_TIMEOUT,
                  GATEWAY_ERROR.upstreamTimeout,
                  'The upstream did not answer in time.'
              )
            : failure(
                  reply,
                  HTTP_BAD_GATEWAY,
                  GATEWAY_ERROR.upstreamUnavailable,
                  unavailableMessage(transmission, error)
              );
    } finally {
        clearTimeout(timer);
    }
    await notifyStatus(request, upstream, response.status);
    const headers = forwardedResponseHeaders(response.headers, Object.keys(upstream.headers));
    if (response.body === null) return reply.code(response.status).headers(headers).send();
    const body = pipeline(Readable.fromWeb(response.body as never), idleGuard(options.idleTimeoutMs), (error) => {
        if (error) request.log.warn({ err: error }, 'the upstream stream ended early');
    });
    if (response.status < HTTP_ERROR_FLOOR) return reply.code(response.status).headers(headers).send(body);
    return relayError(reply, { status: response.status, headers, body }, upstream);
}
