import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { artifactVersionRoutes } from '../routes/jobs/artifact-versions.js';
import { attachmentRoutes } from '../routes/attachments.js';
import { registerTitleRoute } from '../routes/jobs/job-handlers-title.js';
import { preflightRoutes } from '../routes/jobs/job-preflight.js';
import { jobRoutes } from '../routes/jobs/jobs.js';
import { replayRoutes } from '../routes/jobs/replays.js';
import { pullRequestPublishRoutes } from '../routes/jobs/pull-request-publish.js';
import { requestResultRoutes } from '../routes/jobs/request-results.js';
import { taskWaitRoutes } from '../routes/jobs/task-waits.js';

/**
 * The board and the routes that hang off a job: the job routes, the title write, the preflight, the attachment
 * uploads and the published artifact versions. Per-org runtimes, the routes answering 503 for an org the registry has no store for.
 */
export async function registerJobsArea(
    app: FastifyInstance,
    {
        config,
        orgs,
        metrics,
        attachmentMaxInFlight,
        uploadCapabilities,
        gitIdentity,
    }: Pick<AppDeps, 'config' | 'orgs' | 'metrics' | 'attachmentMaxInFlight' | 'uploadCapabilities' | 'gitIdentity'>
): Promise<void> {
    await app.register(
        jobRoutes({
            orgs,
            ...(metrics ? { claimPoll: metrics.claimPoll } : {}),
            ...(gitIdentity ? { gitIdentity } : {}),
        })
    );
    registerTitleRoute(app, orgs);
    await app.register(replayRoutes(orgs));
    await app.register(artifactVersionRoutes({ orgs }));
    await app.register(requestResultRoutes({ orgs }));
    await app.register(pullRequestPublishRoutes({ orgs }));
    await app.register(taskWaitRoutes({ orgs }));
    await app.register(preflightRoutes(orgs));
    await app.register(
        attachmentRoutes({
            orgs,
            maxInFlight: attachmentMaxInFlight,
            uploads: uploadCapabilities,
            requireBinding: config.auth.mode !== 'none',
            origin: config.mcp.enabled ? new URL(config.mcp.resource).origin : null,
        })
    );
}
