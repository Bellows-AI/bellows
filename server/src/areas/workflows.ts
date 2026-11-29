import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { workflowRoutes } from '../routes/workflows.js';

export async function registerWorkflowsArea(app: FastifyInstance, { orgs }: Pick<AppDeps, 'orgs'>): Promise<void> {
    await app.register(workflowRoutes({ orgs }));
}
