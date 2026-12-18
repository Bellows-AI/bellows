import type { ReviewClaim } from '../board/board.js';
import { REVIEW_GATEWAY_TOKEN_ENV, REVIEW_GATEWAY_URL_ENV } from '../claim.js';
import type { DriverConfig } from '../config.js';
import { CLAUDE_CODE } from '../executors.js';

/**
 * The env entries that give a Claude Code review step the review's own gateway pair, or none: the review's token,
 * never the caller's, and only when the driver knows the gateway. `gateway-client.cjs` answers them to the entrypoint's
 * gateway block and `apiKeyHelper`; a step with no pair ends in the entrypoint's exit 78.
 */
export function reviewGatewayEnv(
    config: Pick<DriverConfig, 'gatewayUrl'>,
    review: ReviewClaim
): Record<string, string> {
    if (review.executorType !== CLAUDE_CODE || config.gatewayUrl === null || !review.gatewayToken) return {};
    return { [REVIEW_GATEWAY_URL_ENV]: config.gatewayUrl, [REVIEW_GATEWAY_TOKEN_ENV]: review.gatewayToken };
}
