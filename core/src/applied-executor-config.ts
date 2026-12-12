/**
 * The applied executor configuration: what an executor runs with, built by ONE function for the editor and the claim.
 * The generated part (the model, the provider connection's key and its endpoint) is laid over the executor's own keys;
 * the editor shows the key as `{provider:NAME}`, the claim fills the slot straight from the selected credential (`key`),
 * never by parsing a reference built from a name. A save stores only the own keys (`ownExecutorKeys`). The claim
 * resolves every hand-written `{env:NAME}` and `{provider:NAME}` (`resolveConfigReferences`); Claude Code's settings
 * hold no secret, so its resolved values ride the claim env instead (`routeClaudeSecrets`).
 */

import { credentialsIn, ENV_SUBSTITUTION, PROVIDER_SUBSTITUTION, STORED_CREDENTIAL_PREFIX } from './deployment-mode.js';
import { ENV_NAME, isReservedEnvName } from './env.js';
import { CLAUDE_CODE, OPENCODE } from './executors.js';
import type { ProviderCantRunReason } from './provider-connections.js';
import {
    executorBaseUrl,
    type ModelProvider,
    OPENCODE_PREFIX,
    PROVIDER_BASE_URL_ENV,
    PROVIDER_ENV,
} from './model-providers.js';
import { CUSTOM_PROVIDER_ID, customModelEntry, OPENAI_COMPATIBLE_NPM } from './openai-compatible.js';

type Config = Record<string, unknown>;

/** What the generated part is built from. A null provider (a migration-suspended executor) generates no key or endpoint. */
export interface AppliedFields {
    readonly type: string;
    readonly provider: ModelProvider | null;
    readonly connectionName: string | null;
    readonly baseUrl: string | null;
    readonly model: string | null;
    /** The claim's literal for the generated key slot; absent, the slot is the reference `{provider:NAME}` the editor shows. */
    readonly key?: string | undefined;
}

/**
 * A name a config references, and which kind of source resolves it. `malformed` is a value that opens a reference
 * (`{env:` or `{provider:`) but is not exactly one: it resolves nowhere and is never passed through, and its `name` is
 * the value itself.
 */
export interface ReferencedName {
    readonly name: string;
    readonly kind: 'env' | 'provider' | 'malformed';
}

/** How deep a config may nest before a walk over it refuses (a posted body is bounded in bytes, not in depth). */
export const MAX_CONFIG_DEPTH = 32;

export class ConfigDepthError extends Error {
    constructor() {
        super(`a configuration may nest at most ${MAX_CONFIG_DEPTH} levels deep`);
        this.name = 'ConfigDepthError';
    }
}

/** Where a referenced name resolves for a caller: a variable scope, a provider connection, or nowhere. */
export const NAME_SOURCES = ['repository', 'workspace', 'organization', 'provider', 'not set'] as const;
export type NameSource = (typeof NAME_SOURCES)[number];

/** One entry of the editor's "names used" read: a referenced name and where it resolves. Never a value. */
export interface UsedName extends ReferencedName {
    readonly resolvesIn: NameSource;
    /** A variable that resolves: whether it is a secret (the winning scope's flag). Absent for any other name. */
    readonly secret?: boolean;
    /** A variable that resolves: the lower scope that also defines it and is shadowed. */
    readonly shadows?: 'workspace' | 'organization';
}

const isRecord = (value: unknown): value is Config =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const OPTIONS_API_KEY = 'apiKey';
const OPTIONS_BASE_URL = 'baseURL';

/** The model id a generated block declares: the executor's `model` with its provider prefix off. */
const modelWithout = (model: string | null, prefix: string): string | null =>
    model === null ? null : model.startsWith(`${prefix}/`) ? model.slice(prefix.length + 1) : model;

const customModelName = (model: string | null): string | null => modelWithout(model, CUSTOM_PROVIDER_ID);

/**
 * The model id a connection's block declares under `models`: an OpenAI-compatible endpoint's, and a LiteLLM proxy's
 * (OpenCode resolves `anthropic/<model>` against its catalogue and fails on a model the proxy serves but it does not
 * list). Null for a provider whose models OpenCode already knows.
 */
function declaredModelName(provider: ModelProvider | null, model: string | null): string | null {
    if (provider === 'openai-compatible') return customModelName(model);
    if (provider === 'litellm') return modelWithout(model, OPENCODE_PREFIX.litellm ?? '');
    return null;
}

