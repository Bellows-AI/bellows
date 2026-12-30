import type { ReviewClaim } from '../board/board.js';
import { REVIEW_GATEWAY_TOKEN_ENV, REVIEW_GATEWAY_URL_ENV } from '../claim.js';
import type { DriverConfig } from '../config.js';
import { CLAUDE_CODE, OPENCODE } from '../executors.js';
import { RELAY_KEY_HEADER } from '../master-prompt.js';

/** The loopback form the board writes for a routed provider (`modelRouteBaseUrl` of core/src/gateway-model-route.ts); a test pins the copy. */
const ROUTED_PREFIX = 'http://127.0.0.1:18788/openai/';
/** The relay's port, as `URL.port` spells it: any other spelling of it in a block is refused, never forwarded. */
const RELAY_PORT = '18788';
/** A copy of `MODEL_ROUTE_SLUG` (core/src/gateway-model-route.ts); a test pins it. */
const ROUTE_SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
const CONFIG_ENV = 'OPENCODE_CONFIG_CONTENT';
export const REVIEW_NO_GATEWAY =
    'the review has no credential gateway: set GATEWAY_URL on the driver and deploy the gateway';
export const REVIEW_BAD_RELAY_URL =
    'the review config routes a provider through the runner relay on an unsupported URL';

interface Pair {
    url: string;
    token: string;
}

type BlockKind = 'routed' | 'unsupported' | 'other';

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** The review's pair, or null when the driver has no GATEWAY_URL or the claim no token. */
const pairOf = (config: Pick<DriverConfig, 'gatewayUrl'>, review: ReviewClaim): Pair | null =>
    config.gatewayUrl !== null && review.gatewayToken ? { url: config.gatewayUrl, token: review.gatewayToken } : null;

/** The `baseURL` of a provider block, or null when it has none. */
const baseUrlOf = (block: unknown): string | null =>
    isRecord(block) && isRecord(block.options) && typeof block.options.baseURL === 'string'
        ? block.options.baseURL
        : null;

/** Whether a URL names the relay's port in any spelling (`:018788` included); an unparseable one names none. */
function namesRelayPort(baseURL: string): boolean {
    try {
        return new URL(baseURL).port === RELAY_PORT;
    } catch {
        return false;
    }
}

/**
 * Whether a block is routed: exactly the relay prefix and its own provider id. A block that names the relay port in
 * another spelling (another host, a path that climbs out of `/openai/<id>`, another id) is unsupported.
 */
function kindOf(id: string, block: unknown): BlockKind {
    const baseURL = baseUrlOf(block);
    if (baseURL === null) return 'other';
    if (baseURL === `${ROUTED_PREFIX}${id}` && ROUTE_SLUG.test(id)) return 'routed';
    return baseURL.startsWith(ROUTED_PREFIX) || namesRelayPort(baseURL) ? 'unsupported' : 'other';
}

/** The routed provider block pointed at the gateway under the review's token. */
function routedBlock(id: string, block: Record<string, unknown>, pair: Pair): Record<string, unknown> {
    // The reviewer goes around the relay and holds no key; the header the task's own CLI carries is not its.
    const { headers, ...own } = block.options as Record<string, unknown>;
    const { [RELAY_KEY_HEADER]: _key, ...otherHeaders } = (headers ?? {}) as Record<string, unknown>;
    const options = {
        ...own,
        ...(Object.keys(otherHeaders).length > 0 ? { headers: otherHeaders } : {}),
        baseURL: `${pair.url}/openai/${id}`,
        apiKey: pair.token,
    };
    return { ...block, options };
}

/**
 * What a review step needs to reach the model through the gateway under the review's own token: env entries to add,
 * or the sentence that refuses the review. Claude Code reads the pair through `gateway-client.cjs`; an OpenCode config
 * is rewritten here because the reviewer shares the agent's loopback, whose relay speaks for the caller's attempt.
 */
export function reviewGateway(
    config: Pick<DriverConfig, 'gatewayUrl'>,
    review: ReviewClaim,
    claimEnv: Readonly<Record<string, string>>
): { env: Record<string, string>; refusal: string | null } {
    const pair = pairOf(config, review);
    if (review.executorType !== OPENCODE) {
        const env =
            pair && review.executorType === CLAUDE_CODE
                ? { [REVIEW_GATEWAY_URL_ENV]: pair.url, [REVIEW_GATEWAY_TOKEN_ENV]: pair.token }
                : {};
        return { env, refusal: null };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(claimEnv[CONFIG_ENV] ?? 'null');
    } catch {
        return { env: {}, refusal: null };
    }
    if (!isRecord(parsed) || !isRecord(parsed.provider)) return { env: {}, refusal: null };
    const entries = Object.entries(parsed.provider);
    const kinds = entries.map(([id, block]) => kindOf(id, block));
    if (kinds.includes('unsupported')) return { env: {}, refusal: REVIEW_BAD_RELAY_URL };
    if (!kinds.includes('routed')) return { env: {}, refusal: null };
    if (pair === null) return { env: {}, refusal: REVIEW_NO_GATEWAY };
    const provider: Record<string, unknown> = {};
    entries.forEach(([id, block], i) => {
        provider[id] = kinds[i] === 'routed' ? routedBlock(id, block as Record<string, unknown>, pair) : block;
    });
    return { env: { [CONFIG_ENV]: JSON.stringify({ ...parsed, provider }) }, refusal: null };
}
