import { createBatchMerger } from '../../batch-merger.js';
import { createBatchPrObserver, createReadPause } from '../../batch-pr-observer.js';
import { createBatchStore } from '../../db/batches/batch-store.js';
import type { JobStore } from '../../db/jobs/job-store-types.js';
import type { PrLifecycleStore } from '../../db/pr-lifecycle-store.js';
import { createPrFollower } from '../../pr-follower.js';
import type { OrgStoreContext } from './context.js';

/**
 * Batches (059, 060) and the readers of the PRs they and single tasks open: dispatch creates task roots in the job
 * table, settles a cancelled batch through the job store's own stop and closes an ended batch's threads through its
 * Done. The attempt record names the target's head commit, resolved from the installation when there is one.
 */
export const batchStores = (
    { sql, orgId, ready, config, tokens, client }: OrgStoreContext,
    { jobs, prs }: { jobs: JobStore; prs: PrLifecycleStore }
) => {
    const batches = createBatchStore({
        sql,
        orgId,
        ready,
        stop: (id, by) => jobs.stop(id, by),
        close: (id, by) => jobs.markDone(id, by),
        telemetrySource: config.telemetrySource,
        githubApp: tokens !== undefined,
        deploymentMode: config.deploymentMode,
        planDefaults: config.planDefaults,
        ...(client ? { revisionOf: (repo: string, branch: string) => client.readBranchHead(repo, branch) } : {}),
    });
    const recordMerge = (...merge: Parameters<JobStore['closeMergedPr']>) => jobs.closeMergedPr(...merge);
    // The PR observer (063): reads the org's installation, records merges through the job store and
    // lets the gate judge them. Offline there is no client, so it only keeps rows and hints.
    // One rate-limit pause for both readers of this installation.
    const pause = createReadPause();
    const batchObserver = createBatchPrObserver({
        sql,
        orgId,
        ready,
        reader: client,
        pause,
        recordMerge,
        reconcile: (batchId) => batches.reconcile(batchId),
    });
    // The PR follower (docs/workflows.md): the periodic read behind the webhook-only paths, so a lost
    // delivery never strands a wait or a merged thread. Same reader, same pause as the observer.
    const prFollower = createPrFollower({ sql, orgId, ready, reader: client, prs, pause, recordMerge });
    // The merger (064): needs the installation to merge through; offline the board cannot merge and
    // refuses an automerge plan at start.
    const batchMerger = client
        ? createBatchMerger({
              sql,
              orgId,
              ready,
              client,
              recordMerge,
              reconcile: (batchId) => batches.reconcile(batchId),
          })
        : undefined;
    return { batches, batchObserver, prFollower, batchMerger };
};
