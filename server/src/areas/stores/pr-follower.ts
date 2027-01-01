import { createPrFollower } from '../../pr-follower.js';
import { createReadPause } from '../../pr-reader.js';
import type { JobStore } from '../../db/jobs/job-store-types.js';
import type { OrgStoreContext } from './context.js';

/**
 * The PR follower (docs/pr-follower.md): the periodic read behind the webhook-only merge close, so a lost
 * delivery never strands a merged thread. It reads the org's installation and records
 * merges through the job store; offline there is no client, so it reads nothing.
 */
export const prFollowerStores = ({ sql, orgId, ready, client }: OrgStoreContext, { jobs }: { jobs: JobStore }) => {
    const recordMerge = (...merge: Parameters<JobStore['closeMergedPr']>) => jobs.closeMergedPr(...merge);
    const prFollower = createPrFollower({
        sql,
        orgId,
        ready,
        reader: client,
        pause: createReadPause(),
        recordMerge,
    });
    return { prFollower };
};
