import {
    CLAUDE_CODE_OAUTH_TOKEN,
    CLOUD,
    type DeploymentMode,
    ENV_SUBSTITUTION,
    platformCredentialBlanks,
    PROVIDER_SUBSTITUTION,
} from './deployment-mode.js';
import { CLAUDE_CODE, type ExecutorType, OPENCODE } from './executors.js';
import { CUSTOM_PROVIDER_ID } from './openai-compatible.js';

/**
 * The model providers a member can bring a key for (docs/api.md, `POST /api/provider-connections/verify`). `subscription` is a
 * Claude subscription token, which Bellows Cloud refuses.
 */
export const MODEL_PROVIDERS = [
    'anthropic',
    'openrouter',
    'openai',
    'litellm',
    'openai-compatible',
    'subscription',
] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

export const isModelProvider = (value: unknown): value is ModelProvider =>
    typeof value === 'string' && (MODEL_PROVIDERS as readonly string[]).includes(value);

/** The secret each provider's key is stored under. LiteLLM is a proxy Claude Code reaches as Anthropic. */
export const PROVIDER_ENV: Readonly<Record<ModelProvider, string>> = {
    anthropic: 'ANTHROPIC_API_KEY',
    openrouter: 'OPENROUTER_API_KEY',
    openai: 'OPENAI_API_KEY',
    litellm: 'ANTHROPIC_API_KEY',
    'openai-compatible': 'OPENAI_COMPATIBLE_API_KEY',
    subscription: CLAUDE_CODE_OAUTH_TOKEN,
};

/** The plain variable a provider's base URL is stored under; LiteLLM requires one, a subscription takes none. */
export const PROVIDER_BASE_URL_ENV: Readonly<Record<ModelProvider, string | null>> = {
    anthropic: 'ANTHROPIC_BASE_URL',
    openrouter: 'OPENROUTER_BASE_URL',
    openai: 'OPENAI_BASE_URL',
    litellm: 'ANTHROPIC_BASE_URL',
    'openai-compatible': null,
    subscription: null,
};

/** The agents each provider's key can run, the first being the default. */
export const PROVIDER_AGENTS: Readonly<Record<ModelProvider, readonly ExecutorType[]>> = {
    anthropic: [CLAUDE_CODE, OPENCODE],
    openrouter: [OPENCODE, CLAUDE_CODE],
    openai: [OPENCODE],
    litellm: [CLAUDE_CODE, OPENCODE],
    'openai-compatible': [OPENCODE],
    subscription: [CLAUDE_CODE],
};

/** Whether a provider's key can run an executor type: the one capability matrix (`PROVIDER_AGENTS`) every save, preflight and claim reads. */
export const providerSupportsAgent = (provider: ModelProvider, agent: ExecutorType): boolean =>
    PROVIDER_AGENTS[provider].includes(agent);

/** Whether a provider has no default endpoint, so its connection must carry a base URL: a LiteLLM proxy, a custom OpenAI-wire endpoint. */
export const providerRequiresBaseUrl = (provider: ModelProvider): boolean =>
    provider === 'litellm' || provider === 'openai-compatible';

/** Every name a provider's setup writes: its key, then its base URL where it has one. */
export const providerEnvNames = (provider: ModelProvider): string[] => {
    const base = PROVIDER_BASE_URL_ENV[provider];
    return base === null ? [PROVIDER_ENV[provider]] : [PROVIDER_ENV[provider], base];
};

/** A Claude subscription is offered only where the org may hold the token (`subscriptionTokenAllowed`); every other provider always. */
export const providerAvailable = (provider: ModelProvider, subscriptionAllowed: boolean): boolean =>
    provider !== 'subscription' || subscriptionAllowed;

/**
 * The provider a scope's names point to, in provider order: an Anthropic key (LiteLLM when an Anthropic base URL is
 * beside it), then OpenRouter, OpenAI, a subscription token. Null when no provider key is present.
 */
export function inferProvider(names: readonly string[]): ModelProvider | null {
    const has = new Set(names);
    if (has.has('ANTHROPIC_API_KEY')) return has.has('ANTHROPIC_BASE_URL') ? 'litellm' : 'anthropic';
    if (has.has('OPENROUTER_API_KEY')) return 'openrouter';
    if (has.has('OPENAI_API_KEY')) return 'openai';
    if (has.has(CLAUDE_CODE_OAUTH_TOKEN)) return 'subscription';
    return null;
}

