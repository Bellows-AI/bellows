import type { BoardJob } from '../board/board.js';
import type { DriverConfig } from '../config.js';
import { JOB_LABEL } from '../labels.js';
import { describeError } from '../log.js';
import { claimMarkArgs } from './docker-group.js';
import {
    attemptExec,
    CONTAINER_ID,
    DOCKER_NAME,
    type ExecDocker,
    LEASE_FORMAT,
    listEarlierAttemptsOrThrow,
    removeEachTolerantly,
} from './docker-runner-support.js';

interface FenceDeps {
    execDocker: ExecDocker;
    config: DriverConfig;
    /** Each adopting lease's adopted earlier lease: its fences keep that group. */
    adopted: Map<BoardJob['leaseToken'], BoardJob['leaseToken']>;
}

/*
 * The re-claim fence — the only JOB-scoped sweep this runner performs, and the one component
 * allowed to be job-scoped: whatever it finds under ANOTHER lease of a LOWER claim sequence is a
 * previous attempt's leftover; one of a higher sequence means this attempt was superseded, and the
 * fence throws before it removes anything beside it (`listEarlierAttemptsOrThrow`); and this attempt's own objects — its group, the services the loop started
 * before run() — are spared by the lease label. Names are attempt-scoped, so no name can find a
 * previous attempt's leftovers — the `factory.job` label is the one identifier every attempt of
 * the job shares, and the sweep is by label: every leftover container (runners, groups and
 * services alike), then every leftover volume. This claim exists only because those earlier attempts'
 * leases are gone, so removing them delivers the same verdict their heartbeats would have, had
 * the driver survived to receive it — and the alternative to leaving a live leftover runner
 * running is two writers on one checkout, which is the thing actually worth preventing.
 *
 * It runs TWICE per attempt by design: once in syncCheckout — the loop calls the sync before
 * run(), and the sync is the first writer on the task worktree, so the previous attempt's runner
 * must be off the daemon before the worktree script starts, not only before the runner does — and
 * once in run(), which keeps its own call so the guarantee never depends on the loop's ordering.
 * The sweep is idempotent; removing twice what was removed once removes nothing.
 *
 * Failures PROPAGATE, and for one reason: a swallowed daemon refusal would be indistinguishable
 * from "nothing left", and the sync would start while the leftover runner still writes the
 * worktree. A refusal here is INFRASTRUCTURE — syncCheckout lets it throw (the loop leaves the
 * job to its lease), and run()'s own call propagates the same way — never the command's verdict.
 * The one tolerated shape is docker's already-gone answer on a removal: a container exiting
 * between the ps and its rm is the fence succeeding, not failing.
 */
export async function dockerReclaimFence(deps: FenceDeps, job: BoardJob, signal: AbortSignal): Promise<void> {
    // An adoption's fence stops at its attempt's stand-down: no call of it is made after.
    const execDocker = attemptExec(deps.execDocker, signal);
    // Recorded before the lists: two fences of one job cannot both miss each other's claim. The daemon has
    // no conditional remove, so a stated limit stays: an attempt stalled between its lists and its removals
    // can still take a group a newer claim adopted meanwhile. That claim then loses its supervisor, an
    // infrastructure loss the next claim recovers from.
    await execDocker(claimMarkArgs(deps.config, job)).catch((e: unknown) => {
        throw new Error(`the re-claim fence could not record the claim of job ${job.id}: ${describeError(e)}`);
    });
    // The run this attempt adopted is kept, as kubernetes keeps its Job, for a later claim.
    const kept = { leaseToken: job.leaseToken, claimSeq: job.claimSeq, spared: deps.adopted.get(job.leaseToken) };
    const containerIds = await listEarlierAttemptsOrThrow(
        execDocker,
        ['ps', '-a', '--filter', `label=${JOB_LABEL}=${job.id}`, '--format', LEASE_FORMAT('ID')],
        `the re-claim fence could not list the leftover containers of job ${job.id}`,
        { ...kept, grammar: CONTAINER_ID }
    );
    // The supervisor's mailboxes of those attempts: transient control — a Stop, an answer, a
    // heartbeat — never finished work, which lives on the task volume. Listed before anything is
    // removed: a newer claim that took a group over live shows only on its marker volume.
    const staleVolumes = await listEarlierAttemptsOrThrow(
        execDocker,
        ['volume', 'ls', '--filter', `label=${JOB_LABEL}=${job.id}`, '--format', LEASE_FORMAT('Name')],
        `the re-claim fence could not list the leftover control volumes of job ${job.id}`,
        { ...kept, grammar: DOCKER_NAME }
    );
    // The containers before the volumes they mount: docker refuses to remove a volume in use.
    await removeEachTolerantly(
        execDocker,
        containerIds,
        (id) => ['rm', '-f', id],
        (id) => `the re-claim fence could not remove the leftover container ${id} of job ${job.id}`
    );
    await removeEachTolerantly(
        execDocker,
        staleVolumes,
        (name) => ['volume', 'rm', '-f', name],
        (name) => `the re-claim fence could not remove the leftover control volume ${name} of job ${job.id}`
    );
}
