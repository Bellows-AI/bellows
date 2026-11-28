/**
 * The applied executor configuration: what an executor runs with, built by ONE function for the editor and the claim.
 * The generated part (the model, the provider connection's key by `{provider:NAME}` and its endpoint) is laid over the
 * executor's own keys; a save stores only the own keys (`ownExecutorKeys`). The claim resolves every `{env:NAME}` and
 * `{provider:NAME}` in the result (`resolveConfigReferences`), so a name — never a value — is what the config shows.
 */

import { ENV_SUBSTITUTION, PROVIDER_SUBSTITUTION } from './deployment-mode.js';
import { CLAUDE_CODE, OPENCODE } from './executors.js';
import { type ModelProvider, OPENCODE_PREFIX, PROVIDER_BASE_URL_ENV, PROVIDER_ENV } from './model-providers.js';
import { CUSTOM_PROVIDER_ID, customModelEntry, OPENAI_COMPATIBLE_NPM } from './openai-compatible.js';

type Config = Record<string, unknown>;

/** What the generated part is built from. A null provider (a migration-suspended executor) generates no key or endpoint. */
export interface AppliedFields {
    readonly type: string;
    readonly provider: ModelProvider | null;
    readonly connectionName: string | null;
    readonly baseUrl: string | null;
    readonly model: string | null;
}

/** A name a config references, and which kind of source resolves it. */
export interface ReferencedName {
    readonly name: string;
    readonly kind: 'env' | 'provider';
}

/** Where a referenced name resolves for a caller: a variable scope, a provider connection, or nowhere. */
export const NAME_SOURCES = ['workspace', 'organization', 'provider', 'not set'] as const;
export type NameSource = (typeof NAME_SOURCES)[number];

/** One entry of the editor's "names used" read: a referenced name and where it resolves. Never a value. */
export interface UsedName extends ReferencedName {
    readonly resolvesIn: NameSource;
}

const isRecord = (value: unknown): value is Config =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const OPTIONS_API_KEY = 'apiKey';
const OPTIONS_BASE_URL = 'baseURL';

/** The model id an OpenAI-compatible block declares: the executor's `model` with the fixed provider prefix off. */
const customModelName = (model: string | null): string | null =>
    model === null
        ? null
        : model.startsWith(`${CUSTOM_PROVIDER_ID}/`)
          ? model.slice(CUSTOM_PROVIDER_ID.length + 1)
          : model;

/** The OpenCode provider block the connection generates; null when the provider has no OpenCode id. */
function openCodeBlock(fields: AppliedFields): { id: string; block: Config } | null {
    const { provider, connectionName, baseUrl, model } = fields;
    if (provider === null || connectionName === null) return null;
    const id = OPENCODE_PREFIX[provider];
    if (id === null) return null;
    const options: Config = { [OPTIONS_API_KEY]: `{provider:${connectionName}}` };
    if (baseUrl !== null) options[OPTIONS_BASE_URL] = baseUrl;
    if (provider !== 'openai-compatible') return { id, block: { options } };
    const name = customModelName(model);
    return {
        id,
        block: {
            npm: OPENAI_COMPATIBLE_NPM,
            name: id,
            options,
            ...(name ? { models: { [name]: { ...customModelEntry, name } } } : {}),
        },
    };
}

/** The env entries a Claude Code executor's connection generates: its key by reference and its endpoint. */
function claudeEnv(fields: AppliedFields): Record<string, string> {
    const { provider, connectionName, baseUrl } = fields;
    if (provider === null || connectionName === null) return {};
    const env: Record<string, string> = { [PROVIDER_ENV[provider]]: `{provider:${connectionName}}` };
    const baseName = PROVIDER_BASE_URL_ENV[provider];
    if (baseName !== null && baseUrl !== null) env[baseName] = baseUrl;
    return env;
}

/** `over` laid on `base`, plain objects merged key by key and anything else taken from `over`. */
function mergeOver(base: Config, over: Config): Config {
    const merged: Config = { ...base };
    for (const [key, value] of Object.entries(over)) {
        const lower = merged[key];
        merged[key] = isRecord(lower) && isRecord(value) ? mergeOver(lower, value) : value;
    }
    return merged;
}

/** `parent` with `child` under `key`, or without `key` when `child` is empty. */
function withPruned(parent: Config, key: string, child: Config): Config {
    if (Object.keys(child).length > 0) return { ...parent, [key]: child };
    const { [key]: _removed, ...rest } = parent;
    return rest;
}

/** `value` without `key`. */
const withoutKey = (value: Config, key: string): Config => withPruned(value, key, {});

const asRecord = (value: unknown): Config => (isRecord(value) ? value : {});

