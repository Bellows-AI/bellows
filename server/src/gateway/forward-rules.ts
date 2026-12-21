import type { IncomingHttpHeaders } from 'node:http';
import type { GatewayRouteId } from './gateway-route.js';

/**
 * The one place the gateway decides what crosses it: which request headers a route forwards, which response headers
 * come back, whether a path stays inside its route, and whether two URLs share an origin. A route or relay never
 * keeps its own check. The relays' copy is `docker/executor-common/forward-rules.cjs`; the Grit rule
 * `lint/no-origin-prefix-match.grit` and `driver/test/relay-origin-scan.test.ts` ban the prefix-match form.
 */

/** The header the runner sends where its client lets it name one. */
export const GATEWAY_TOKEN_HEADER = 'x-factory-gateway-token';

/** The header a Jira or Linear helper names its operation in; the route reads it and the upstream gets it too. */
export const OPERATION_HEADER = 'x-factory-operation';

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
    'user-agent',
    'if-none-match',
    'if-modified-since',
    'cache-control',
];
/**
 * One provider's request headers: the SDK-version and feature headers its real clients send. A route lists the
 * families of every provider it can reach — the `openai` route serves OpenCode's built-in `anthropic`, `openai` and
 * `openrouter` providers and any custom provider block, so it carries all three.
 */
const STAINLESS = { exact: [], prefixes: ['x-stainless-'] } satisfies HeaderAllowlist;
const ANTHROPIC = { exact: ['x-app'], prefixes: ['anthropic-', 'x-claude-code-'] } satisfies HeaderAllowlist;
const OPENAI = { exact: [], prefixes: ['openai-'] } satisfies HeaderAllowlist;
/** OpenRouter's attribution headers, which OpenCode's provider options may name (`CREDENTIAL_FREE_HEADERS`). */
const OPENROUTER = { exact: ['http-referer', 'x-title'], prefixes: [] } satisfies HeaderAllowlist;
const GIT = { exact: ['git-protocol', 'pragma', CONTENT_ENCODING], prefixes: [] } satisfies HeaderAllowlist;
/** gh's own: the API version, the GraphQL feature flags and the caller's time zone. */
const GITHUB = { exact: ['graphql-features', 'time-zone'], prefixes: ['x-github-'] } satisfies HeaderAllowlist;
const CONNECTION = { exact: [OPERATION_HEADER], prefixes: [] } satisfies HeaderAllowlist;
/** The board's MCP reads the client's protocol version (server/src/mcp/routes.ts); it keeps no session. */
const MCP = { exact: ['mcp-protocol-version'], prefixes: [] } satisfies HeaderAllowlist;

const union = (...lists: HeaderAllowlist[]): HeaderAllowlist => ({
    exact: lists.flatMap((list) => list.exact),
    prefixes: lists.flatMap((list) => list.prefixes),
});

/** What each route forwards besides the common content headers. The denylist above is a floor no entry overrides. */
const ROUTE_HEADERS: Record<GatewayRouteId, HeaderAllowlist> = {
    anthropic: union(ANTHROPIC, STAINLESS),
    openai: union(ANTHROPIC, OPENAI, OPENROUTER, STAINLESS),
    git: GIT,
    github: GITHUB,
    jira: CONNECTION,
    linear: CONNECTION,
    bellows: MCP,
};

const denied = (name: string): boolean =>
    HOP_BY_HOP.has(name) || CREDENTIAL_HEADERS.has(name) || FORWARDED.test(name) || name === ACCEPT_ENCODING;

/** The entity headers (`content-type`, `content-language`, …) every route forwards; `content-length` is hop-by-hop. */
const ENTITY_PREFIX = 'content-';

const allowed = (name: string, routeId: GatewayRouteId): boolean => {
    const { exact, prefixes } = ROUTE_HEADERS[routeId];
    return (
        name.startsWith(ENTITY_PREFIX) ||
        COMMON_HEADERS.includes(name) ||
        exact.includes(name) ||
        prefixes.some((prefix) => name.startsWith(prefix))
    );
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
