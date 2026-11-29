import { ConfigDepthError, type ReferencedName, referencedNames, type UsedName } from '@factory-ai/core/contract';
import type { EnvVarStore } from '../db/env-var-store.js';
import type { ProviderConnectionStore } from '../db/provider-connection-store.js';

/** The editor's "names used" read (`POST /api/workspace/executors/names`, routes/workspace.ts): where each name resolves. */

export type NamesOutcome = { kind: 'names'; names: UsedName[] } | { kind: 'too-deep' } | { kind: 'unconfigured' };

/**
 * Where each referenced name resolves for the VIEWER (`handlePostExecutorNames`): the claim stacks the running member's
 * repository over workspace over organization variables, so that is the order here, for both scopes; a `{provider:}`
 * name resolves to the member's connections (a personal executor) or the organization's alone (an organization one).
 */
export async function usedNames(input: {
    config: Record<string, unknown>;
    scope: 'personal' | 'org';
    repo: string | null;
    userId: string;
    envVars: EnvVarStore | undefined;
    connections: ProviderConnectionStore | undefined;
}): Promise<NamesOutcome> {
    const { scope, repo, userId, envVars, connections } = input;
    let referenced: ReferencedName[];
    try {
        referenced = referencedNames(input.config);
    } catch (error) {
        if (error instanceof ConfigDepthError) return { kind: 'too-deep' };
        throw error;
    }
    const needs = (kind: ReferencedName['kind']) => referenced.some((ref) => ref.kind === kind);
    if ((needs('env') && !envVars) || (needs('provider') && !connections)) return { kind: 'unconfigured' };
    const vars = needs('env') && envVars ? await envVars.namesByScope(userId, repo) : null;
    const visible =
        needs('provider') && connections
            ? new Set(
                  (await connections.listFor(userId))
                      .filter((connection) => scope === 'personal' || connection.scope === 'org')
                      .map((connection) => connection.name)
              )
            : null;
    const entry = (ref: ReferencedName): UsedName => {
        if (ref.kind === 'malformed') return { ...ref, resolvesIn: 'not set' };
        if (ref.kind === 'provider') return { ...ref, resolvesIn: visible?.has(ref.name) ? 'provider' : 'not set' };
        return { ...ref, ...resolveVariable(ref.name, vars) };
    };
    return { kind: 'names', names: referenced.map(entry) };
}

type Scopes = Awaited<ReturnType<EnvVarStore['namesByScope']>>;
const VARIABLE_SCOPES = [
    ['repository', 'repository'],
    ['workspace', 'workspace'],
    ['organization', 'organization'],
] as const;

/** Where a variable resolves (the narrowest scope defining it), its secret flag, and the next scope it hides. */
function resolveVariable(name: string, vars: Scopes | null): Pick<UsedName, 'resolvesIn' | 'secret' | 'shadows'> {
    const hits = VARIABLE_SCOPES.flatMap(([resolvesIn, key]) => {
        const found = vars?.[key].find((each) => each.name === name);
        return found ? [{ resolvesIn, secret: found.secret }] : [];
    });
    const [won, next] = hits;
    if (!won) return { resolvesIn: 'not set' };
    const shadows = next && next.resolvesIn !== 'repository' ? next.resolvesIn : null;
    return { resolvesIn: won.resolvesIn, secret: won.secret, ...(shadows ? { shadows } : {}) };
}

/** What the names read says of an organization executor: the env it resolves against is the running member's. */
export const ORG_NAMES_NOTE =
    'An organization executor resolves {env:NAME} at claim from whoever runs the task: their repository, workspace and organization variables. This shows the viewer’s.';
