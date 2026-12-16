import { pipeline, Readable, Transform } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
    clientResponseHeaders,
    credentialValues,
    scrubSecrets,
    upstreamRequestHeaders,
} from './gateway-credentials.js';
import { GATEWAY_ERROR, type GatewayUpstream } from './gateway-route.js';

const HTTP_BAD_GATEWAY = 502;
const HTTP_GATEWAY_TIMEOUT = 504;
const HTTP_ERROR_FLOOR = 400;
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

function callUpstream(
    request: FastifyRequest,
    upstream: GatewayUpstream,
    signal: AbortSignal,
    fetchImpl: typeof fetch
): Promise<Response> {
    const forwardsBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== undefined;
    const init = {
        method: request.method,
        headers: { ...upstreamRequestHeaders(request.headers), ...upstream.headers },
        body: forwardsBody ? (Readable.toWeb(request.body as Readable) as ReadableStream<Uint8Array>) : undefined,
        duplex: 'half',
        redirect: 'manual',
        signal,
    } as RequestInit;
    return fetchImpl(upstream.url, init);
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

/**
 * Calls the resolved upstream and streams the answer back. The client closing aborts the call; no first header
 * within `headersTimeoutMs` answers 504; a body silent for `idleTimeoutMs` is destroyed; a 4xx or 5xx body is read
 * (at most 1 MiB), scrubbed of the route's credential values and sent whole. Redirects are returned, not followed.
 */
export async function relay(
    request: FastifyRequest,
    reply: FastifyReply,
    upstream: GatewayUpstream,
    options: RelayOptions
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
    try {
        response = await callUpstream(request, upstream, controller.signal, options.fetchImpl);
    } catch {
        return timedOut
            ? failure(
                  reply,
                  HTTP_GATEWAY_TIMEOUT,
                  GATEWAY_ERROR.upstreamTimeout,
                  'The upstream did not answer in time.'
              )
            : failure(reply, HTTP_BAD_GATEWAY, GATEWAY_ERROR.upstreamUnavailable, 'The upstream could not be reached.');
    } finally {
        clearTimeout(timer);
    }
    const headers = clientResponseHeaders(response.headers, Object.keys(upstream.headers));
    if (response.body === null) return reply.code(response.status).headers(headers).send();
    const body = pipeline(Readable.fromWeb(response.body as never), idleGuard(options.idleTimeoutMs), (error) => {
        if (error) request.log.warn({ err: error }, 'the upstream stream ended early');
    });
    if (response.status < HTTP_ERROR_FLOOR) return reply.code(response.status).headers(headers).send(body);
    return relayError(reply, { status: response.status, headers, body }, upstream);
}
