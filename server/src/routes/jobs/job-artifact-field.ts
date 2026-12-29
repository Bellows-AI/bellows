import { MAX_ARTIFACTS_PER_REQUEST } from '@factory-ai/core/contract';
import { versionIdOf } from '../../db/artifact-version-store.js';
import { UUID } from '../../identifiers.js';

/**
 * The artifact versions a create or follow-up grants (202): absent or null means none, otherwise an array of at most
 * `MAX_ARTIFACTS_PER_REQUEST` distinct version ids. Whether the caller may read them is the store's.
 */
export function validateArtifactsField(raw: unknown): { ok: true; value: string[] } | { ok: false; message: string } {
    if (raw === undefined || raw === null) return { ok: true, value: [] };
    if (!Array.isArray(raw) || !raw.every((id) => typeof id === 'string' && UUID.test(id))) {
        return { ok: false, message: 'artifacts must be an array of artifact version ids' };
    }
    if (raw.length > MAX_ARTIFACTS_PER_REQUEST) {
        return { ok: false, message: `artifacts takes at most ${MAX_ARTIFACTS_PER_REQUEST} ids` };
    }
    // Ids are compared and counted as PostgreSQL answers them: lowercase.
    if (new Set(raw.map(versionIdOf)).size !== raw.length)
        return { ok: false, message: 'artifacts must not repeat an id' };
    return { ok: true, value: (raw as string[]).map(versionIdOf) };
}