/** The key provider a scope holds now: the one its credential names point to. */
export function currentProvider(names: readonly string[]): ModelProvider | null {
    return inferProvider(names);
}

/**
 * The names Claude Code reads for its model: its keys and token, where it sends them, and the OpenRouter key its
 * claim wiring turns into a bearer token. One scope owns all of them for a Claude Code run.
 */
export const CLAUDE_CODE_CREDENTIAL_NAMES: ReadonlySet<string> = new Set([
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    CLAUDE_CODE_OAUTH_TOKEN,
    'OPENROUTER_API_KEY',
]);

/** The index of the highest scope (lowest first) naming any of Claude Code's model names; -1 when none does. */
export function claudeCodeCredentialScope(scopes: readonly (readonly string[])[]): number {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
        if (scopes[i]?.some((name) => CLAUDE_CODE_CREDENTIAL_NAMES.has(name))) return i;
    }
    return -1;
}

/**
 * A Claude Code run's env: scope envs stacked lowest first, a higher scope winning a name, except that Claude Code's
 * model names come from one scope, the highest naming any of them. A lower scope's values of those names are dropped,
 * so an org Anthropic key neither rides along with a member's OpenRouter key nor turns its wiring off. Every other
 * name, another provider's key included, stacks as usual; an OpenCode run stacks plainly.
 */
export function stackClaudeCodeEnv(scopes: readonly Readonly<Record<string, string>>[]): Record<string, string> {
    const owner = claudeCodeCredentialScope(scopes.map((scope) => Object.keys(scope)));
    const stacked: Record<string, string> = {};
    scopes.forEach((scope, index) => {
        for (const [name, value] of Object.entries(scope)) {
            if (index < owner && CLAUDE_CODE_CREDENTIAL_NAMES.has(name)) continue;
            stacked[name] = value;
        }
    });
    return stacked;
}

/** OpenCode's provider id for the models each key reaches; LiteLLM is reached as Anthropic. */
export const OPENCODE_PREFIX: Readonly<Record<ModelProvider, string | null>> = {
    anthropic: 'anthropic',
    openrouter: 'openrouter',
    openai: 'openai',
    litellm: 'anthropic',
    'openai-compatible': CUSTOM_PROVIDER_ID,
    subscription: null,
};

/**
 * The model id an agent default stores: OpenCode names a model `<provider>/<model>`, so a bare or foreign id gains the
 * provider's prefix once. Claude Code's id is kept as given.
 */
export function normalizeModelId(provider: ModelProvider, agentType: ExecutorType, model: string): string {
    if (agentType !== OPENCODE) return model;
    const prefix = OPENCODE_PREFIX[provider];
    if (prefix === null || model.startsWith(`${prefix}/`)) return model;
    return `${prefix}/${model}`;
}

/** The OpenCode provider ids the board knows; a model id starting with another one's is known to belong elsewhere. */
const KNOWN_MODEL_PREFIXES: readonly string[] = ['anthropic', 'openrouter', 'openai'];

/**
 * Whether a model id is not KNOWN to belong to another provider, judged locally on its prefix. OpenCode names a model
 * `<provider>/<model>`, so a known foreign prefix is incompatible; Claude Code's ids carry none, except OpenRouter's
 * `vendor/model`, which any prefix may open. An unprefixed or unknown-prefix id is accepted: only a discovery that
 * lists the model can prove more, and a discovery outage proves nothing.
 */
export function modelFitsProvider(provider: ModelProvider, agentType: ExecutorType, model: string): boolean {
    // A custom endpoint serves whatever ids it names, a vendor-looking prefix included.
    if (provider === 'openai-compatible') return true;
    const slash = model.indexOf('/');
    if (slash < 0) return true;
    const prefix = model.slice(0, slash);
    if (!KNOWN_MODEL_PREFIXES.includes(prefix)) return true;
    if (agentType === OPENCODE) return prefix === OPENCODE_PREFIX[provider];
    return provider === 'openrouter' || prefix === OPENCODE_PREFIX[provider];
}

