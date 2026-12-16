import type { IncomingHttpHeaders } from 'node:http';
import { GATEWAY_TOKEN_PATTERN } from '../db/gateway-token.js';

/** The header the runner sends where its client lets it name one. */
export const GATEWAY_TOKEN_HEADER = 'x-factory-gateway-token';

const AUTHORIZATION = 'authorization';
const API_KEY = 'x-api-key';
const BEARER_OR_TOKEN = /^(?:bearer|token)\s+(\S+)$/i;
const BASIC = /^basic\s+(\S+)$/i;
const FORWARDED = /^(?:x-forwarded-.*|forwarded|x-real-ip)$/;
const HOP_BY_HOP = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'host',
    'content-length',
]);
/** Never crosses the gateway, in either direction. */
const CREDENTIAL_HEADERS = new Set([
    AUTHORIZATION,
    API_KEY,
    GATEWAY_TOKEN_HEADER,
    'cookie',
    'set-cookie',
    'www-authenticate',
]);
const ACCEPT_ENCODING = 'accept-encoding';
const CONTENT_ENCODING = 'content-encoding';
export const REDACTED = '[redacted]';

const first = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

const basicText = (encoded: string | undefined): string | undefined =>
    encoded === undefined ? undefined : Buffer.from(encoded, 'base64').toString('utf8');

/** The password of a Basic credential: git sends the token there. */
const basicPassword = (encoded: string | undefined): string | undefined => {
    const text = basicText(encoded);
    return text === undefined ? undefined : text.slice(text.indexOf(':') + 1);
};

/** The gateway token a request carries, or null. Order: the custom header, Bearer or `token`, Basic password, `x-api-key`. */
export function gatewayTokenOf(headers: IncomingHttpHeaders): string | null {
    const authorization = first(headers[AUTHORIZATION]) ?? '';
    const candidates = [
        first(headers[GATEWAY_TOKEN_HEADER]),
        BEARER_OR_TOKEN.exec(authorization)?.[1],
        basicPassword(BASIC.exec(authorization)?.[1]),
        first(headers[API_KEY]),
    ];
    return candidates.find((c): c is string => c !== undefined && GATEWAY_TOKEN_PATTERN.test(c)) ?? null;
}

/** The client's headers for the upstream: no credential, hop-by-hop, forwarding or encoding header. */
export function upstreamRequestHeaders(headers: IncomingHttpHeaders): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
        if (value === undefined || HOP_BY_HOP.has(name) || CREDENTIAL_HEADERS.has(name)) continue;
        if (FORWARDED.test(name) || name === ACCEPT_ENCODING) continue;
        out[name] = Array.isArray(value) ? value.join(', ') : value;
    }
    return out;
}

/**
 * The upstream's headers for the client: no credential or hop-by-hop header, no header the route itself named as a
 * credential (`routeHeaderNames`, any case), and no `content-encoding` (the body arrives decoded).
 */
export function clientResponseHeaders(
    headers: Headers,
    routeHeaderNames: readonly string[] = []
): Record<string, string> {
    const out: Record<string, string> = {};
    const routeOwn = new Set(routeHeaderNames.map((name) => name.toLowerCase()));
    for (const [name, value] of headers) {
        if (HOP_BY_HOP.has(name) || CREDENTIAL_HEADERS.has(name) || routeOwn.has(name) || name === CONTENT_ENCODING)
            continue;
        out[name] = value;
    }
    return out;
}

/** Every value a call carried as a credential: each header value, the part after `Scheme `, and a Basic value decoded. */
export function credentialValues(headers: Record<string, string>): string[] {
    const values = new Set<string>();
    for (const value of Object.values(headers)) {
        values.add(value);
        const space = value.indexOf(' ');
        if (space > 0) values.add(value.slice(space + 1));
        const decoded = basicText(BASIC.exec(value)?.[1]);
        if (decoded !== undefined) {
            values.add(decoded);
            values.add(basicPassword(BASIC.exec(value)?.[1]) ?? decoded);
        }
    }
    return [...values].filter((v) => v.length > 0);
}

/** Replaces every secret in `text` with `[redacted]`, the longest first. */
export const scrubSecrets = (text: string, secrets: readonly string[]): string =>
    [...secrets].sort((a, b) => b.length - a.length).reduce((acc, secret) => acc.split(secret).join(REDACTED), text);
