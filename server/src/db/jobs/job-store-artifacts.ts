import {
    type ArtifactRead,
    type ArtifactReader,
    artifactContentOf,
    publishArtifactVersion,
    type PublishInput,
    readArtifactVersion,
} from '../artifact-version-store.js';
import type { ArtifactVersionMeta } from '@factory-ai/core/contract';
import type { TaskClaim } from './caller-claim.js';
import type { JobStoreContext } from './job-store-context.js';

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
                producerJobId: claim.jobId,
                producerClaimSeq: claim.claimSeq,
                claim,
            });
        },
    };
}
