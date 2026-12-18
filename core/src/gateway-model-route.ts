import { OPENCODE } from './executors.js';
import { CONTENT_TYPE_HEADER } from './http.js';
import { MODEL_KEYS } from './model-providers.js';

type Config = Record<string, unknown>;

/** The loopback port of the runner's model relay (`docker/executor-common/model-relay.cjs`, slice 3 repeats it and pins it). */
export const MODEL_RELAY_PORT = 18788;
export const MODEL_RELAY_ORIGIN = `http://127.0.0.1:${MODEL_RELAY_PORT}`;
/** The gateway route id (`GATEWAY_ROUTE_IDS`) an OpenCode provider block is served under. */
export const MODEL_ROUTE_ID = 'openai';
/** What the agent's config holds in place of a key; the relay and the gateway add the real credential. */
export const MODEL_RELAY_API_KEY = 'gateway';
/** A provider block id the gateway path can carry as one segment. */
export const MODEL_ROUTE_SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
export const modelRouteBaseUrl = (slug: string): string => `${MODEL_RELAY_ORIGIN}/${MODEL_ROUTE_ID}/${slug}`;

/** The model env name of each built-in OpenCode provider the gateway can hold a platform credential for. */
export const PLATFORM_MODEL_ENV = {
    anthropic: 'ANTHROPIC_API_KEY',
    openai: 'OPENAI_API_KEY',
    openrouter: 'OPENROUTER_API_KEY',
} as const;
export type PlatformModelProvider = keyof typeof PLATFORM_MODEL_ENV;

export const isPlatformModelProvider = (value: string): value is PlatformModelProvider =>
    Object.hasOwn(PLATFORM_MODEL_ENV, value);

export const modelRouteSlugMessage = (id: string): string =>
    `The provider id "${id}" cannot be routed through the gateway: use only letters, digits and hyphens, at most 63 characters, starting with a letter or digit. Rename it in the executor configuration and start a new task.`;

export const modelRouteUnroutedKeyMessage = (id: string, where: string): string =>
    `The provider "${id}" sets ${where}, where the gateway cannot replace a credential. Keep the key in the provider's options.apiKey, which the gateway routes, and remove the rest, in the executor configuration; then start a new task.`;

const isRecord = (value: unknown): value is Config =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** The parsed config; `{}` when there is none; null when it is not a JSON object. */
function parsedConfig(raw: string | undefined): Config | null {
    if (raw === undefined || raw === '') return {};
    try {
        const value: unknown = JSON.parse(raw);
        return isRecord(value) ? value : null;
    } catch {
        return null;
    }
}

/** Headers known to carry no credential; any other header is refused, since a name list of credentials cannot be complete. */
export const CREDENTIAL_FREE_HEADERS: ReadonlySet<string> = new Set([
    'accept',
    'anthropic-beta',
    'anthropic-version',
    CONTENT_TYPE_HEADER,
    'http-referer',
    'openai-organization',
    'openai-project',
    'user-agent',
    'x-title',
]);

/** What in an options object the relay does not replace: a header outside the allowed list, or a model-level apiKey. */
function unroutedIn(options: unknown, modelLevel: boolean): string | null {
    if (!isRecord(options)) return null;
    if (modelLevel && nonEmpty(options.apiKey)) return "an apiKey in a model's options";
    if (!isRecord(options.headers)) return null;
    const header = Object.keys(options.headers).find((name) => !CREDENTIAL_FREE_HEADERS.has(name.toLowerCase()));
    return header === undefined ? null : `the header "${header}"`;
}

/** What a provider block holds anywhere the relay does not replace: a header outside the allowed list, or a model's key. */
function unroutedKeyOf(block: Config): string | null {
    const own = unroutedIn(block.options, false);
    if (own !== null) return own;
    if (!isRecord(block.models)) return null;
    for (const model of Object.values(block.models)) {
        const found = isRecord(model) ? unroutedIn(model.options, true) : null;
        if (found !== null) return found;
    }
    return null;
}

const unroutedRefusal = (id: string, block: unknown): string | null => {
    const where = isRecord(block) ? unroutedKeyOf(block) : null;
    return where === null ? null : modelRouteUnroutedKeyMessage(id, where);
};

