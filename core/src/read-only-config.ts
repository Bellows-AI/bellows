/**
 * The executor configuration of a read-only run, built from nothing (docs/gateway-model.md): no key, endpoint, header
 * or setting of the executor is copied into it. The model id is its one text value, so it is checked character by
 * character, and no refusal here quotes it.
 */

import { STORED_CREDENTIAL_PREFIX } from './deployment-mode.js';
import { CLAUDE_CODE, type ExecutorType, OPENCODE } from './executors.js';
import {
    isPlatformModelProvider,
    MODEL_RELAY_API_KEY,
    MODEL_ROUTE_ID,
    modelRouteBaseUrl,
} from './gateway-model-route.js';
import { type ModelProvider, normalizeModelId, OPENCODE_PREFIX, providerSupportsAgent } from './model-providers.js';
import { CUSTOM_PROVIDER_ID, customModelEntry, OPENAI_COMPATIBLE_NPM } from './openai-compatible.js';
import { KEY_PREFIXED_RUN } from './provider-connections.js';
import { hasReadOnlyModelOperations } from './read-only-model-operations.js';

const MAX_MODEL_ID_LENGTH = 200;
const MODEL_ID = new RegExp(`^[A-Za-z0-9._:/@-]{1,${MAX_MODEL_ID_LENGTH}}$`);
/** The gateway route Claude Code calls, whatever its provider. */
const CLAUDE_ROUTE = 'anthropic';

export const READ_ONLY_NO_MODEL_MESSAGE =
    'A read-only OpenCode run needs a model. Set one on the agent or on the executor, then start a new task.';
export const READ_ONLY_NO_CONNECTION_MESSAGE =
    'A read-only OpenCode run needs a provider connection for this model. Add one in Settings, select it on the executor, then start a new task.';
export const READ_ONLY_PROVIDER_REFUSED_MESSAGE =
    'The provider of this executor cannot run a read-only task. Choose another provider connection, then start a new task.';
export const READ_ONLY_MODEL_INVALID_MESSAGE =
    `The model of a read-only run must be a plain model name: letters, digits and . _ : / @ -, at most ${MAX_MODEL_ID_LENGTH} characters, ` +
    'with no reference and no key. Correct the model on the agent or on the executor, then start a new task.';

export interface ReadOnlyConfigInput {
    readonly type: ExecutorType;
    /** The provider of the selected connection; null when there is none. */
    readonly provider: ModelProvider | null;
    /** The chosen model, else the executor's own as written, before any reference in it is resolved. */
    readonly model: string | null;
    /** Whether the board resolved a stored credential into the model field. */
    readonly modelFromCredential: boolean;
    /** The executor's own `limit` for that model, as stored. */
    readonly limit: { readonly context?: unknown; readonly output?: unknown } | null;
}

export type ReadOnlyConfig =
    | {
          readonly ok: true;
          /** The whole executor configuration, as env entries. */
          readonly env: Readonly<Record<string, string>>;
          /** The model the runner runs; null when Claude Code picks its own default. */
          readonly model: string | null;
      }
    | { readonly ok: false; readonly message: string };

const refused = (message: string): ReadOnlyConfig => ({ ok: false, message });

const isPlainModelId = (model: string): boolean =>
    MODEL_ID.test(model) && !model.includes(STORED_CREDENTIAL_PREFIX) && !KEY_PREFIXED_RUN.test(model);

const limitOf = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;

/** The provider a model id names by its built-in prefix, or null. */
function builtInProvider(model: string): ModelProvider | null {
    const prefix = model.slice(0, Math.max(model.indexOf('/'), 0));
    return isPlatformModelProvider(prefix) ? prefix : null;
}

/** The configuration a read-only run gets, or the sentence it is refused with. */
export function readOnlyExecutorConfig(input: ReadOnlyConfigInput): ReadOnlyConfig {
    const model = input.model === '' ? null : input.model;
    if (model !== null && (input.modelFromCredential || !isPlainModelId(model))) {
        return refused(READ_ONLY_MODEL_INVALID_MESSAGE);
    }
    if (input.provider !== null && !providerSupportsAgent(input.provider, input.type)) {
        return refused(READ_ONLY_PROVIDER_REFUSED_MESSAGE);
    }
    return input.type === CLAUDE_CODE ? claudeConfig(model) : openCodeConfig(input, model);
}

function claudeConfig(model: string | null): ReadOnlyConfig {
    if (!hasReadOnlyModelOperations(CLAUDE_ROUTE)) return refused(READ_ONLY_PROVIDER_REFUSED_MESSAGE);
    return { ok: true, env: model === null ? {} : { ANTHROPIC_MODEL: model }, model };
}

function openCodeConfig(input: ReadOnlyConfigInput, model: string | null): ReadOnlyConfig {
    if (model === null) return refused(READ_ONLY_NO_MODEL_MESSAGE);
    const provider = input.provider ?? builtInProvider(model);
    if (provider === null) return refused(READ_ONLY_NO_CONNECTION_MESSAGE);
    const id = OPENCODE_PREFIX[provider];
    if (id === null || !hasReadOnlyModelOperations(`${MODEL_ROUTE_ID}/${id}`)) {
        return refused(READ_ONLY_PROVIDER_REFUSED_MESSAGE);
    }
    const qualified = normalizeModelId(provider, OPENCODE, model);
    const name = qualified.slice(id.length + 1);
    if (name === '') return refused(READ_ONLY_MODEL_INVALID_MESSAGE);
    const limit = {
        context: limitOf(input.limit?.context, customModelEntry.limit.context),
        output: limitOf(input.limit?.output, customModelEntry.limit.output),
    };
    const block = {
        ...(id === CUSTOM_PROVIDER_ID ? { npm: OPENAI_COMPATIBLE_NPM } : {}),
        options: { apiKey: MODEL_RELAY_API_KEY, baseURL: modelRouteBaseUrl(id) },
        models: { [name]: { name, tool_call: true, limit } },
    };
    const config = { model: qualified, provider: { [id]: block } };
    return { ok: true, env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }, model: qualified };
}
