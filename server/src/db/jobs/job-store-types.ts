/**
 * `JobStore`: the intersection of the per-concern interfaces that live beside their implementations. The record,
 * claim, result and context types sit in the `job-store-*` module of their concern; `job-store.ts`'s header maps them.
 */

import type { ArchiveBelowStore, JobActionStore, StopBelowStore } from './job-store-action-types.js';
import type { JobArtifactStore } from './job-store-artifacts.js';
import type { JobAdmissionStore } from './job-store-admission.js';
import type { JobClaimStore } from './job-store-claim.js';
import type { JobConclusionStore } from './job-store-conclusions.js';
import type { JobMergeStore } from './job-store-merge.js';
import type { JobQuestionStore } from './job-store-questions.js';
import type { JobReadStore } from './job-store-reads.js';
import type { JobReclaimStore } from './job-store-reclaims.js';
import type { JobReplayReadStore, JobReplayVerdictStore } from './job-store-replay-reads.js';
import type { JobReplayStore } from './job-store-replays.js';
import type { JobResultStore } from './job-store-results.js';
import type { JobWaitStore } from './job-store-waits.js';
import type { JobReviewStore } from './job-store-reviews.js';
import type { AgentInvokeStore } from './job-store-agent-invoke.js';
import type { AgentThreadStore } from './job-store-agent-thread.js';
import type { JobTitleStore } from './job-store-title.js';
import type { JobWorkerStore } from './job-store-worker.js';
import type { PhaseCheckpointStore } from './job-store-phase-checkpoints.js';
import type { StartRevisionStore } from './job-store-start-revision.js';
import type { SourceStore } from './job-store-source.js';
import type { SubtaskStore } from './job-store-subtasks.js';
import type { GateRunStore } from './job-store-gate-runs.js';
import type { PrOperationStore } from './job-store-pr-operations.js';
import type { TranscriptToolStore } from './job-store-transcript-tools.js';

/** Every board and worker operation: one interface per concern, each beside the file that implements it. */
export type JobStore = AgentInvokeStore &
    AgentThreadStore &
    JobActionStore &
    ArchiveBelowStore &
    StopBelowStore &
    JobAdmissionStore &
    JobArtifactStore &
    JobClaimStore &
    JobConclusionStore &
    JobMergeStore &
    JobQuestionStore &
    JobReadStore &
    JobReclaimStore &
    JobReplayReadStore &
    JobReplayVerdictStore &
    JobReplayStore &
    JobResultStore &
    JobWaitStore &
    JobReviewStore &
    JobTitleStore &
    JobWorkerStore &
    PhaseCheckpointStore &
    StartRevisionStore &
    SubtaskStore &
    SourceStore &
    GateRunStore &
    PrOperationStore &
    TranscriptToolStore;
