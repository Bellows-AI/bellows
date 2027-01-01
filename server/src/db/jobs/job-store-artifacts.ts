import {
    type ArtifactRead,
    type ArtifactReader,
    artifactContentOf,
    publishArtifactVersion,
    type PublishInput,
    readArtifactVersion,
} from '../artifact-version-store.js';
import type { ArtifactVersionMeta } from '@factory-ai/core/contract';
import { CallerClaimError, type TaskClaim } from './caller-claim.js';
import type { JobStoreContext } from './job-store-context.js';
import { coveredRun } from './task-stop-fence.js';

/** The published artifact versions (202) a board reads: by id for a reader, and by id for the worker content route. */
export interface JobArtifactStore {
    /**
     * One published artifact version by id, for a person (any version of the organization) or a task's thread (one made
     * in its thread or below, or granted to it). `missing` for an id of another organization or none, `forbidden` for
     * one the reader may not read; judged before the body is read. A read that fails throws.
     */
    artifactVersion(id: string, reader: ArtifactReader): Promise<ArtifactRead>;

    /** A version's body and digest, for the worker content route once the claim's set listed it; null when `id` is no version. */
    artifactContent(id: string): Promise<{ body: string; sha256: string } | null>;

    /**
     * Publishes one version from the run `claim` names, which the transaction holds live (`CallerClaimError` when it is not).
     * `ArtifactRefusedError` names what was wrong with the request; nothing was written then.
     */
    publishArtifact(
        input: Omit<PublishInput, 'orgId' | 'producerJobId'> & { claim: TaskClaim }
    ): Promise<ArtifactVersionMeta>;

    /**
     * The same publish for the runner of job `id`, lease-fenced: `lost` when the lease is not the running attempt's, `stopping` when a stop is recorded for the run (the driver must still settle it), `missing` for an unknown job. The claim sequence the lease names is held live by the writing
     * transaction, so a stop or takeover in between is `lost` too. A repeat with the same `publishKey` returns the
     * version the first one wrote. `ArtifactRefusedError` and a retryable `CallerClaimError` are thrown as in `publishArtifact`.
     */
    publishArtifactLeased(
        id: string,
        leaseToken: string,
        input: Omit<PublishInput, 'orgId' | 'producerJobId' | 'producerClaimSeq'>
    ): Promise<LeasedPublishResult>;
}

/** A runner's publish under its lease: the version, or why the lease does not hold. */
export type LeasedPublishResult =
    | { result: 'ok'; version: ArtifactVersionMeta }
    | { result: 'lost' | 'missing' | 'stopping' };

/** What a runner's lease is now: the row's claim when it runs under it, `stopping` once a stop of it or above is recorded. */
export type LeasedRunState = { result: 'held'; claimSeq: number } | { result: 'stopping' | 'lost' | 'missing' };

/** Read before a runner's write under its lease (artifact publish, result submission); the write holds the claim again itself. */
export async function leasedRunState(
    ctx: Pick<JobStoreContext, 'sql' | 'orgId'>,
    id: string,
    leaseToken: string
): Promise<LeasedRunState> {
    const [held] = await ctx.sql<{ claim_seq: string; stopping: boolean }[]>`
        select c.claim_seq, (c.cancel_requested_at is not null or ${coveredRun(ctx.sql, 'c')}) as stopping
        from job c where c.org_id = ${ctx.orgId} and c.id = ${id} and c.status = 'running'
          and c.lease_token = ${leaseToken}
    `;
    if (held) return held.stopping ? { result: 'stopping' } : { result: 'held', claimSeq: Number(held.claim_seq) };
    const [known] = await ctx.sql<{ id: string }[]>`select id from job where org_id = ${ctx.orgId} and id = ${id}`;
    return { result: known ? 'lost' : 'missing' };
}

export function artifactMethods(ctx: JobStoreContext): JobArtifactStore {
    return {
        async artifactVersion(id, reader) {
            return readArtifactVersion(ctx.sql, ctx.orgId, id, reader);
        },

        async artifactContent(id) {
            return artifactContentOf(ctx.sql, ctx.orgId, id);
        },

        async publishArtifact({ claim, ...input }) {
            return publishArtifactVersion(ctx.sql, {
                ...input,
                orgId: ctx.orgId,
                planDefaults: ctx.planDefaults,
                producerJobId: claim.jobId,
                producerClaimSeq: claim.claimSeq,
                claim,
            });
        },

        async publishArtifactLeased(id, leaseToken, input) {
            const stateOf = () => leasedRunState(ctx, id, leaseToken);
            const first = await stateOf();
            if (first.result !== 'held') return { result: first.result };
            const claim = { jobId: id, claimSeq: first.claimSeq };
            try {
                const version = await publishArtifactVersion(ctx.sql, {
                    ...input,
                    orgId: ctx.orgId,
                    planDefaults: ctx.planDefaults,
                    producerJobId: id,
                    producerClaimSeq: claim.claimSeq,
                    claim,
                });
                return { result: 'ok', version };
            } catch (e) {
                if (!(e instanceof CallerClaimError) || e.retryable) throw e;
                // The claim moved or a stop landed between the read and the lock: say which, from a fresh read.
                const now = await stateOf();
                return { result: now.result === 'held' ? 'lost' : now.result };
            }
        },
    };
}
