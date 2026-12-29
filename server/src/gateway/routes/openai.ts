import {
    CLOUD,
    type DeploymentMode,
    ERROR_CODES,
    isPlatformModelProvider,
    isReadOnlyModelOperation,
    MODEL_RELAY_API_KEY,
    MODEL_ROUTE_SLUG,
    NO_MODEL_MESSAGE,
    OPENCODE,
    PLATFORM_MODEL_ENV,
    type PlatformModelProvider,
    redirectsPlatformCredential,
} from '@factory-ai/core/contract';
import { isRecord } from '../../guards.js';
import { validBase } from '../../provider-keys/input-rules.js';
import { type GatewayRefusal, type GatewayRequest, type GatewayRoute, upstreamUrl } from '../gateway-route.js';
import { resolveAttemptExecutor } from '../model-credential.js';
import {
    cloudEndpointAllowed,
    MODEL_ERROR,
    MODEL_OPERATION_REFUSED_MESSAGE,
    MODEL_SOURCE,
    type ModelSource,
    type ModelUpstream,
    type OrgModelKeyReader,
} from './anthropic.js';

const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const UNKNOWN_ROUTE_MESSAGE = 'This model route does not exist.';
const NO_ENDPOINT_MESSAGE =
    'The provider has no endpoint the gateway can reach. Set its base URL and start a new task.';
const REFUSED_ENDPOINT_MESSAGE =
    'The model endpoint is not allowed in this deployment: it must be an https address that is not private.';

/** The default upstream base (with its `/v1`) of OpenCode's built-in providers. */
const DEFAULT_BASE: Readonly<Record<PlatformModelProvider, string>> = {
    anthropic: 'https://api.anthropic.com/v1',
    openai: 'https://api.openai.com/v1',
    openrouter: 'https://openrouter.ai/api/v1',
};
const BASE_URL_ENV: Readonly<Record<PlatformModelProvider, string>> = {
    anthropic: 'ANTHROPIC_BASE_URL',
    openai: 'OPENAI_BASE_URL',
    openrouter: 'OPENROUTER_BASE_URL',
};