/** The generated part of an applied config's `env` or `provider`, laid over the executor's own. */
function generatedOver(own: Config, fields: AppliedFields): Config {
    if (fields.type === CLAUDE_CODE) {
        const env = claudeEnv(fields);
        return Object.keys(env).length > 0 ? { env: mergeOver(asRecord(own.env), env) } : {};
    }
    const generated = fields.type === OPENCODE ? openCodeBlock(fields) : null;
    if (generated === null) return {};
    const providers = asRecord(own.provider);
    const block = mergeOver(asRecord(providers[generated.id]), generated.block);
    return { provider: { ...providers, [generated.id]: block } };
}

/** The applied configuration: the generated part laid over the executor's own keys. Never mutates `own`. */
export function appliedExecutorConfig(fields: AppliedFields & { readonly own: Config }): Config {
    const { own, model } = fields;
    return { ...own, ...(model === null ? {} : { model }), ...generatedOver(own, fields) };
}

/** An OpenCode provider block without what the connection generates in it. */
function ownBlock(block: Config, fields: AppliedFields): Config {
    let options = withoutKey(asRecord(block.options), OPTIONS_API_KEY);
    if (fields.baseUrl !== null) options = withoutKey(options, OPTIONS_BASE_URL);
    let own = withPruned(block, 'options', options);
    if (fields.provider !== 'openai-compatible') return own;
    own = withoutKey(withoutKey(own, 'npm'), 'name');
    const name = customModelName(fields.model);
    return name ? withPruned(own, 'models', withoutKey(asRecord(own.models), name)) : own;
}

/** The executor's own keys: the applied configuration with everything `appliedExecutorConfig` generates taken off. */
export function ownExecutorKeys(applied: Config, fields: AppliedFields): Config {
    const own = withoutKey(applied, 'model');
    if (fields.type === CLAUDE_CODE) {
        const env = Object.keys(claudeEnv(fields)).reduce(withoutKey, asRecord(own.env));
        return isRecord(own.env) ? withPruned(own, 'env', env) : own;
    }
    const generated = fields.type === OPENCODE ? openCodeBlock(fields) : null;
    const providers = asRecord(own.provider);
    if (generated === null || !isRecord(providers[generated.id])) return own;
    const block = ownBlock(asRecord(providers[generated.id]), fields);
    return withPruned(own, 'provider', withPruned(providers, generated.id, block));
}

/** Every string value of `config`, at any depth. */
function* stringsOf(value: unknown): Generator<string> {
    if (typeof value === 'string') yield value;
    else if (Array.isArray(value)) for (const item of value) yield* stringsOf(item);
    else if (isRecord(value)) for (const item of Object.values(value)) yield* stringsOf(item);
}

const referenceOf = (value: string): ReferencedName | null => {
    const env = ENV_SUBSTITUTION.exec(value);
    if (env) return { name: env[1] as string, kind: 'env' };
    const provider = PROVIDER_SUBSTITUTION.exec(value);
    return provider ? { name: provider[1] as string, kind: 'provider' } : null;
};

/** Each name the config references, once, in order of first appearance. Names only. */
export function referencedNames(config: Config): ReferencedName[] {
    const seen = new Set<string>();
    const names: ReferencedName[] = [];
    for (const value of stringsOf(config)) {
        const reference = referenceOf(value);
        if (reference === null || seen.has(`${reference.kind}:${reference.name}`)) continue;
        seen.add(`${reference.kind}:${reference.name}`);
        names.push(reference);
    }
    return names;
}

/**
 * The config with each exact `{env:NAME}` (from `env`) and `{provider:NAME}` (from `providerKey`) string value replaced
 * by what it names; an empty or absent answer is `missing`, never left in place. Text that merely contains a reference
 * is not one. Never mutates `config`.
 */
export function resolveConfigReferences(
    config: Config,
    sources: {
        env: Readonly<Record<string, string>> | undefined;
        providerKey: (name: string) => string | undefined;
    }
): { config: Config; missing: ReferencedName[] } {
    const missing = new Map<string, ReferencedName>();
    const resolve = (value: string): string => {
        const reference = referenceOf(value);
        if (reference === null) return value;
        const answer = reference.kind === 'env' ? sources.env?.[reference.name] : sources.providerKey(reference.name);
        if (typeof answer === 'string' && answer !== '') return answer;
        missing.set(`${reference.kind}:${reference.name}`, reference);
        return value;
    };
    const walk = (value: unknown): unknown => {
        if (typeof value === 'string') return resolve(value);
        if (Array.isArray(value)) return value.map(walk);
        if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, walk(inner)]));
        return value;
    };
    return { config: walk(config) as Config, missing: [...missing.values()] };
}

/** The sentence an unresolved `{provider:NAME}` reference fails the task with, naming every missing connection. */
export function missingProviderKeyMessage(names: readonly string[]): string {
    const list = names.join(', ');
    return (
        `The executor references the provider connection ${list}, which this task cannot read a key from. ` +
        `Check it under Settings → Providers and start a new task.`
    );
}