/** The generated key slot's value: the claim's literal, else the reference the editor shows. */
const keySlot = (fields: AppliedFields): string => fields.key ?? `{provider:${fields.connectionName}}`;

/** The OpenCode provider block the connection generates; null when the provider has no OpenCode id. */
function openCodeBlock(fields: AppliedFields): { id: string; block: Config } | null {
    const { provider, connectionName, baseUrl, model } = fields;
    if (provider === null || connectionName === null) return null;
    const id = OPENCODE_PREFIX[provider];
    if (id === null) return null;
    const options: Config = { [OPTIONS_API_KEY]: keySlot(fields) };
    if (baseUrl !== null) options[OPTIONS_BASE_URL] = executorBaseUrl(provider, OPENCODE, baseUrl);
    const name = declaredModelName(provider, model);
    if (provider === 'litellm') {
        const models = name ? { models: { [name]: { name, limit: customModelEntry.limit } } } : {};
        return { id, block: { options, ...models } };
    }
    if (provider !== 'openai-compatible') return { id, block: { options } };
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
    const env: Record<string, string> = { [PROVIDER_ENV[provider]]: keySlot(fields) };
    const baseName = PROVIDER_BASE_URL_ENV[provider];
    if (baseName !== null && baseUrl !== null) env[baseName] = executorBaseUrl(provider, CLAUDE_CODE, baseUrl);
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

/** The profile's own `limit` keys for the connection's model: those that differ from the generated default. */
function ownModelLimit(block: Config, name: string): Config {
    const limit = asRecord(asRecord(asRecord(block.models)[name]).limit);
    const defaults: Config = customModelEntry.limit;
    return Object.fromEntries(Object.entries(limit).filter(([key, value]) => defaults[key] !== value));
}

/** The model entry the connection generates, whose every field a save strips again from the member's own. */
const generatedModelEntry = (provider: ModelProvider | null, name: string): Config =>
    provider === 'litellm' ? { name, limit: customModelEntry.limit } : { ...customModelEntry, name };

/** A model entry without the fields the connection generates (the name, a default `limit` value); every other key is the member's. */
function ownModelEntry(entry: Config, provider: ModelProvider | null, name: string): Config {
    const generated = generatedModelEntry(provider, name);
    const own: Config = Object.fromEntries(
        Object.entries(entry).filter(([key, value]) => key !== 'limit' && generated[key] !== value)
    );
    if (!('limit' in entry)) return own;
    if (!isRecord(entry.limit)) return { ...own, limit: entry.limit };
    return withPruned(own, 'limit', ownModelLimit({ models: { [name]: entry } }, name));
}

/** The generated part of an applied config's `env` or `provider`, laid over the executor's own. */
function generatedOver(own: Config, fields: AppliedFields): Config {
    if (fields.type === CLAUDE_CODE) {
        const env = claudeEnv(fields);
        return Object.keys(env).length > 0 ? { env: mergeOver(asRecord(own.env), env) } : {};
    }
    const generated = fields.type === OPENCODE ? openCodeBlock(fields) : null;
    if (generated === null) return {};
    const providers = asRecord(own.provider);
    const ownProvider = asRecord(providers[generated.id]);
    const block = mergeOver(ownProvider, generated.block);
    const name = declaredModelName(fields.provider, fields.model);
    // The generated model entry is a default: whatever the member wrote on it wins.
    const ownEntry = name ? asRecord(asRecord(ownProvider.models)[name]) : {};
    const withEntry =
        name && Object.keys(ownEntry).length > 0 ? mergeOver(block, { models: { [name]: ownEntry } }) : block;
    return { provider: { ...providers, [generated.id]: withEntry } };
}

/** The applied configuration: the generated part laid over the executor's own keys. Never mutates `own`. */
export function appliedExecutorConfig(fields: AppliedFields & { readonly own: Config }): Config {
    const { own, model } = fields;
    return { ...own, ...(model === null ? {} : { model }), ...generatedOver(own, fields) };
}

/** An OpenCode provider block without what the connection generates in it. */
function ownBlock(block: Config, fields: AppliedFields): Config {
    const given = asRecord(block.options);
    let options = isStoredMarker(given[OPTIONS_API_KEY]) ? given : withoutKey(given, OPTIONS_API_KEY);
    if (fields.baseUrl !== null) options = withoutKey(options, OPTIONS_BASE_URL);
    let own = withPruned(block, 'options', options);
    if (fields.provider === 'openai-compatible') own = withoutKey(withoutKey(own, 'npm'), 'name');
    const name = declaredModelName(fields.provider, fields.model);
    if (!name) return own;
    const models = asRecord(own.models);
    if (!isRecord(models[name])) return own;
    return withPruned(own, 'models', withPruned(models, name, ownModelEntry(models[name], fields.provider, name)));
}

/** A key the member pasted and the secret store holds (a saved row's marker): their own, kept; the generated slot wins at claim. */
const isStoredMarker = (value: unknown): boolean =>
    typeof value === 'string' && value.startsWith(STORED_CREDENTIAL_PREFIX);

/** Claude Code's `env` without every slot a connection generates: the given connections' and any provider key reference. */
function ownClaude(own: Config, all: readonly AppliedFields[]): Config {
    if (!isRecord(own.env)) return own;
    const generated = new Set(all.flatMap((fields) => Object.keys(claudeEnv(fields))));
    const kept = Object.entries(own.env).filter(([name, value]) => isStoredMarker(value) || !generated.has(name));
    // Untouched is returned as sent: an `env` the member left empty stays theirs.
    return kept.length === Object.keys(own.env).length ? own : withPruned(own, 'env', Object.fromEntries(kept));
}

/** OpenCode's `provider` without what the given connections generate in their blocks; every other block is the member's. */
function ownOpenCode(own: Config, all: readonly AppliedFields[]): Config {
    if (!isRecord(own.provider)) return own;
    const ids = new Set(all.flatMap((fields) => openCodeBlock(fields)?.id ?? []));
    let providers: Config = {};
    let touched = false;
    for (const [id, value] of Object.entries(own.provider)) {
        if (!isRecord(value) || !ids.has(id)) {
            providers = { ...providers, [id]: value };
            continue;
        }
        touched = true;
        let block = value;
        for (const fields of all) {
            if (openCodeBlock(fields)?.id === id) block = ownBlock(block, fields);
        }
        providers = withPruned(providers, id, block);
    }
    return touched ? withPruned(own, 'provider', providers) : own;
}

/**
 * The executor's own keys: the applied configuration with everything `appliedExecutorConfig` generates taken off — for
 * `fields` and for every `previous` connection the executor ran on (a switch must not freeze the old one's slots).
 */
export function ownExecutorKeys(applied: Config, fields: AppliedFields, ...previous: AppliedFields[]): Config {
    const all = [fields, ...previous];
    // Each connection's slots are stripped by the agent it ran under, so a switch of agent leaves none of the old one's.
    const of = (type: string) => all.filter((each) => each.type === type);
    return ownOpenCode(ownClaude(withoutKey(applied, 'model'), of(CLAUDE_CODE)), of(OPENCODE));
}

/** Every string value of `config`, to `MAX_CONFIG_DEPTH` levels; deeper throws `ConfigDepthError`. */
function* stringsOf(value: unknown, depth = 0): Generator<string> {
    if (depth > MAX_CONFIG_DEPTH) throw new ConfigDepthError();
    if (typeof value === 'string') yield value;
    else if (Array.isArray(value)) for (const item of value) yield* stringsOf(item, depth + 1);
    else if (isRecord(value)) for (const item of Object.values(value)) yield* stringsOf(item, depth + 1);
}

/** The reference a value is, or `malformed` when it opens one it is not exactly; null for any other text. */
const referenceOf = (value: string): ReferencedName | null => {
    const env = ENV_SUBSTITUTION.exec(value);
    if (env) return { name: env[1] as string, kind: 'env' };
    const provider = PROVIDER_SUBSTITUTION.exec(value);
    if (provider) return { name: provider[1] as string, kind: 'provider' };
    return value.startsWith('{env:') || value.startsWith('{provider:') ? { name: value, kind: 'malformed' } : null;
};

const keyOfReference = (reference: ReferencedName) => `${reference.kind}:${reference.name}`;

/** Each name the config references, once, in order of first appearance. Names only. */
export function referencedNames(config: Config): ReferencedName[] {
    const seen = new Set<string>();
    const names: ReferencedName[] = [];
    for (const value of stringsOf(config)) {
        const reference = referenceOf(value);
        if (reference === null || seen.has(keyOfReference(reference))) continue;
        seen.add(keyOfReference(reference));
        names.push(reference);
    }
    return names;
}

/**
 * The config with each exact `{env:NAME}` (from `env`) and `{provider:NAME}` (from `providerKey`) string value replaced
 * by what it names; an empty or absent answer is `missing`, never left in place, and a value that opens a reference
 * without being one is missing too. Text that merely contains a reference is not one. Never mutates `config`.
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
        const answer =
            reference.kind === 'env'
                ? sources.env?.[reference.name]
                : reference.kind === 'provider'
                  ? sources.providerKey(reference.name)
                  : undefined;
        if (typeof answer === 'string' && answer !== '') return answer;
        missing.set(keyOfReference(reference), reference);
        return value;
    };
    const walk = (value: unknown, depth: number): unknown => {
        if (depth > MAX_CONFIG_DEPTH) throw new ConfigDepthError();
        if (typeof value === 'string') return resolve(value);
        if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
        if (!isRecord(value)) return value;
        return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, walk(inner, depth + 1)]));
    };
    return { config: walk(config, 0) as Config, missing: [...missing.values()] };
}

/** The string at `path` in `config`, or undefined. */
function stringAt(config: Config, path: readonly string[]): string | undefined {
    let value: unknown = config;
    for (const key of path)
        value = isRecord(value) ? value[key] : Array.isArray(value) ? value[Number(key)] : undefined;
    return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Claude Code's settings land in a file on the task volume (the entrypoint merges them into `settings.json`), so they
 * hold no secret: the generated names (the claim env already carries them), every `env` entry that is a reference
 * (answered as `refEnv`: name → the reference, for the claim to resolve) and every `env` entry that is a stored
 * credential the claim resolved (`storedPaths`, answered as `literalEnv`) leave the settings for the claim env.
 * A reference anywhere else has no env to ride and is `misplaced`; a stored credential elsewhere is `storedElsewhere`
 * (paths only); a name the container env cannot carry (invalid or reserved, as in the Variables editor) is `unroutable`.
 */
export function routeClaudeSecrets(
    applied: Config,
    fields: AppliedFields,
    storedPaths: readonly (readonly string[])[] = []
): {
    settings: Config;
    refEnv: Record<string, string>;
    literalEnv: Record<string, string>;
    misplaced: ReferencedName[];
    unroutable: string[];
    storedElsewhere: string[];
} {
    const generated = new Set(Object.keys(claudeEnv(fields)));
    const storedEnv = new Set(storedPaths.filter((p) => p.length === 2 && p[0] === 'env').map((p) => p[1]));
    const refEnv: Record<string, string> = {};
    const literalEnv: Record<string, string> = {};
    const kept: Config = {};
    for (const [name, value] of Object.entries(asRecord(applied.env))) {
        if (generated.has(name)) continue;
        if (typeof value === 'string' && referenceOf(value) !== null) refEnv[name] = value;
        else if (typeof value === 'string' && value !== '' && storedEnv.has(name)) literalEnv[name] = value;
        else kept[name] = value;
    }
    const settings = isRecord(applied.env) ? withPruned(applied, 'env', kept) : applied;
    const storedElsewhere = storedPaths
        .filter((p) => !(p.length === 2 && p[0] === 'env') && stringAt(settings, p) !== undefined)
        .map((p) => p.join('.'));
    const unroutable = [...Object.keys(refEnv), ...Object.keys(literalEnv)].filter(
        (name) => !ENV_NAME.test(name) || isReservedEnvName(name)
    );
    return { settings, refEnv, literalEnv, misplaced: referencedNames(settings), unroutable, storedElsewhere };
}

/** The sentence a stored credential outside Claude Code's `env` fails the task with. */
export function claudeStoredPlacementMessage(paths: readonly string[]): string {
    return `Claude Code configuration holds a stored credential at ${paths.join(', ')}, where its value would be written to a file. Move it under "env" and start a new task.`;
}

/** The sentence a Claude Code reference outside `env` fails the task with. */
export function claudeReferencePlacementMessage(names: readonly string[]): string {
    return (
        `Claude Code configuration can reference a secret only under "env": ${names.join(', ')} ` +
        `is set elsewhere, where the value would be written to a file. Move it under "env" and start a new task.`
    );
}

/**
 * The checks the claim applies to a config, run when it is SAVED: nesting past the bound, a value opening a reference
 * without being one, more than `MAX_PROVIDER_REFERENCES` distinct `{provider:}` names, and for Claude Code a reference or stored credential outside `env` (it would be written to a file)
 * or under a name the container env cannot carry. The reason, or null. The claim keeps its checks for rows saved earlier.
 */
export function executorConfigRefusal(type: string, config: Config): string | null {
    try {
        const references = referencedNames(config);
        const malformed = references.filter((reference) => reference.kind === 'malformed');
        if (malformed.length > 0) return malformedReferenceMessage(malformed.map((reference) => reference.name));
        const providers = references.filter((reference) => reference.kind === 'provider');
        if (providers.length > MAX_PROVIDER_REFERENCES) return tooManyProviderReferencesMessage;
        if (type !== CLAUDE_CODE) return null;
        const credentials = credentialsIn(config).map((credential) => credential.path);
        const routed = routeClaudeSecrets(
            config,
            { type, provider: null, connectionName: null, baseUrl: null, model: null },
            credentials
        );
        if (routed.unroutable.length > 0) return claudeEnvNameMessage(routed.unroutable);
        if (routed.storedElsewhere.length > 0) return claudeStoredPlacementMessage(routed.storedElsewhere);
        return routed.misplaced.length > 0
            ? claudeReferencePlacementMessage(routed.misplaced.map((r) => r.name))
            : null;
    } catch (error) {
        if (error instanceof ConfigDepthError) return CONFIG_DEPTH_MESSAGE;
        throw error;
    }
}

/** The sentence a Claude Code `env` reference under a name the container env cannot carry fails the task with. */
export function claudeEnvNameMessage(names: readonly string[]): string {
    return `Claude Code env ${names.join(', ')} cannot hold a {env:NAME} or {provider:NAME} reference: the name is reserved or not a valid variable name. Rename it and start a new task.`;
}

/** The sentence a configuration nested too deeply fails the task with. */
export const CONFIG_DEPTH_MESSAGE = `The executor configuration nests deeper than ${MAX_CONFIG_DEPTH} levels; flatten it and start a new task.`;

/** The sentence a value that opens a reference without being one fails the task with. */
export function malformedReferenceMessage(values: readonly string[]): string {
    return `The executor configuration holds ${values.length === 1 ? 'a value' : 'values'} that start${values.length === 1 ? 's' : ''} a {env:NAME} or {provider:NAME} reference without being one; write exactly {env:NAME} or {provider:NAME}.`;
}

/** The sentence an unresolved `{provider:NAME}` reference fails the task with, naming every connection no one answers for. */
export function missingProviderKeyMessage(names: readonly string[]): string {
    const list = names.join(', ');
    return (
        `The executor references the provider connection ${list}, but no connection by that name is available to this task. ` +
        `Check it under Settings → Providers and executors and start a new task.`
    );
}

/** The sentence a `{provider:NAME}` whose stored key is confirmed unreadable fails the task with. */
export function unreadableProviderKeyMessage(names: readonly string[]): string {
    return `The stored key of the provider connection ${names.join(', ')} cannot be read. Enter it again under Settings → Providers and executors and start a new task.`;
}

/** The sentence a `{provider:NAME}` naming a connection that cannot run fails the task with (deactivated, or its provider not allowed). */
export function unavailableProviderKeyMessage(
    entries: readonly { name: string; reason: Exclude<ProviderCantRunReason, 'key_rejected'> }[]
): string {
    const describe = ({ name, reason }: { name: string; reason: Exclude<ProviderCantRunReason, 'key_rejected'> }) =>
        `${name} (${reason === 'deactivated' ? 'deactivated' : 'its provider is not allowed here'})`;
    return `The executor references a provider connection that cannot run: ${entries.map(describe).join(', ')}. Reactivate it or reference another under Settings → Providers and executors, then start a new task.`;
}

/** A claim resolves at most this many distinct `{provider:NAME}` references, in one read. */
export const MAX_PROVIDER_REFERENCES = 16;

export const tooManyProviderReferencesMessage = `The executor references more than ${MAX_PROVIDER_REFERENCES} distinct provider connections; reference fewer and start a new task.`;
