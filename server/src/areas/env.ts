import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { envRoutes } from '../routes/env.js';

export async function registerEnvArea(
    app: FastifyInstance,
    { config, orgs }: Pick<AppDeps, 'config' | 'orgs'>
): Promise<void> {
    await app.register(envRoutes({ config, orgs }));
}
