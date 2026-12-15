import { useCallback } from 'react';
import { mutate } from './mutate.js';
import { useResource } from './useResource.js';

/** A list-row view of an access token. A token's secret — or its hash — is never in a list. */
export interface AccessTokenView {
    id: string;
    label: string;
    createdAt: string;
    lastUsedAt: string | null;
    revokedAt: string | null;
}

/** The one-time answer of a successful mint: the plaintext, or why it was refused. */
export type MintResult = { ok: true; token: string } | { ok: false; error: string };

export interface UseAccessTokens {
    tokens: AccessTokenView[] | null;
    loading: boolean;
    error: string | null;
    create: (label: string) => Promise<MintResult>;
    revoke: (id: string) => Promise<string | null>;
    /** Read the list again, e.g. after a failed read. */
    refresh: () => void;
}

const selectTokens = (body: { tokens: AccessTokenView[] }) => body.tokens;

const isNullableString = (value: unknown): boolean => value === null || typeof value === 'string';

const isTokenRow = (row: unknown): row is AccessTokenView => {
    if (typeof row !== 'object' || row === null) return false;
    const view = row as Record<string, unknown>;
    return (
        typeof view.id === 'string' &&
        typeof view.label === 'string' &&
        typeof view.createdAt === 'string' &&
        isNullableString(view.lastUsedAt) &&
        isNullableString(view.revokedAt)
    );
};

/** A success body of `{ tokens: [...] }` whose every row is a token view; anything else is an error, never an empty list. */
const isTokenList = (body: unknown): body is { tokens: AccessTokenView[] } =>
    typeof body === 'object' &&
    body !== null &&
    Array.isArray((body as { tokens?: unknown }).tokens) &&
    (body as { tokens: unknown[] }).tokens.every(isTokenRow);

/** Which routes a token list talks to: the caller's own, the organization's, or one agent's. */
export type TokenScope = 'personal' | 'org' | 'agent';

/**
 * One scope of access tokens — the caller's personal list, the organization's, or one agent's.
 *
 * No polling, like `useEnv`: the list only changes when the page holding it mints or revokes, and
 * each success refetches so the table shows exactly what is stored.
 */
export function useAccessTokens(scope: TokenScope, agentId?: string): UseAccessTokens {
    // The org scope is the same routes under one prefix; an agent's are under the agent. The admin gate lives on the server.
    const base =
        scope === 'agent'
            ? `/api/agents/${encodeURIComponent(agentId ?? '')}/tokens`
            : scope === 'org'
              ? '/api/tokens/org'
              : '/api/tokens';
    const { data: tokens, loading, error, refresh } = useResource(base, selectTokens, isTokenList);

    const create = useCallback(
        async (label: string): Promise<MintResult> => {
            const result = await mutate(
                base,
                { method: 'POST', body: { label }, verb: 'Could not create the token' },
                (body) => (body as { token: string }).token
            );
            if (!result.ok) return { ok: false, error: result.error };
            refresh();
            return { ok: true, token: result.value };
        },
        [base, refresh]
    );

    const revoke = useCallback(
        async (id: string): Promise<string | null> => {
            const result = await mutate(`${base}/${id}/revoke`, { method: 'POST', verb: 'Could not revoke the token' });
            if (!result.ok) return result.error;
            refresh();
            return null;
        },
        [base, refresh]
    );

    return { tokens, loading, error, create, revoke, refresh };
}
