import type { Transform } from 'node:stream';
import type { Logger } from 'pino';
import type { Sql } from 'postgres';
import type { GatewayAttempt } from '../db/attempt-of-gateway-token.js';
import type { SecretStore } from '../secrets/secret-store.js';
import type { GatewayIntegrations } from './gateway-integrations.js';
import type { GatewayGithub } from './github-mint.js';
import type { GatewayConfig } from './gateway-config.js';

/** The reserved route ids. A route is served under the URL prefix `/` + id. */
export const GATEWAY_ROUTE_IDS = ['anthropic', 'openai', 'git', 'github', 'jira', 'linear', 'bellows'] as const;
export type GatewayRouteId = (typeof GATEWAY_ROUTE_IDS)[number];

/** The codes the pipeline itself answers beyond the shared `ERROR_CODES`. */
export const GATEWAY_ERROR = {
    upstreamUnavailable: 'UPSTREAM_UNAVAILABLE',
    upstreamTimeout: 'UPSTREAM_TIMEOUT',
    upstreamErrorTooLarge: 'UPSTREAM_ERROR_TOO_LARGE',
    noBoardUrl: 'NO_BOARD_URL',
} as const;

/** What a route sees of a request: the client's headers arrive without any credential header. */
export interface GatewayRequest {
    method: string;
    /** The path after the route prefix: empty, or starting with `/`; percent-encoding untouched. */
    path: string;
    /** The raw query string without the `?`. */
    query: string;
    headers: Record<string, string>;
    /** The attempt's own gateway token, for a route whose upstream authenticates the attempt itself (bellows). */
    gatewayToken: string;
}

/** The call to make: a URL the route built with `upstreamUrl`, and the credential headers to add. */
export interface GatewayUpstream {
    url: URL;
    headers: Record<string, string>;
    guardBody?: () => BodyGuard;
}

/** A check on the request body that can refuse before the upstream is called: the pipeline pipes the body through `stream` and, when the call fails, answers `refusal()` if it is set. */
export interface BodyGuard {
    stream: Transform;
    refusal(): GatewayRefusal | null;
}

/** A route's own refusal (no connection for this task, a path outside its allowlist). */
export interface GatewayRefusal {
    refused: true;
    status: number;
    code: string;
    message: string;
    /** Machine-readable fields merged into the refusal body. */
    details?: Record<string, unknown>;
}

/** What a route may use to resolve a credential. `sql` is the request-role pool: read through `orgSql(sql, attempt.orgId)`. */
export interface GatewayRouteDeps {
    sql: Sql;
    secrets: SecretStore;
    log: Logger;
    /** Present when the gateway holds a GitHub App; the git route answers 409 without it. */
    github?: GatewayGithub;
    config: GatewayConfig;
    /** The credential resolver and provider API bases of the outbound OAuth routes. */
    integrations: GatewayIntegrations;
}

/**
 * A route. Pure resolution: it answers where the request goes and which credential headers it carries; the
 * pipeline makes the call, streams the answer and strips what must not cross. A throw is answered 503.
 */
export interface GatewayRoute {
    readonly id: GatewayRouteId;
    resolve(
        request: GatewayRequest,
        attempt: GatewayAttempt,
        deps: GatewayRouteDeps
    ): Promise<GatewayUpstream | GatewayRefusal>;
}

export const isRefusal = (answer: GatewayUpstream | GatewayRefusal): answer is GatewayRefusal => 'refused' in answer;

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
 * The URL for `base` + the request's path and query, or null when the path could leave the base: it must be empty
 * or start with `/`, and no decoded form may hold a `.` or `..` segment or a backslash. The host never comes from
 * the request.
 */
export function upstreamUrl(base: string, { path, query }: Pick<GatewayRequest, 'path' | 'query'>): URL | null {
    const decoded = decodedFully(path);
    const shapeless = path !== '' && !path.startsWith('/');
    if (decoded === null || shapeless || CLIMB.test(path) || CLIMB.test(decoded) || BACKSLASH.test(decoded)) {
        return null;
    }
    const url = new URL(`${base.replace(/\/+$/, '')}${path}`);
    url.search = query === '' ? '' : `?${query}`;
    return url;
}
