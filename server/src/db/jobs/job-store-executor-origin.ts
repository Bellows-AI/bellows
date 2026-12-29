/** What a read-only claim takes of an executor (`job-store-read-only.ts`), read before any reference in it is resolved. */
import {
    isModelProvider,
    isPlatformModelProvider,
    type ModelProvider,
    normalizeModelId,
    OPENCODE,
    OPENCODE_PREFIX,
} from '@factory-ai/core/contract';
import { isRecord } from '../../guards.js';

/** What the executor resolution saw before it resolved a reference: all that a read-only configuration is built from. */
export interface ExecutorOrigin {
    /** The selected connection's provider; null with none. */
    readonly provider: ModelProvider | null;
    /** The chosen model, else the executor's own `model` as written. */
    readonly model: string | null;
    /** The board resolved a stored credential into the model field. */
    readonly modelFromCredential: boolean;
    /** The executor's `limit` for that model. */
    readonly limit: { readonly context?: unknown; readonly output?: unknown } | null;
}

const own = (value: unknown, key: string): unknown =>
    isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;

/** The executor's `limit` entry of a model: `provider.<id>.models.<model without its prefix>.limit`. */
function limitOf(config: Record<string, unknown>, provider: ModelProvider | null, model: string) {
    const prefix = model.slice(0, Math.max(model.indexOf('/'), 0));
    const named = provider ?? (isPlatformModelProvider(prefix) ? prefix : null);
    const id = named === null ? null : OPENCODE_PREFIX[named];
    if (named === null || id === null) return null;
    const name = normalizeModelId(named, OPENCODE, model).slice(id.length + 1);
    const limit = own(own(own(own(config.provider, id), 'models'), name), 'limit');
    return isRecord(limit) ? { context: own(limit, 'context'), output: own(limit, 'output') } : null;
}

/** The origin of one resolution: `config` is the executor's own, unresolved but for its stored credentials. */
export function executorOriginOf(input: {
    config: Record<string, unknown> | undefined;
    provider: string | null;
    /** The task's chosen model, which stands over the executor's. */
    chosenModel: string | null;
    storedPaths: readonly (readonly string[])[];
}): ExecutorOrigin {
    const { config = {}, chosenModel, storedPaths } = input;
    const provider = isModelProvider(input.provider) ? input.provider : null;
    const model = chosenModel ?? (typeof config.model === 'string' ? config.model : null);
    return {
        provider,
        model,
        modelFromCredential: chosenModel === null && storedPaths.some((path) => path[0] === 'model'),
        limit: model === null ? null : limitOf(config, provider, model),
    };
}
