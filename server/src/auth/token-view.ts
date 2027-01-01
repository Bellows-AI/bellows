/** A list-row view of an access token. The token and its hash are never in it. */
export interface AccessTokenView {
    id: string;
    label: string;
    createdAt: string;
    lastUsedAt: string | null;
    revokedAt: string | null;
}

export interface TokenRow {
    id: string;
    label: string;
    created_at: Date;
    last_used_at: Date | null;
    revoked_at: Date | null;
}

export const toIso = (at: Date | null): string | null => (at === null ? null : at.toISOString());

export const toTokenView = (row: TokenRow): AccessTokenView => ({
    id: row.id,
    label: row.label,
    createdAt: row.created_at.toISOString(),
    lastUsedAt: toIso(row.last_used_at),
    revokedAt: toIso(row.revoked_at),
});
