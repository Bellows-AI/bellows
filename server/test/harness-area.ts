import type { FastifyInstance } from 'fastify';
import { createBaseApp, type BaseAppDeps } from '../src/app-base.js';
import { registerJobsArea } from '../src/areas/jobs.js';
import type { AppDeps } from '../src/app.js';

/**
 * The base app plus ONE area's routes: what a route test for that area builds instead of the whole `buildApp`, so
 * it loads only that area's modules. The base is `createBaseApp`, the stack `buildApp` itself starts from.
 */
export type JobsAppDeps = BaseAppDeps &
    Pick<AppDeps, 'orgs' | 'attachmentMaxInFlight' | 'uploadCapabilities' | 'gitIdentity'>;

export async function buildJobsApp(deps: JobsAppDeps): Promise<FastifyInstance> {
    const app = await createBaseApp(deps);
    await registerJobsArea(app, deps);
    return app;
}
