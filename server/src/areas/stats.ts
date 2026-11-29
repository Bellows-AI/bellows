import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { ingestRoutes } from '../routes/ingest.js';
import { repoRoutes } from '../routes/repos.js';
import { statsRoutes } from '../routes/stats.js';

/** The stats payload, the repo list it measures and the OTLP ingest (which exists only where there is a store). */
export async function registerStatsArea(
    app: FastifyInstance,
    { config, orgs, auth, store, now }: Pick<AppDeps, 'config' | 'orgs' | 'auth' | 'store'> & { now: () => number }
): Promise<void> {
    await app.register(statsRoutes(config, orgs, auth, now));
    await app.register(repoRoutes({ config, orgs }));
    if (store) await app.register(ingestRoutes(store, orgs));
}
