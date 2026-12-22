import type { Fragment, Sql, TransactionSql } from 'postgres';

type Db = Sql | TransactionSql;

/**
 * A connection a thread may bind right now, whoever it belongs to: active, an OAuth grant's, and its grant (when it
 * has one) active. `connection` and `grant` are table aliases of `connector_connection` and `integration_grant`
 * (left-joined on the connection's grant). An organization service-account connection is bindable while Jira has not
 * refused its token. The bind paths and the delegation list read this one rule, so what the
 * dashboard offers is what the bind accepts.
 */
export const bindableNow = (q: Db, connection: string, grant: string): Fragment => {
    const c = q.unsafe(connection);
    const g = q.unsafe(grant);
    return q`(${c}.status = 'active' and ((${c}.credential = 'oauth_grant' and (${c}.grant_id is null or ${g}.status = 'active')) or (${c}.credential = 'service_account' and ${c}.rejected_at is null)))`;
};
