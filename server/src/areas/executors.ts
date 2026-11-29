import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import type { AppConfig } from '../config.js';
import type { OrgRegistry } from '../orgs.js';
import { orgExecutorRoutes } from '../routes/org-executors.js';
import { workspaceRoutes } from '../routes/workspace.js';

/** What the personal and the organization executor routes share: the deployment mode, its exempt orgs and the runner classes. */
const executorRouteDeps = (config: AppConfig, orgs: OrgRegistry) => ({
    orgs,
    deploymentMode: config.deploymentMode,
    cloudSubscriptionOrgIds: config.cloudSubscriptionOrgIds,
    runnerClasses: config.runnerClasses,
});

/** The personal workspace: executor profiles, the agent default and the task volumes. */
export async function registerWorkspaceArea(
    app: FastifyInstance,
    { config, orgs }: Pick<AppDeps, 'config' | 'orgs'>
): Promise<void> {
    await app.register(workspaceRoutes(executorRouteDeps(config, orgs)));
}

/**
 * Organization-scoped executor profiles (issue 391): the admins' CRUD beside the personal routes, the same
 * org-resolution the workflow routes make.
 */
export async function registerOrgExecutorsArea(
    app: FastifyInstance,
    { config, orgs }: Pick<AppDeps, 'config' | 'orgs'>
): Promise<void> {
    await app.register(orgExecutorRoutes(executorRouteDeps(config, orgs)));
}
