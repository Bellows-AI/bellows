import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../src/app.js';
import { createBaseApp, type BaseAppDeps } from '../src/app-base.js';
import { registerAuthArea } from '../src/areas/auth.js';
import { registerBatchesArea } from '../src/areas/batches.js';
import { registerCommerceArea } from '../src/areas/commerce.js';
import { registerConnectionsArea } from '../src/areas/connections.js';
import { registerEnvArea } from '../src/areas/env.js';
import { registerOrgExecutorsArea, registerWorkspaceArea } from '../src/areas/executors.js';
import { registerJobsArea } from '../src/areas/jobs.js';
import { registerModelSetupArea } from '../src/areas/model-setup.js';
import { registerOperatorArea } from '../src/areas/operator.js';
import { registerRunnerCredentialsArea } from '../src/areas/runner-credentials.js';
import { registerSkillsArea } from '../src/areas/skills.js';
import { registerStatsArea } from '../src/areas/stats.js';
import { registerTasksArea } from '../src/areas/tasks.js';
import { registerWorkflowsArea } from '../src/areas/workflows.js';
import { readVersion } from '../src/version.js';

/**
 * The base app plus the settings and integration areas a route test names, one builder per area: what those suites
 * build instead of the whole `buildApp`, so each loads only its own area's modules. Every builder starts from
 * `createBaseApp`, the stack `buildApp` itself starts from, and registers the area exactly as `app.ts` does.
 */
type AreaDeps<K extends keyof AppDeps> = BaseAppDeps & Pick<AppDeps, K>;

export async function buildTasksApp(deps: AreaDeps<'orgs'>): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerTasksArea(app, deps);
    return app;
}

export async function buildWorkflowsApp(deps: AreaDeps<'orgs'>): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerWorkflowsArea(app, deps);
    return app;
}

export async function buildBatchesApp(deps: AreaDeps<'orgs'>): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerBatchesArea(app, deps);
    return app;
}

export async function buildEnvApp(deps: AreaDeps<'orgs'>): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerEnvArea(app, deps);
    return app;
}

export async function buildConnectionsApp(
    deps: AreaDeps<'orgs' | 'integrations' | 'destroyRevokedSecret'>
): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerConnectionsArea(app, deps);
    return app;
}

export async function buildRunnerCredentialsApp(
    deps: AreaDeps<
        | 'orgs'
        | 'attemptOfLease'
        | 'pairMatches'
        | 'operationReceipts'
        | 'agentTitle'
        | 'connectionListing'
        | 'integrations'
        | 'githubMint'
        | 'githubRevoke'
    >
): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerRunnerCredentialsArea(app, deps);
    return app;
}

export async function buildCommerceApp(deps: AreaDeps<'orgs' | 'commercePlanWriter'>): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerCommerceArea(app, deps);
    return app;
}

export async function buildModelSetupApp(deps: AreaDeps<'orgs' | 'providerKeys'>): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerModelSetupArea(app, { ...deps, now: deps.now ?? Date.now });
    return app;
}

/** The organization executor routes beside the personal ones: a promotion moves a row between the two scopes. */
export async function buildExecutorsApp(deps: AreaDeps<'orgs'>): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerWorkspaceArea(app, deps);
    await registerOrgExecutorsArea(app, deps);
    return app;
}

/** The executor routes with the jobs area, which the lifecycle suite's task starts read. */
export async function buildExecutorLifecycleApp(deps: AreaDeps<'orgs'>): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerJobsArea(app, deps);
    await registerWorkspaceArea(app, deps);
    await registerOrgExecutorsArea(app, deps);
    return app;
}

/** The connections routes with the tasks area, whose create takes the connection ids. */
export async function buildConnectionTasksApp(
    deps: AreaDeps<'orgs' | 'integrations' | 'destroyRevokedSecret'>
): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerConnectionsArea(app, deps);
    await registerTasksArea(app, deps);
    await registerJobsArea(app, deps);
    return app;
}

/** The model-setup routes with the auth area, whose `/api/auth/me` reports the platform model. */
export async function buildModelSetupAuthApp(
    deps: AreaDeps<'orgs' | 'providerKeys' | 'identity' | 'appSlug' | 'installationListing'>
): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerAuthArea(app, deps);
    await registerModelSetupArea(app, { ...deps, now: deps.now ?? Date.now });
    return app;
}

export async function buildAuthApp(
    deps: AreaDeps<'orgs' | 'identity' | 'appSlug' | 'installationListing'>
): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerAuthArea(app, deps);
    return app;
}

/** The members, tokens and onboarding routes: the operator area beside the auth area it reads. */
export async function buildMembersApp(deps: AreaDeps<'orgs' | 'githubRoster'>): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerAuthArea(app, deps);
    await registerOperatorArea(app, deps);
    return app;
}

export async function buildSkillsApp(deps: AreaDeps<'orgs'> & { version?: string }): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerSkillsArea(app, { orgs: deps.orgs, version: deps.version ?? readVersion() });
    return app;
}

export async function buildStatsApp(deps: AreaDeps<'orgs' | 'store'>): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerStatsArea(app, { ...deps, now: deps.now ?? Date.now });
    return app;
}
