import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { batchRoutes } from '../routes/batches/batches.js';

/** Batch plans (059): like the other per-org routes, 503 for an org whose runtime carries no batch store. */
export async function registerBatchesArea(
    app: FastifyInstance,
    { config, orgs }: Pick<AppDeps, 'config' | 'orgs'>
): Promise<void> {
    await app.register(batchRoutes({ orgs, enabled: config.batches.enabled }));
}
