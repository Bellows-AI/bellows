import { CLAUDE_CODE, CLAUDE_GATEWAY_NAMES } from '@factory-ai/core/contract';
import type { Claim } from '../../db/jobs/job-store-claim-types.js';

const CONFIG_ENV = 'CLAUDE_CODE_CONFIG_CONTENT';
const routed = new Set(CLAUDE_GATEWAY_NAMES);
const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** The settings JSON with the gateway-routed names removed from its `env`; text that does not parse is returned as is (the entrypoint strips again). */
function strippedConfig(text: string): string {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return text;
    }
    if (!isRecord(parsed) || !isRecord(parsed.env)) return text;
    const env = Object.fromEntries(Object.entries(parsed.env).filter(([name]) => !routed.has(name)));
    return JSON.stringify({ ...parsed, env });
}

/**
 * A Claude Code agent claim, or one with no executor type (it runs the default Claude image), that carries a gateway
 * token reaches the driver with no model credential or endpoint: the gateway resolves them per request
 * (`server/src/gateway/routes/anthropic.ts`). Any other claim is returned as it is.
 */
export function withoutModelRoute(claim: Claim): Claim {
    if (
        (claim.executorType !== null && claim.executorType !== CLAUDE_CODE) ||
        !claim.gatewayToken ||
        claim.env === undefined
    )
        return claim;
    const env = Object.fromEntries(
        Object.entries(claim.env)
            .filter(([name]) => !routed.has(name))
            .map(([name, value]) => [name, name === CONFIG_ENV ? strippedConfig(value) : value])
    );
    return { ...claim, env };
}
