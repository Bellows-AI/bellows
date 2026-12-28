import { createPrFollower } from '../../pr-follower.js';
import { createReadPause } from '../../pr-reader.js';
import type { JobStore } from '../../db/jobs/job-store-types.js';
import type { PrLifecycleStore } from '../../db/pr-lifecycle-store.js';
import type { OrgStoreContext } from './context.js';

/**
 * The PR follower (docs/workflows.md): the periodic read behind the webhook-only paths, so a lost
 * delivery never strands a wait or a merged thread. It reads the org's installation and records
 * merges through the job store; offline there is no client, so it reads nothing.
 */
export const prFollowerStores = (
    { sql, orgId, ready, client }: OrgStoreContext,
    { jobs, prs }: { jobs: JobStore; prs: PrLifecycleStore }
) => {
    const recordMerge = (...merge: Parameters<JobStore['closeMergedPr']>) => jobs.closeMergedPr(...merge);
    const prFollower = createPrFollower({
        sql,
        orgId,
        ready,
        reader: client,
        prs,
        pause: createReadPause(),
        recordMerge,
    });
    return { prFollower };
};
