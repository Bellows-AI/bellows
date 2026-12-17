import type { Logger } from 'pino';
import type { Sql } from 'postgres';
import type { JiraOAuthConfig, LinearOAuthConfig } from '../config-integrations.js';
import { createIntegrationRuntime, type IntegrationRuntime } from '../integrations/integration-recovery.js';
import { combineRegistrations, type ProviderRegistry } from '../integrations/provider-registry.js';
import { jiraProvider } from '../integrations/providers/jira.js';
import { linearProvider } from '../integrations/providers/linear.js';
import type { SecretStore } from '../secrets/secret-store.js';

/** What a connection route needs: the per-org credential resolver and the provider API bases. */
export interface GatewayIntegrations {
    resolverOf: IntegrationRuntime['resolverOf'];
    apiBaseOf: ProviderRegistry['apiBaseOf'];
}

export interface GatewayIntegrationsDeps {
    /** The request-role pool: each org's resolver and lineage run on it through `orgSql`. */
    sql: Sql;
    crossOrgSql: Sql;
    secrets: SecretStore;
    config: { jira: JiraOAuthConfig | null; linear: LinearOAuthConfig | null };
    log: Logger;
}

/**
 * The board's resolver over the board's provider registrations, with no callback origin: the gateway refreshes
 * and resolves grants, it never starts an authorization.
 */
export function createGatewayIntegrations({
    sql,
    crossOrgSql,
    secrets,
    config,
    log,
}: GatewayIntegrationsDeps): GatewayIntegrations {
    const registry = combineRegistrations([jiraProvider(config.jira, null), linearProvider(config.linear, null)]);
    const runtime = createIntegrationRuntime({
        sql,
        crossOrgSql,
        secrets,
        providers: registry.providers,
        clients: registry.clients,
        callbackOrigin: null,
        log: (line) => log.info(line, 'integration diagnostic'),
    });
    return { resolverOf: runtime.resolverOf, apiBaseOf: registry.apiBaseOf };
}
