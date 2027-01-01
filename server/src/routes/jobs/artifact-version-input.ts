import type { ArtifactSourceRevision } from '@factory-ai/core/contract';
import { ARTIFACT_PUBLISH_KEY_PATTERN } from '../../db/artifact-version-store.js';
import { UUID } from '../../identifiers.js';

/** What a publish carries once its shape is checked; whether it is valid (name, type, size, JSON) is the store's. */
export interface PublishFields {
    name: string;
    mediaType: string;
    body: string;
    schema?: string | null;
    sourceRevisions?: ArtifactSourceRevision[];
    predecessorId?: string | null;
}

const isText = (value: unknown): value is string => typeof value === 'string';

/** The shape of `POST /api/artifact-versions`' body: the fields, or the message of the first that is wrong. */
export function parsePublishBody(fields: Record<string, unknown>): PublishFields | string {
    const { name, mediaType, body, schema, sourceRevisions, predecessorId } = fields;
    if (!isText(name) || !isText(mediaType) || !isText(body)) return 'name, mediaType and body must be strings';
    if (schema !== undefined && schema !== null && !isText(schema)) return 'schema must be a string';
    if (predecessorId !== undefined && predecessorId !== null && !(isText(predecessorId) && UUID.test(predecessorId))) {
        return 'predecessorId must be an artifact version id';
    }
    if (
        sourceRevisions !== undefined &&
        !(
            Array.isArray(sourceRevisions) &&
            sourceRevisions.every(
                (r: unknown) =>
                    typeof r === 'object' &&
                    r !== null &&
                    isText((r as Record<string, unknown>).repo) &&
                    isText((r as Record<string, unknown>).revision)
            )
        )
    ) {
        return 'sourceRevisions must be a list of { repo, revision }';
    }
    return {
        name,
        mediaType,
        body,
        ...(schema === undefined ? {} : { schema: schema as string | null }),
        ...(sourceRevisions === undefined ? {} : { sourceRevisions: sourceRevisions as ArtifactSourceRevision[] }),
        ...(predecessorId === undefined ? {} : { predecessorId: predecessorId as string | null }),
    };
}

/** A runner's publish: the same fields, and the key that makes a repeat return the version already written. */
export function parseLeasedPublishBody(
    fields: Record<string, unknown>
): (PublishFields & { publishKey: string }) | string {
    const { key } = fields;
    if (!isText(key) || !ARTIFACT_PUBLISH_KEY_PATTERN.test(key)) {
        return 'key must be letters, digits, _ and -, up to 64';
    }
    const parsed = parsePublishBody(fields);
    return typeof parsed === 'string' ? parsed : { ...parsed, publishKey: key };
}
