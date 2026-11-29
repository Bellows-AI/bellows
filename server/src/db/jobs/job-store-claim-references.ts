/**
 * The claim's reference resolution (docs/env.md): every `{env:NAME}` and `{provider:NAME}` in the executor's applied
 * configuration becomes its value here, and nowhere else. Claude Code's settings land in a file on the task volume, so
 * the values its `env` references resolve to ride the claim env instead (`routeClaudeSecrets`); OpenCode's config is
 * the inline `OPENCODE_CONFIG_CONTENT` env var (its entrypoint never writes it to a file), which already travels the
 * claim env. Split out of the executor resolution for its size cap.
 */

import {
    type AppliedFields,
    CLAUDE_CODE,
    claudeEnvNameMessage,
    claudeReferencePlacementMessage,
    claudeStoredPlacementMessage,
    CONFIG_DEPTH_MESSAGE,
    ConfigDepthError,
    type ExecutorType,
    malformedReferenceMessage,
    MAX_PROVIDER_REFERENCES,
    missingProviderKeyMessage,
    missingProviderSecretMessage,
    type ReferencedName,
    referencedNames,
    resolveConfigReferences,
    routeClaudeSecrets,
    tooManyProviderReferencesMessage,
    unavailableProviderKeyMessage,
    unreadableProviderKeyMessage,
} from '@factory-ai/core/contract';
import type { TransactionSql } from 'postgres';
import type { ClaimUnavailableReason } from '../provider-connection-store.js';
import type { ClaimConnectionReader } from './job-store-claim-executor.js';

type Source = { type: string; config: Record<string, unknown> };

const PROVIDERS_UNAVAILABLE_MESSAGE =
    'Provider connections are unavailable on this board; the executor cannot resolve a {provider:NAME} reference.';

const NO_CONNECTION: Omit<AppliedFields, 'type'> = { provider: null, connectionName: null, baseUrl: null, model: null };

/** The sentence for everything unresolved, all kinds in one failure (env first, then connections, then malformed). */
function unresolvedMessage(input: {
    missing: ReferencedName[];
    unreadable: string[];
    unavailable: { name: string; reason: ClaimUnavailableReason }[];
}): string | null {
    const names = (kind: ReferencedName['kind']) => input.missing.filter((m) => m.kind === kind).map((m) => m.name);
    const unreadable = new Set([...input.unreadable, ...input.unavailable.map((entry) => entry.name)]);
    const absent = names('provider').filter((name) => !unreadable.has(name));
    const parts = [
        names('env').length > 0 ? missingProviderSecretMessage(names('env')) : null,
        absent.length > 0 ? missingProviderKeyMessage(absent) : null,
        input.unreadable.length > 0 ? unreadableProviderKeyMessage(input.unreadable) : null,
        input.unavailable.length > 0 ? unavailableProviderKeyMessage(input.unavailable) : null,
        names('malformed').length > 0 ? malformedReferenceMessage(names('malformed')) : null,
    ];
    const present = parts.filter((part): part is string => part !== null);
    return present.length > 0 ? present.join(' ') : null;
}

/** Claude Code's settings without a secret: what moves to the claim env, or the refusal that says why it cannot. */
function routedClaude(
    source: Source,
    fields: AppliedFields,
    storedPaths: readonly (readonly string[])[]
): { source: Source; refEnv: Record<string, string>; literalEnv: Record<string, string> } | { refusal: string } {
    const routed = routeClaudeSecrets(source.config, fields, storedPaths);
    if (routed.unroutable.length > 0) return { refusal: claudeEnvNameMessage(routed.unroutable) };
    if (routed.storedElsewhere.length > 0) return { refusal: claudeStoredPlacementMessage(routed.storedElsewhere) };
    const misplaced = routed.misplaced.filter((reference) => reference.kind !== 'malformed');
    if (misplaced.length > 0) return { refusal: claudeReferencePlacementMessage(misplaced.map((r) => r.name)) };
    return { source: { ...source, config: routed.settings }, refEnv: routed.refEnv, literalEnv: routed.literalEnv };
}

/**
 * The source and claim env with every reference resolved, or the one refusal naming everything unresolved. `fields` is
 * what the applied configuration generated (null: no connection). A failed or timed-out read throws, rolling the claim
 * back; only a confirmed absent name or a confirmed bad stored key is a refusal.
 */
export async function resolveClaimReferences(
    tx: TransactionSql,
    reader: ClaimConnectionReader | undefined,
    input: {
        source: Source | null;
        claimEnv: Record<string, string> | undefined;
        executorType: ExecutorType | null;
        fields: AppliedFields | null;
        owner: string | null;
        /** The config paths a stored credential was resolved into: Claude Code's `env` ones ride the claim env. */
        storedPaths: readonly (readonly string[])[];
    }
): Promise<{ source: Source | null; claimEnv: Record<string, string> | undefined; refusal: string | null }> {
    const { claimEnv, executorType, fields, owner, storedPaths } = input;
    let { source } = input;
    if (source === null) return { source, claimEnv, refusal: null };
    let refEnv: Record<string, string> = {};
    let literalEnv: Record<string, string> = {};
    try {
        if (executorType === CLAUDE_CODE) {
            const routed = routedClaude(source, fields ?? { type: CLAUDE_CODE, ...NO_CONNECTION }, storedPaths);
            if ('refusal' in routed) return { source, claimEnv, refusal: routed.refusal };
            ({ source, refEnv, literalEnv } = routed);
        }
        const providers = [
            ...new Set(
                [...referencedNames(source.config), ...referencedNames(refEnv)]
                    .filter((reference) => reference.kind === 'provider')
                    .map((reference) => reference.name)
            ),
        ];
        if (providers.length > MAX_PROVIDER_REFERENCES) {
            return { source, claimEnv, refusal: tooManyProviderReferencesMessage };
        }
        if (providers.length > 0 && !reader) return { source, claimEnv, refusal: PROVIDERS_UNAVAILABLE_MESSAGE };
        const answers = reader ? await reader.claimKeysByName(tx, providers, owner) : new Map();
        const sources = {
            env: claimEnv,
            providerKey: (name: string) => {
                const answer = answers.get(name);
                return answer !== undefined && 'key' in answer ? answer.key : undefined;
            },
        };
        const config = resolveConfigReferences(source.config, sources);
        const secretEnv = resolveConfigReferences(refEnv, sources);
        const unreadable = providers.filter((name) => {
            const answer = answers.get(name);
            return answer !== undefined && 'unreadable' in answer;
        });
        const unavailable = providers.flatMap((name) => {
            const answer = answers.get(name);
            return answer !== undefined && 'unavailable' in answer ? [{ name, reason: answer.unavailable }] : [];
        });
        const refusal = unresolvedMessage({
            missing: [...config.missing, ...secretEnv.missing],
            unreadable,
            unavailable,
        });
        if (refusal !== null) return { source, claimEnv, refusal };
        return {
            source: { ...source, config: config.config },
            claimEnv:
                Object.keys(refEnv).length + Object.keys(literalEnv).length > 0
                    ? { ...claimEnv, ...literalEnv, ...(secretEnv.config as Record<string, string>) }
                    : claimEnv,
            refusal: null,
        };
    } catch (error) {
        if (error instanceof ConfigDepthError) return { source, claimEnv, refusal: CONFIG_DEPTH_MESSAGE };
        throw error;
    }
}
