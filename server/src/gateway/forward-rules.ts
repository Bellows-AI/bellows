import { CONTENT_TYPE_HEADER } from '@factory-ai/core/contract';
import type { IncomingHttpHeaders } from 'node:http';
import type { GatewayRouteId } from './gateway-route.js';
import { OPERATION_HEADER } from './routes/connection-route.js';

/**
 * The one place the gateway decides what crosses it: which request headers a route forwards, which response headers
 * come back, whether a path stays inside its route, and whether two URLs share an origin. A route or relay never
 * keeps its own check. The relays' copy is `docker/executor-common/forward-rules.cjs`; the Grit rule
 * `lint/no-origin-prefix-match.grit` and `driver/test/relay-origin-scan.test.ts` ban the prefix-match form.
 */

/** The header the runner sends where its client lets it name one. */
export const GATEWAY_TOKEN_HEADER = 'x-factory-gateway-token';

const FORWARDED = /^(?:x-forwarded-.*|forwarded|x-real-ip)$/;
const HOP_BY_HOP = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'proxy-connection',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'host',
    'content-length',
]);
/** Never crosses the gateway, in either direction. */
const CREDENTIAL_HEADERS = new Set([
    'authorization',
    'x-api-key',
    GATEWAY_TOKEN_HEADER,
    'cookie',
    'set-cookie',
    'www-authenticate',
]);
const ACCEPT_ENCODING = 'accept-encoding';
const CONTENT_ENCODING = 'content-encoding';

interface HeaderAllowlist {
    exact: readonly string[];
    prefixes: readonly string[];
}

const COMMON_HEADERS = [
    'accept',
    'accept-language',
    CONTENT_TYPE_HEADER,
    'user-agent',
    'if-none-match',
    'if-modified-since',
    'cache-control',
];
const STAINLESS = 'x-stainless-';

/** What each route forwards besides the common content headers. The denylist above is a floor no entry overrides. */
const ROUTE_HEADERS: Record<GatewayRouteId, HeaderAllowlist> = {
    anthropic: { exact: [], prefixes: ['anthropic-', STAINLESS] },
    openai: { exact: [], prefixes: ['openai-', STAINLESS] },
    git: { exact: ['git-protocol', CONTENT_ENCODING], prefixes: [] },
    github: { exact: [], prefixes: ['x-github-'] },
    jira: { exact: [OPERATION_HEADER], prefixes: [] },
    linear: { exact: [OPERATION_HEADER], prefixes: [] },
};

const denied = (name: string): boolean =>
    HOP_BY_HOP.has(name) || CREDENTIAL_HEADERS.has(name) || FORWARDED.test(name) || name === ACCEPT_ENCODING;

const allowed = (name: string, routeId: GatewayRouteId): boolean => {
    const { exact, prefixes } = ROUTE_HEADERS[routeId];
    return COMMON_HEADERS.includes(name) || exact.includes(name) || prefixes.some((prefix) => name.startsWith(prefix));
};

/** The client's headers for the upstream: only what the route allows, and never a credential, hop-by-hop or forwarding header. */
export function forwardedRequestHeaders(headers: IncomingHttpHeaders, routeId: GatewayRouteId): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [rawName, value] of Object.entries(headers)) {
        const name = rawName.toLowerCase();
        if (value === undefined || denied(name) || !allowed(name, routeId)) continue;
        out[name] = Array.isArray(value) ? value.join(', ') : value;
    }
    return out;
}

/**
 * The upstream's headers for the client: no credential or hop-by-hop header, no header the route itself named as a
 * credential (`routeHeaderNames`, any case), and no `content-encoding` (the body arrives decoded).
 */
export function forwardedResponseHeaders(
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

const CLIMB = /(^|\/)\.{1,2}(\/|$)/;
const BACKSLASH = /\\/;
const MAX_DECODES = 3;

/** The path decoded until it stops changing; null when it is not valid percent-encoding. */
function decodedFully(path: string): string | null {
    let current = path;
    for (let pass = 0; pass < MAX_DECODES; pass++) {
        let next: string;
        try {
            next = decodeURIComponent(current);
        } catch {
            return null;
        }
        if (next === current) return current;
        current = next;
    }
    return current;
}

/**
 * Whether a route path stays inside its route: empty or starting with `/`, valid percent-encoding, and no decoded
 * form holding a `.` or `..` segment or a backslash.
 */
export function safeRoutePath(path: string): boolean {
    const decoded = decodedFully(path);
    const shapeless = path !== '' && !path.startsWith('/');
    return !(decoded === null || shapeless || CLIMB.test(path) || CLIMB.test(decoded) || BACKSLASH.test(decoded));
}

const parsed = (url: string | URL): URL | null => {
    try {
        return new URL(url);
    } catch {
        return null;
    }
};

/** Whether two URLs share protocol, host and effective port. A URL that does not parse is never the same origin. */
export function sameOrigin(a: string | URL, b: string | URL): boolean {
    const left = parsed(a);
    const right = parsed(b);
    return left !== null && right !== null && left.origin !== 'null' && left.origin === right.origin;
}
