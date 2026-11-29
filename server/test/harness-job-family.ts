import type { FastifyInstance } from 'fastify';
import { createBaseApp, type BaseAppDeps } from '../src/app-base.js';
import type { AppDeps } from '../src/app.js';
import { registerWorkspaceArea } from '../src/areas/executors.js';
import { registerJobsArea } from '../src/areas/jobs.js';
import { registerRunnerCredentialsArea } from '../src/areas/runner-credentials.js';
import { ingestRoutes } from '../src/routes/ingest.js';

/**
 * The base app plus the job family: the jobs area, the runner-credential routes (operation receipts, the agent's
 * own title), the workspace routes (the agent default) and the OTLP ingest. What the job-family route suites build instead of the whole `buildApp`.
 */
export type JobFamilyAppDeps = BaseAppDeps &
    Pick<
        AppDeps,
        | 'orgs'
        | 'store'
        | 'attachmentMaxInFlight'
        | 'uploadCapabilities'
        | 'attemptOfLease'
        | 'pairMatches'
        | 'operationReceipts'
        | 'agentTitle'
        | 'connectionListing'
        | 'integrations'
        | 'githubMint'
        | 'githubRevoke'
    >;

export async function buildJobFamilyApp(deps: JobFamilyAppDeps): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerJobsArea(app, deps);
    await registerRunnerCredentialsArea(app, deps);
    await registerWorkspaceArea(app, deps);
    if (deps.store) await app.register(ingestRoutes(deps.store, deps.orgs));
    return app;
}
