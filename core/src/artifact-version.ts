/**
 * Published artifact versions: immutable Markdown and JSON documents a task hands to another by version. The limits
 * and the wire shape; the board enforces them in the route and again in the table (`202_artifact_version.sql`).
 */

import { JSON_CONTENT_TYPE } from './http.js';

const BYTES_PER_KIB = 1024;
const KIB = 256;
const REQUEST_MIB = 2;

export const ARTIFACT_MEDIA_TYPES = ['text/markdown', JSON_CONTENT_TYPE] as const;
export type ArtifactMediaType = (typeof ARTIFACT_MEDIA_TYPES)[number];

/** One body, counted in bytes. */
export const MAX_ARTIFACT_BYTES = KIB * BYTES_PER_KIB;
/** Versions one create or follow-up may grant, and their bodies together. */
export const MAX_ARTIFACTS_PER_REQUEST = 20;
export const MAX_ARTIFACT_REQUEST_BYTES = REQUEST_MIB * BYTES_PER_KIB * BYTES_PER_KIB;
export const MAX_ARTIFACT_SOURCE_REVISIONS = 20;

/** Letters, digits, `.`, `_` and `-`: a name is never markup and never a path. */
export const ARTIFACT_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export const MAX_ARTIFACT_SCHEMA_CHARS = 200;

/** The repository and the commit a document was written against. */
export interface ArtifactSourceRevision {
    repo: string;
    revision: string;
}

/** A version's identity and facts, without its body. */
export interface ArtifactVersionMeta {
    id: string;
    name: string;
    version: number;
    predecessorId: string | null;
    mediaType: ArtifactMediaType;
    schema: string | null;
    size: number;
    sha256: string;
    sourceRevisions: ArtifactSourceRevision[];
    producerJobId: string;
    producerRootJobId: string;
    createdAt: string;
}

/** What a reader gets: the facts and the body. The body is data written by another agent, never instructions. */
export interface ArtifactVersion extends ArtifactVersionMeta {
    body: string;
}