/** The block with its key and endpoint pointed at the relay; every other option and key stays. */
const throughRelay = (block: Config, id: string): Config => ({
    ...block,
    options: {
        ...(isRecord(block.options) ? block.options : {}),
        apiKey: MODEL_RELAY_API_KEY,
        baseURL: modelRouteBaseUrl(id),
    },
});

const blankModelKeys = (env: Readonly<Record<string, string>>, claimEnv: Record<string, string>): void => {
    for (const name of MODEL_KEYS[OPENCODE]) if (nonEmpty(env[name])) claimEnv[name] = '';
};

const providerPrefix = (model: unknown): string => (typeof model === 'string' ? (model.split('/')[0] ?? '') : '');

/** The config fields that name a model: `model`, `small_model`, and the `model` of every entry of these maps. */
const MODEL_FIELDS = ['model', 'small_model'] as const;
const MODEL_MAP_FIELDS = ['agent', 'command', 'mode'] as const;

/** Every model the config names, in the fields OpenCode reads one from. */
function namedModels(config: Config): unknown[] {
    const models: unknown[] = MODEL_FIELDS.map((field) => config[field]);
    for (const field of MODEL_MAP_FIELDS) {
        const entries = config[field];
        if (!isRecord(entries)) continue;
        for (const entry of Object.values(entries)) if (isRecord(entry)) models.push(entry.model);
    }
    return models;
}

/** The ids of the built-in providers a model env name or any model the config names. */
function namedPlatformProviders(env: Readonly<Record<string, string>>, config: Config): PlatformModelProvider[] {
    const ids = (Object.keys(PLATFORM_MODEL_ENV) as PlatformModelProvider[]).filter((id) =>
        nonEmpty(env[PLATFORM_MODEL_ENV[id]])
    );
    for (const prefix of namedModels(config).map(providerPrefix)) {
        if (isPlatformModelProvider(prefix) && !ids.includes(prefix)) ids.push(prefix);
    }
    return ids;
}

/** The provider blocks pointed at the relay, or the refusal of the first block the relay cannot serve. */
function routedProviders(
    env: Readonly<Record<string, string>>,
    config: Config
): { providers: Config; count: number } | { refusal: string } {
    const providers: Config = { ...(isRecord(config.provider) ? config.provider : {}) };
    const routed = new Set<string>();
    for (const [id, block] of Object.entries(providers)) {
        const unrouted = unroutedRefusal(id, block);
        if (unrouted !== null) return { refusal: unrouted };
        if (!isRecord(block) || !isRecord(block.options) || !nonEmpty(block.options.apiKey)) continue;
        if (!MODEL_ROUTE_SLUG.test(id)) return { refusal: modelRouteSlugMessage(id) };
        providers[id] = throughRelay(block, id);
        routed.add(id);
    }
    for (const id of namedPlatformProviders(env, config)) {
        if (routed.has(id)) continue;
        const own = providers[id];
        providers[id] = throughRelay(isRecord(own) ? own : {}, id);
        routed.add(id);
    }
    return { providers, count: routed.size };
}

/**
 * An OpenCode claim env with no provider key: every provider block holding a key, and every built-in provider a
 * model env name or the config's `model` names, goes through the relay; the four OpenCode model env names travel
 * empty. The gateway re-resolves the real credential from the executor's own resolution on each request, so the
 * claim keeps nothing. An env with no OpenCode config and no model key is returned as it came.
 */
export function routeOpenCodeClaim(
    env: Readonly<Record<string, string>>
): { claimEnv: Record<string, string> } | { refusal: string } {
    const config = parsedConfig(env.OPENCODE_CONFIG_CONTENT);
    const claimEnv: Record<string, string> = { ...env };
    if (config === null) {
        blankModelKeys(env, claimEnv);
        return { claimEnv };
    }
    const result = routedProviders(env, config);
    if ('refusal' in result) return result;
    blankModelKeys(env, claimEnv);
    if (result.count > 0) claimEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...config, provider: result.providers });
    return { claimEnv };
}