/** Where Claude Code reaches OpenRouter's Anthropic-compatible API (it appends `/v1/messages`). */
export const OPENROUTER_ANTHROPIC_BASE_URL = 'https://openrouter.ai/api';

/** Names whose presence means the member already chose how Claude Code authenticates or where it sends. */
const ANTHROPIC_CHOICE = ['ANTHROPIC_API_KEY', CLAUDE_CODE_OAUTH_TOKEN, 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'];

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== '';

/**
 * The endpoint an agent is given for a connection. Anthropic's API lives at `/v1/messages`; Claude Code appends
 * `/v1/messages` to its base URL while OpenCode's Anthropic provider appends `/messages`, so for the Anthropic-shaped
 * providers (`anthropic`, `litellm`) the member's URL is normalised to each agent's form, whichever form was saved.
 * Every other provider keeps the member's URL.
 */
export function executorBaseUrl(provider: ModelProvider, agentType: ExecutorType, baseUrl: string): string {
    if (provider !== 'anthropic' && provider !== 'litellm') return baseUrl;
    const root = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
    return agentType === OPENCODE ? `${root}/v1` : root;
}

/**
 * Where Claude Code reaches OpenRouter through a selected connection's endpoint: that endpoint with the OpenAI-style
 * `/v1` suffix and trailing slashes dropped, since Claude Code appends `/v1/messages` itself. Null (the public
 * endpoint) when the connection has no custom one.
 */
function openRouterAnthropicBase(baseUrl: string | null): string {
    if (baseUrl === null) return OPENROUTER_ANTHROPIC_BASE_URL;
    return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
}

/** Claude Code's route to OpenRouter on the member's key alone, before the platform-key blank. */
function openRouterRoute(
    env: Readonly<Record<string, unknown>>,
    agentType: string,
    baseUrl: string | null
): Record<string, string> | null {
    const key = env.OPENROUTER_API_KEY;
    if (agentType !== CLAUDE_CODE || !nonEmpty(key)) return null;
    if (ANTHROPIC_CHOICE.some((name) => nonEmpty(env[name]))) return null;
    return { ANTHROPIC_BASE_URL: openRouterAnthropicBase(baseUrl), ANTHROPIC_AUTH_TOKEN: key };
}

/**
 * The env a Claude Code claim gains when the member brought only an OpenRouter key: the base URL, the
 * key as the bearer token, and an empty `ANTHROPIC_API_KEY` (`platformCredentialBlanks`) so the
 * platform's own key cannot follow it to OpenRouter — in either mode. Null when the agent is not Claude
 * Code, there is no OpenRouter key, or the effective env already names any Anthropic credential or host.
 */
export function openRouterClaudeWiring(
    env: Readonly<Record<string, unknown>>,
    agentType: string,
    /** The selected OpenRouter connection's endpoint; null or absent routes to OpenRouter's own. */
    baseUrl: string | null = null
): Record<string, string> | null {
    const route = openRouterRoute(env, agentType, baseUrl);
    return route === null ? null : { ...route, ...platformCredentialBlanks({ ...env, ...route }) };
}

/**
 * What a claim adds over the member's effective env: the OpenRouter wiring when it applies, in both
 * modes; otherwise, in cloud mode only, the platform-key blank beside every member redirect, where the
 * redirect rule (`redirectsPlatformCredential`) applies. A self-hosted board keeps the platform key
 * beside a member redirect: an operator's proxy URL in org env may rely on the key in `RUNNER_ENV`.
 */
export function claimCredentialEnv(
    env: Readonly<Record<string, unknown>>,
    agentType: string,
    mode: DeploymentMode,
    openRouterBaseUrl: string | null = null
): Record<string, string> {
    return (
        openRouterClaudeWiring(env, agentType, openRouterBaseUrl) ??
        (mode === CLOUD ? platformCredentialBlanks(env) : {})
    );
}

/** What a connection supplies a claim: its provider, the unsealed key and the plain endpoint (null: the provider's default). */
export interface ConnectionCredential {
    readonly provider: ModelProvider;
    readonly key: string;
    readonly baseUrl: string | null;
}

/** A connection's credential with the name `{provider:NAME}` references it by: what a claim reads. */
export interface NamedConnectionCredential extends ConnectionCredential {
    readonly name: string;
}

/** Claude Code's provider routing selectors: they send the run to another cloud than the selected key's. */
const CLAUDE_ROUTING_NAMES = [
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'ANTHROPIC_BEDROCK_BASE_URL',
    'ANTHROPIC_VERTEX_BASE_URL',
];

/** Every name a connection replaces for an agent: it supplies its own key and endpoint as ONE unit. */
function connectionNames(provider: ModelProvider, agentType: ExecutorType): string[] {
    if (agentType === OPENCODE) return providerEnvNames(provider);
    return [...CLAUDE_CODE_CREDENTIAL_NAMES, ...CLAUDE_ROUTING_NAMES, 'OPENROUTER_BASE_URL'];
}

/**
 * Every name a gateway route replaces for a Claude Code agent run: the credentials and the endpoint it reads, the
 * provider-routing selectors that would send it around the gateway, and the OpenRouter endpoint. The driver
 * (`driver/src/claim.ts`) and the entrypoint (`docker/claude-executor/entrypoint.sh`) keep copies;
 * `core/test/tool-broker-credentials.test.ts` pins the three together.
 */
export const CLAUDE_GATEWAY_NAMES: readonly string[] = [
    ...CLAUDE_CODE_CREDENTIAL_NAMES,
    ...CLAUDE_ROUTING_NAMES,
    'OPENROUTER_BASE_URL',
];

/**
 * The selected connection as the highest scope of a claim's env: every name it replaces is dropped from the
 * ambient env — a lower scope's custom endpoint or competing key never rides beside the connection's key — and its
 * key (and endpoint, when it has one) is set. `blanks` are the dropped names the connection does not set: the claim
 * carries them EMPTY, because the driver forwards its own `RUNNER_ENV` under the same names and a claim's name wins
 * over it, empty included — on both executors. Claude Code replaces all its credential names (the one-scope rule
 * with the connection as the highest scope); OpenCode only the provider's own key and endpoint, since its other
 * providers' keys reach other hosts.
 */
export function applyConnectionLayer(
    env: Readonly<Record<string, string>> | undefined,
    agentType: ExecutorType,
    connection: ConnectionCredential
): { env: Record<string, string>; blanks: string[] } {
    const replaced = new Set(connectionNames(connection.provider, agentType));
    const kept = Object.fromEntries(Object.entries(env ?? {}).filter(([name]) => !replaced.has(name)));
    const baseName = PROVIDER_BASE_URL_ENV[connection.provider];
    const supplied: Record<string, string> = { [PROVIDER_ENV[connection.provider]]: connection.key };
    if (baseName !== null && connection.baseUrl !== null)
        supplied[baseName] = executorBaseUrl(connection.provider, agentType, connection.baseUrl);
    const next = { ...kept, ...supplied };
    return { env: next, blanks: [...replaced].filter((name) => !Object.hasOwn(next, name)) };
}

/** What a task with no model credential is refused with (`NO_MODEL`), at create, in preflight and at claim. */
export const NO_MODEL_MESSAGE =
    'Connect a provider in Settings → Providers and executors, or ask an admin to connect one for the organization.';

/** A task must bring its own model credential in cloud mode. */
export const modelKeyRequired = (mode: DeploymentMode): boolean => mode === CLOUD;

/** The env names each agent can run its model on. Claude Code's OpenRouter key works through its claim wiring. */
export const MODEL_KEYS: Readonly<Record<ExecutorType, readonly string[]>> = {
    [CLAUDE_CODE]: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', CLAUDE_CODE_OAUTH_TOKEN, 'OPENROUTER_API_KEY'],
    [OPENCODE]: ['ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY', PROVIDER_ENV['openai-compatible']],
};

/**
 * Every name a model credential rides under: the union of what each agent runs on and what each provider's key is
 * stored as. The tool broker (`docker/executor-common/factory-tool.cjs`) keeps a copy it withholds from every tool
 * command; `core/test/tool-broker-credentials.test.ts` pins the two together.
 */
export const MODEL_CREDENTIAL_NAMES: readonly string[] = [
    ...new Set([...Object.values(MODEL_KEYS).flat(), ...Object.values(PROVIDER_ENV)]),
];

/** Every model endpoint name: each provider's base URL variable plus Claude Code's cloud-routing selectors. */
const MODEL_ENDPOINT_NAMES: readonly string[] = [
    ...new Set([
        ...Object.values(PROVIDER_BASE_URL_ENV).filter((name): name is string => name !== null),
        ...CLAUDE_ROUTING_NAMES,
    ]),
];

/** Whether an environment variable name carries a model credential or endpoint: the gateway's and a provider connection's, never a member variable's. */
export const isModelEnvName = (name: string): boolean =>
    MODEL_CREDENTIAL_NAMES.includes(name) || MODEL_ENDPOINT_NAMES.includes(name);

/** The refusal for a model credential or endpoint name in an env write: the server's wording, shared with the web editors. */
export const modelEnvNameMessage = (name: string): string =>
    `"${name}" is reserved by the runner: the model credential and endpoint come from a provider connection`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Whether an OpenCode provider `apiKey` gives the run a key: a non-empty literal, or `{env:NAME}` with `NAME` among the
 * names the run gets. `{file:…}` (the board cannot see the file) and any other option do not count.
 */
function providerKeyPresent(value: unknown, names: ReadonlySet<string>): boolean {
    if (!nonEmpty(value)) return false;
    // A `{provider:NAME}` reference resolves at claim to the connection's stored key: present by construction.
    if (PROVIDER_SUBSTITUTION.test(value)) return true;
    const substituted = ENV_SUBSTITUTION.exec(value);
    if (substituted) return names.has(substituted[1] as string);
    return !/\{(?:env|file):/.test(value);
}

/** A Claude Code settings `env` over the names a run has: a non-empty value adds its name, an empty one removes it (never `keep`). */
function applySettingsEnv(present: Set<string>, env: Record<string, unknown>, keep: string | null): void {
    for (const [name, value] of Object.entries(env)) {
        if (nonEmpty(value)) present.add(name);
        else if (name !== keep) present.delete(name);
    }
}

/**
 * Whether a task's agent has a model credential the run will actually have, judged on the names its env carries (names
 * only at create; the non-empty names at claim) and its executor profile's config. Claude Code: its settings' `env`
 * applies over the env, a non-empty value adding the name and an empty one removing it. OpenCode: a key name in the
 * env, or a provider `options.apiKey` (`providerKeyPresent`). A selected provider connection counts as its key.
 */
export function hasModelKey(
    names: readonly string[],
    config: unknown,
    agentType: ExecutorType,
    connection: ModelProvider | null = null
): boolean {
    // A selected connection that can run this agent is judged on the names the claim leaves (`applyConnectionLayer`:
    // what it replaces dropped, its key added) — before the settings, which may still clear it.
    const present = new Set(
        connection !== null && providerSupportsAgent(connection, agentType)
            ? Object.keys(
                  applyConnectionLayer(Object.fromEntries(names.map((name) => [name, ''])), agentType, {
                      provider: connection,
                      key: '',
                      baseUrl: null,
                  }).env
              )
            : names
    );
    const settings = isRecord(config) ? config : {};
    if (agentType === CLAUDE_CODE && isRecord(settings.env)) {
        // The connection's own key name is generated over the settings' `env` (`appliedExecutorConfig`): it cannot be cleared.
        const generated =
            connection !== null && providerSupportsAgent(connection, agentType) ? PROVIDER_ENV[connection] : null;
        applySettingsEnv(present, settings.env, generated);
    }
    if (MODEL_KEYS[agentType].some((name) => present.has(name))) return true;
    if (agentType !== OPENCODE || !isRecord(settings.provider)) return false;
    return Object.values(settings.provider).some(
        (provider) =>
            isRecord(provider) && isRecord(provider.options) && providerKeyPresent(provider.options.apiKey, present)
    );
}

/** The sentence an unresolved `{env:NAME}` reference fails the task with, naming every missing secret. */
export function missingProviderSecretMessage(names: readonly string[]): string {
    const list = names.join(', ');
    return (
        `The executor's provider key {env:${list}} names no secret this task carries. ` +
        `Add ${list} under Settings → Environment — organization, workspace, or repository scope — and start a new task.`
    );
}
