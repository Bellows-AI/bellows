import { isIP } from 'node:net';
import {
    CLAUDE_CODE_OAUTH_TOKEN,
    CLOUD,
    type DeploymentMode,
    ERROR_CODES,
    isReadOnlyModelOperation,
    MEMBER_ROLE,
    NO_MODEL_MESSAGE,
    redirectsPlatformCredential,
    subscriptionTokenAllowed,
} from '@factory-ai/core/contract';
import type { GatewayAttempt } from '../../db/attempt-of-gateway-token.js';
import { isSpecialUseAddress } from '../../oauth/special-use-address.js';
import { validBase } from '../../provider-keys/input-rules.js';
import {
    type GatewayRefusal,
    type GatewayRequest,
    type GatewayRoute,
    type GatewayRouteDeps,
    type GatewayUpstream,
    upstreamUrl,
} from '../gateway-route.js';
import { resolveAttemptExecutor } from '../model-credential.js';

export const ANTHROPIC_DEFAULT_BASE = 'https://api.anthropic.com';
export const OAUTH_BETA = 'oauth-2025-04-20';
export const MODEL_ERROR = {
    refused: 'MODEL_REFUSED',
    upstreamRefused: 'MODEL_UPSTREAM_REFUSED',
    operationRefused: 'MODEL_OPERATION_REFUSED',
} as const;
export const MODEL_OPERATION_REFUSED_MESSAGE = 'This run may use the model for inference only. Do not retry.';
const API_KEY = 'ANTHROPIC_API_KEY';
const AUTH_TOKEN = 'ANTHROPIC_AUTH_TOKEN';
const BASE_URL = 'ANTHROPIC_BASE_URL';

export const MODEL_SOURCE = { member: MEMBER_ROLE, org: 'org', platform: 'platform' } as const;
export type ModelSource = (typeof MODEL_SOURCE)[keyof typeof MODEL_SOURCE];
export interface ModelUpstream extends GatewayUpstream {
    source: ModelSource;
}
export interface AnthropicInput {
    /** The effective env the claim resolves (`resolveClaimExecutor`'s `claimEnv`). */
    env: Readonly<Record<string, string>>;
    /** The organization key seam's env-shaped answer, or null. */
    org: Readonly<Record<string, string>> | null;
    /** `GatewayConfig.platformCredentials`. */
    platform: Readonly<Record<string, string>>;
    mode: DeploymentMode;
    subscriptionAllowed: boolean;
    request: GatewayRequest;
}

const nonEmpty = (value: string | undefined): value is string => value !== undefined && value !== '';
const refuse = (code: string, message: string): GatewayRefusal => ({ refused: true, status: 403, code, message });

const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, '');

/** Whether a cloud deployment lets a member's base URL be called from the gateway. */
export function cloudEndpointAllowed(raw: string): boolean {
    const url = new URL(raw);
    const host = hostOf(url);
    if (url.protocol !== 'https:' || host === 'localhost') return false;
    return !(isIP(host) !== 0 && isSpecialUseAddress(host));
}

const CREDENTIAL_NAMES = [API_KEY, AUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN];

/** The credential headers for the winning name: an API key and a bearer together, or the subscription bearer with its beta flag. */
function credentialHeaders(
    key: string | undefined,
    bearer: string | undefined,
    oauth: string | undefined,
    request: GatewayRequest
) {
    const headers: Record<string, string> = {};
    if (key !== undefined) headers['x-api-key'] = key;
    if (bearer !== undefined) headers.authorization = `Bearer ${bearer}`;
    if (oauth !== undefined) {
        headers.authorization = `Bearer ${oauth}`;
        const flags = (request.headers['anthropic-beta'] ?? '')
            .split(',')
            .map((flag) => flag.trim())
            .filter(Boolean);
        headers['anthropic-beta'] = (flags.includes(OAUTH_BETA) ? flags : [...flags, OAUTH_BETA]).join(',');
    }
    return headers;
}

/** The base URL the effective env names, without a trailing `/v1`, or null when this deployment refuses it. */
function endpointOf(effective: Readonly<Record<string, string>>, mode: DeploymentMode): string | null {
    const raw = (nonEmpty(effective[BASE_URL]) ? effective[BASE_URL] : ANTHROPIC_DEFAULT_BASE)
        .replace(/\/+$/, '')
        .replace(/\/v1$/, '');
    return validBase(raw) && (mode !== CLOUD || cloudEndpointAllowed(raw)) ? raw : null;
}

