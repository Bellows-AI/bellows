import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { healthRoutes } from '../routes/health.js';
import { versionRoutes } from '../routes/version.js';

/** Liveness and readiness, and the version the board serves. */
export async function registerMiscArea(
    app: FastifyInstance,
    { ready, version }: Pick<AppDeps, 'ready'> & { version: string }
): Promise<void> {
    await app.register(healthRoutes(ready));
    await app.register(versionRoutes(version));
}