export interface OpenAiInput {
    slug: string;
    /** The resolved `OPENCODE_CONFIG_CONTENT`, parsed ({} when there is none). */
    config: Record<string, unknown>;
    /** The claim env of the attempt's own resolution. */
    env: Readonly<Record<string, string>>;
    /** The organization key seam's env-shaped answer, or null. */
    org: Readonly<Record<string, string>> | null;
    /** `GatewayConfig.platformCredentials`. */
    platform: Readonly<Record<string, string>>;
    mode: DeploymentMode;
    /** The request with its path after `/openai/<provider id>`. */
    request: GatewayRequest;
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== '';
export const unknownRoute = (): GatewayRefusal => ({
    refused: true,
    status: HTTP_NOT_FOUND,
    code: ERROR_CODES.UNKNOWN_MODEL_ROUTE,
    message: UNKNOWN_ROUTE_MESSAGE,
});
const refuse = (code: string, message: string): GatewayRefusal => ({
    refused: true,
    status: HTTP_FORBIDDEN,
    code,
    message,
});

/** `/<provider id>/<rest>` → the id and the remainder (empty or starting with `/`); null for anything else. */
export function openAiSlugOf(path: string): { slug: string; rest: string } | null {
    if (!path.startsWith('/')) return null;
    const end = path.indexOf('/', 1);
    const slug = end === -1 ? path.slice(1) : path.slice(1, end);
    return MODEL_ROUTE_SLUG.test(slug) ? { slug, rest: end === -1 ? '' : path.slice(end) } : null;
}

interface Chosen {
    key: string;
    source: ModelSource;
}

/** The key to send, in the order block, claim env, organization, platform; null when there is none. */
function keyOf(
    input: OpenAiInput,
    options: Record<string, unknown>,
    name: string | null,
    envBase: string | undefined
): Chosen | null {
    const { env, org, platform, mode, config } = input;
    if (nonEmpty(options.apiKey) && options.apiKey !== MODEL_RELAY_API_KEY) {
        return { key: options.apiKey, source: MODEL_SOURCE.member };
    }
    if (name === null) return null;
    if (nonEmpty(env[name])) return { key: env[name], source: MODEL_SOURCE.member };
    // Neither a held organization key nor the platform key follows a member-chosen endpoint in cloud, and a name the
    // claim carries (even blank) is the claim's answer: the same closure for both.
    const redirected =
        mode === CLOUD && (redirectsPlatformCredential({ ...env }, config) !== null || envBase !== undefined);
    if (Object.hasOwn(env, name) || redirected) return null;
    const orgKey = org?.[name];
    if (nonEmpty(orgKey)) return { key: orgKey, source: MODEL_SOURCE.org };
    const platformKey = platform[name];
    if (!nonEmpty(platformKey)) return null;
    return { key: platformKey, source: MODEL_SOURCE.platform };
}

/** The upstream URL under a base the deployment mode allows; a refusal otherwise. */
function endpointOf(raw: string | undefined, mode: DeploymentMode, request: GatewayRequest): URL | GatewayRefusal {
    if (raw === undefined) return refuse(MODEL_ERROR.upstreamRefused, NO_ENDPOINT_MESSAGE);
    const base = raw.replace(/\/+$/, '');
    const url = validBase(base) && (mode !== CLOUD || cloudEndpointAllowed(base)) ? upstreamUrl(base, request) : null;
    return url ?? refuse(MODEL_ERROR.upstreamRefused, REFUSED_ENDPOINT_MESSAGE);
}

/** The `options` of the config's provider block `slug`, or null when the config has no such block. */
function blockOptionsOf(config: Record<string, unknown>, slug: string): Record<string, unknown> | null {
    const providers = isRecord(config.provider) ? config.provider : {};
    const block = providers[slug];
    if (!isRecord(block)) return null;
    return isRecord(block.options) ? block.options : {};
}

export function openAiUpstreamOf(input: OpenAiInput): ModelUpstream | GatewayRefusal {
    const { slug, config, env, mode, request } = input;
    const blockOptions = blockOptionsOf(config, slug);
    const options = blockOptions ?? {};
    const known = isPlatformModelProvider(slug) ? slug : null;
    if (blockOptions === null && known === null) return unknownRoute();
    const name = known === null ? null : PLATFORM_MODEL_ENV[known];
    const envBase = known !== null && nonEmpty(env[BASE_URL_ENV[known]]) ? env[BASE_URL_ENV[known]] : undefined;
    const chosen = keyOf(input, options, name, envBase);
    if (chosen === null) return refuse(ERROR_CODES.NO_MODEL, NO_MODEL_MESSAGE);
    const fallback = known === null ? undefined : DEFAULT_BASE[known];
    const url = endpointOf(nonEmpty(options.baseURL) ? options.baseURL : (envBase ?? fallback), mode, request);
    if (!(url instanceof URL)) return url;
    const headers = slug === 'anthropic' ? { 'x-api-key': chosen.key } : { authorization: `Bearer ${chosen.key}` };
    return { url, headers, source: chosen.source };
}

export interface OpenAiRouteOptions {
    /** The organization key seam of the organization key store; absent, no organization key exists. */
    orgModelKey?: OrgModelKeyReader;
    resolveExecutor?: typeof resolveAttemptExecutor;
}

/**
 * The resolved OpenCode config of the attempt's claim env: {} only when there is none. A value that is not a JSON
 * object is an unconfirmed read, never "no config": it throws, so the pipeline answers 503 and no default route or
 * platform credential is chosen from it.
 */
function configOf(env: Readonly<Record<string, string>>): Record<string, unknown> {
    const raw = env.OPENCODE_CONFIG_CONTENT;
    if (raw === undefined || raw === '') return {};
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) throw new Error('the resolved OpenCode configuration is not a JSON object');
    return value;
}

/** The provider route (docs/gateway-model.md): the attempt's own executor resolution on every request, no state between them. */
export function createOpenAiRoute(options: OpenAiRouteOptions = {}): GatewayRoute {
    const resolveExecutor = options.resolveExecutor ?? resolveAttemptExecutor;
    return {
        id: 'openai',
        async resolve(request, attempt, deps) {
            const parts = openAiSlugOf(request.path);
            // First, so a refused call reads no executor, secret or key. A review may name a pasted provider with any id,
            // which the table does not list, so it is not checked here.
            const route = parts === null ? '' : `openai/${parts.slug}`;
            if (attempt.readOnlyRun && !isReadOnlyModelOperation(route, request.method, parts?.rest ?? '')) {
                return refuse(MODEL_ERROR.operationRefused, MODEL_OPERATION_REFUSED_MESSAGE);
            }
            if (parts === null) return unknownRoute();
            const executor = await resolveExecutor(deps, attempt);
            if (executor.executorRefusal !== null) return refuse(MODEL_ERROR.refused, executor.executorRefusal);
            if (executor.executorType !== OPENCODE) return unknownRoute();
            const env = executor.claimEnv ?? {};
            const org = options.orgModelKey ? await options.orgModelKey(attempt, deps) : null;
            return openAiUpstreamOf({
                slug: parts.slug,
                config: configOf(env),
                env,
                org,
                platform: deps.config.platformCredentials,
                mode: deps.config.deploymentMode,
                request: { ...request, path: parts.rest },
            });
        },
    };
}

export const openaiRoute = createOpenAiRoute();
