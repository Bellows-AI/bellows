import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyReply } from 'fastify';
import { bad } from '../helpers.js';
import { parseConnectionIds } from '../../connection-ids.js';
import { validateArtifactsField } from './job-artifact-field.js';
import { validateAttachmentsField } from './job-field-validation.js';

/**
 * What a create or follow-up references by id: the `connections`, the uploaded `attachments` and the published `artifacts`. Both are only
 * shape-checked here; whose they are is the store's. Null once the 400 has landed on `reply`.
 */
export function taskRefsOf(
    reply: FastifyReply,
    fields: { connections?: unknown; attachments?: unknown; artifacts?: unknown }
): { connectionIds: string[]; attachmentIds: string[]; artifactIds: string[] } | null {
    const connectionIds = parseConnectionIds(fields.connections);
    if (typeof connectionIds === 'string') {
        bad(reply, ERROR_CODES.BAD_CONNECTION, connectionIds);
        return null;
    }
    const attachments = validateAttachmentsField(fields.attachments);
    if (!attachments.ok) {
        bad(reply, ERROR_CODES.BAD_ATTACHMENT, attachments.message);
        return null;
    }
    const artifacts = validateArtifactsField(fields.artifacts);
    if (!artifacts.ok) {
        bad(reply, ERROR_CODES.BAD_ARTIFACT_VERSION, artifacts.message);
        return null;
    }
    return { connectionIds, attachmentIds: attachments.value, artifactIds: artifacts.value };
}
