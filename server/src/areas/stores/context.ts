import type { Sql } from 'postgres';
import type { ArtifactBackend } from '../../artifacts/backend.js';
import type { AppConfig } from '../../config.js';
import type { ClaimObserver } from '../../db/jobs/job-store-admission.js';
import type { createGitHubAppClient } from '../../github/app-client.js';
import type { installationTokenProvider } from '../../github/app-token.js';
import type { SecretDiagnostic, SecretStore } from '../../secrets/secret-store.js';
import type { planReaderOf } from '../../orgs.js';

/** What every area's per-org store builder is handed: one org's pool binding and the process-wide inputs. */
export interface OrgStoreContext {
    sql: Sql;
    orgId: string;
    ready: Promise<unknown>;
    config: AppConfig;
    secrets: SecretStore;
    secretLog: (diagnostic: SecretDiagnostic) => void;
    tokens: ReturnType<typeof installationTokenProvider> | undefined;
    client: ReturnType<typeof createGitHubAppClient> | undefined;
    planReader: ReturnType<typeof planReaderOf>;
    claimMetrics: ClaimObserver | undefined;
    orgKey: string | undefined;
}

/** The object-store inputs of the artifact, attachment, skill and export builders. */
export type OrgObjectContext = Pick<OrgStoreContext, 'sql' | 'orgId' | 'ready' | 'config'> & {
    backend: ArtifactBackend | undefined;
};
