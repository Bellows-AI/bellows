import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { taskRoutes } from '../routes/tasks.js';

export async function registerTasksArea(app: FastifyInstance, { orgs }: Pick<AppDeps, 'orgs'>): Promise<void> {
    await app.register(taskRoutes({ orgs }));
}