export function anthropicUpstreamOf(input: AnthropicInput): ModelUpstream | GatewayRefusal {
    const { env, org, platform, mode, subscriptionAllowed, request } = input;
    const subscriptionClosed = mode === CLOUD && !subscriptionAllowed;
    // The organization key may not smuggle a subscription token into cloud: `resolveClaimExecutor` never saw it.
    const orgNames: Record<string, string> = Object.fromEntries(
        Object.entries(org ?? {}).filter(
            ([name]) => !Object.hasOwn(env, name) && !(subscriptionClosed && name === CLAUDE_CODE_OAUTH_TOKEN)
        )
    );
    const memberNamed = CREDENTIAL_NAMES.some((name) => nonEmpty(env[name]));
    const fromOrg = !memberNamed && CREDENTIAL_NAMES.some((name) => nonEmpty(orgNames[name]));
    const effective: Record<string, string> = memberNamed ? { ...env } : { ...env, ...orgNames };
    // The platform credential never follows a member redirect in cloud, and a subscription token never in cloud for an unlisted organization.
    const platformOpen = !(mode === CLOUD && redirectsPlatformCredential({ ...effective }) !== null);
    let platformUsed = false;
    const credentialOf = (name: string): string | undefined => {
        if (nonEmpty(effective[name])) return effective[name];
        if (Object.hasOwn(effective, name) || !platformOpen || !nonEmpty(platform[name])) return undefined;
        if (name === CLAUDE_CODE_OAUTH_TOKEN && subscriptionClosed) return undefined;
        platformUsed = true;
        return platform[name];
    };
    const key = credentialOf(API_KEY);
    const bearer = credentialOf(AUTH_TOKEN);
    const oauth = key === undefined && bearer === undefined ? credentialOf(CLAUDE_CODE_OAUTH_TOKEN) : undefined;
    const headers = credentialHeaders(key, bearer, oauth, request);
    if (Object.keys(headers).length === 0) return refuse(ERROR_CODES.NO_MODEL, NO_MODEL_MESSAGE);
    const base = endpointOf(effective, mode);
    const url = base === null ? null : upstreamUrl(base, request);
    if (url === null) {
        return refuse(
            MODEL_ERROR.upstreamRefused,
            'The model endpoint is not allowed in this deployment: it must be an https address that is not private.'
        );
    }
    const source = memberNamed ? MODEL_SOURCE.member : fromOrg ? MODEL_SOURCE.org : MODEL_SOURCE.platform;
    return { url, headers, source: platformUsed || memberNamed || fromOrg ? source : MODEL_SOURCE.member };
}

/** Claude Code runs on the claim env with its settings' own `env` over it (`CLAUDE_CODE_CONFIG_CONTENT`): the profile's endpoint wins. */
export function effectiveClaudeEnv(claimEnv: Readonly<Record<string, string>>): Record<string, string> {
    let settingsEnv: unknown;
    try {
        settingsEnv = (JSON.parse(claimEnv.CLAUDE_CODE_CONFIG_CONTENT ?? '{}') as { env?: unknown }).env;
    } catch {
        settingsEnv = undefined;
    }
    const own =
        typeof settingsEnv === 'object' && settingsEnv !== null && !Array.isArray(settingsEnv) ? settingsEnv : {};
    return {
        ...claimEnv,
        ...Object.fromEntries(
            Object.entries(own).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
        ),
    };
}

export type OrgModelKeyReader = (
    attempt: GatewayAttempt,
    deps: GatewayRouteDeps
) => Promise<Readonly<Record<string, string>> | null>;

export interface AnthropicRouteOptions {
    /** The organization model key issue supplies it; absent, the organization has no key of its own. */
    orgModelKey?: OrgModelKeyReader;
    /** Test seam: what resolves the attempt's executor env. */
    resolveExecutor?: typeof resolveAttemptExecutor;
}

export function createAnthropicRoute(options: AnthropicRouteOptions = {}): GatewayRoute {
    const resolveExecutor = options.resolveExecutor ?? resolveAttemptExecutor;
    return {
        id: 'anthropic',
        async resolve(request, attempt, deps) {
            // First, so a refused call reads no executor, secret or key. A declared review runs the same CLI.
            const checked = attempt.readOnlyRun || attempt.review;
            if (checked && !isReadOnlyModelOperation('anthropic', request.method, request.path)) {
                return refuse(MODEL_ERROR.operationRefused, MODEL_OPERATION_REFUSED_MESSAGE);
            }
            const executor = await resolveExecutor(deps, attempt);
            if (executor.executorRefusal !== null) return refuse(MODEL_ERROR.refused, executor.executorRefusal);
            const org = options.orgModelKey ? await options.orgModelKey(attempt, deps) : null;
            return anthropicUpstreamOf({
                env: effectiveClaudeEnv(executor.claimEnv ?? {}),
                org,
                platform: deps.config.platformCredentials,
                mode: deps.config.deploymentMode,
                subscriptionAllowed: subscriptionTokenAllowed(deps.config, attempt.orgId),
                request,
            });
        },
    };
}

export const anthropicRoute = createAnthropicRoute();
