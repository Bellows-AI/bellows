import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * The JSON media type and the header that carries it. Copied from core/src/http.ts rather than
 * imported, for the same reason as ./executors.ts.
 */
export const JSON_CONTENT_TYPE = 'application/json';

export const CONTENT_TYPE_HEADER = 'content-type';

/** The raw-bytes media type an artifact chunk travels as. */
export const OCTET_STREAM_CONTENT_TYPE = 'application/octet-stream';

/**
 * The error codes the board's answer bodies carry that the driver branches on, where one status
 * means two things (a 409 is a lost lease or a refusal; a 404 a removed thread or an unknown key).
 * Copied from core/src/error-codes/, for the same reason.
 */
export const LEASE_LOST_CODE = 'LEASE_LOST';
export const NOT_FOUND_CODE = 'NOT_FOUND';
/** The artifact publish route's codes (`POST /api/jobs/:id/artifact-versions`): one status and code per cause. */
export const ARTIFACT_PUBLISH_STOPPING_CODE = 'ARTIFACT_PUBLISH_STOPPING';
export const BAD_ARTIFACT_VERSION_CODE = 'BAD_ARTIFACT_VERSION';
export const ARTIFACT_VERSION_NOT_AUTHORIZED_CODE = 'ARTIFACT_VERSION_NOT_AUTHORIZED';
export const ARTIFACT_VERSION_TOO_LARGE_CODE = 'ARTIFACT_VERSION_TOO_LARGE';
export const ARTIFACT_VERSION_NOT_PUBLISHABLE_CODE = 'ARTIFACT_VERSION_NOT_PUBLISHABLE';
/** The organization's plan refuses the publish (its storage is full): a 429, with the text still the agent's to keep. */
export const PLAN_LIMIT_CODE = 'PLAN_LIMIT';
/** The result submission route's codes (`POST /api/jobs/:id/result`); an unreadable artifact answers with `ARTIFACT_VERSION_NOT_AUTHORIZED`. */
export const BAD_RESULT_CODE = 'BAD_RESULT';
export const RESULT_TOO_LARGE_CODE = 'RESULT_TOO_LARGE';
export const RESULT_NOT_SUBMITTABLE_CODE = 'RESULT_NOT_SUBMITTABLE';
export const RESULT_SUBMIT_STOPPING_CODE = 'RESULT_SUBMIT_STOPPING';
/** A body the board will never take. */
export const BAD_BODY_CODE = 'BAD_BODY';
/** A settle under a lease whose attempt staged a different conclusion. */
export const CONCLUSION_CONFLICT_CODE = 'CONCLUSION_CONFLICT';

/** What the kubernetes API requires of a PATCH body that is a JSON merge patch. */
export const MERGE_PATCH_CONTENT_TYPE = 'application/merge-patch+json';
/** Kubernetes' strategic merge patch: list entries merged by their key (a container by its name). */
export const STRATEGIC_MERGE_PATCH_CONTENT_TYPE = 'application/strategic-merge-patch+json';

/** Writes one JSON answer. */
export const respondJson = (reply: ServerResponse, status: number, body: unknown): void => {
    reply.statusCode = status;
    reply.setHeader(CONTENT_TYPE_HEADER, JSON_CONTENT_TYPE);
    reply.end(JSON.stringify(body));
};

/** The request body as bytes, or null when it outgrew `limit` bytes — declared or streamed. */
export const readBodyBytes = async (request: IncomingMessage, limit: number): Promise<Buffer | null> => {
    const declared = Number(request.headers['content-length'] ?? '0');
    if (Number.isFinite(declared) && declared > limit) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
        total += (chunk as Buffer).length;
        if (total > limit) return null;
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
};

/** The request body as text, or null when it outgrew `limit` bytes — declared or streamed. */
export const readBody = async (request: IncomingMessage, limit: number): Promise<string | null> =>
    (await readBodyBytes(request, limit))?.toString('utf8') ?? null;
