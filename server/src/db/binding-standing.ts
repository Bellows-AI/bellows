/** The columns of a binding row that say whether its connection and grant still stand. */
export interface StandingRow {
    b_grant_id: string | null;
    c_status: string | null;
    c_credential: string | null;
    c_grant_id: string | null;
    g_id: string | null;
    g_status: string | null;
    /** Set on an organization connection Jira refused (196); absent on rows read before it mattered. */
    c_rejected?: boolean | null;
}

/** A binding with no active OAuth connection or no grant behind it: nothing to reconnect, the connection is gone. */
export const grantless = (row: StandingRow): boolean =>
    row.c_status !== 'active' ||
    (row.c_credential === 'service_account' ? false : row.c_credential !== 'oauth_grant' || !row.g_id);

/** What a grant-backed binding stands for: usable, or which sentence its holder needs (`missing` is gone for good). */
export function grantStanding(row: StandingRow): 'usable' | 'missing' | 'reconnect' {
    if (row.c_credential === 'service_account') return row.c_rejected ? 'reconnect' : 'usable';
    if (row.b_grant_id !== row.c_grant_id) return 'reconnect';
    if (row.g_status === 'revoked') return 'missing';
    if (row.g_status !== 'active') return 'reconnect';
    return 'usable';
}

/**
 * The one predicate for "this binding can serve a credential": the resolver's refusal and the runtime ask
 * (`requireAtRuntimeInTx`) both read it, so a binding the broker would refuse is never answered `bound`.
 */
export const bindingStanding = (row: StandingRow): 'usable' | 'missing' | 'reconnect' =>
    grantless(row) ? 'missing' : grantStanding(row);
