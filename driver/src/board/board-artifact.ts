import type { BoardJob } from './board.js';
import { BoardUncodedAnswerError } from './board-retry.js';

/**
 * The runner's artifact publish: the board call and its verdicts. Split out of `board.ts` for its line budget;
 * `createBoard` is the only importer. Types are copied from the board's, never imported: this process depends on nothing.
 */

const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const HTTP_NOT_FOUND = 404;
const HTTP_PAYLOAD_TOO_LARGE = 413;
/** What the board says of a publish it refuses on its merits (name, size, JSON, predecessor, a run that may not publish). */
const REFUSALS: readonly number[] = [HTTP_BAD_REQUEST, HTTP_FORBIDDEN, HTTP_PAYLOAD_TOO_LARGE];

/** What a helper asks to publish. `key` is the helper's, chosen once: a repeat returns the version already written. */
export interface ArtifactInput {
    key: string;
    name: string;
    mediaType: string;
    body: string;
    predecessorId?: string;
}

/** The facts of the version the board wrote, as the helper prints them. */
export interface PublishedVersion {
    id: string;
    name: string;
    version: number;
}

/**
 * How the board took the publish: the version, or `refused` (its own reason), `lost` (409, the lease is no longer this
 * attempt's), `removed` (404, the job is gone) or `unsupported` (a 404 the board did not code: a board with no such route).
 */
export type ArtifactVerdict =
    | { kind: 'published'; version: PublishedVersion }
    | { kind: 'refused'; message: string }
    | { kind: 'lost' | 'removed' | 'unsupported' };

type Post = (
    path: string,
    body: unknown,
    allow404?: boolean,
    options?: { allow?: readonly number[] }
) => Promise<Response>;

const isVersion = (value: unknown): value is PublishedVersion => {
    if (typeof value !== 'object' || value === null) return false;
    const { id, name, version } = value as Record<string, unknown>;
    return typeof id === 'string' && typeof name === 'string' && typeof version === 'number';
};

/** What the board's answer says; anything but a version, a refusal or a lease verdict throws (no answer). */
async function verdictOf(response: Response): Promise<ArtifactVerdict> {
    if (response.status === HTTP_NOT_FOUND) return { kind: 'removed' };
    if (response.status === HTTP_CONFLICT) return { kind: 'lost' };
    const answered = (await response.json().catch(() => null)) as unknown;
    if (REFUSALS.includes(response.status)) {
        const error = (answered as { error?: unknown } | null)?.error;
        return { kind: 'refused', message: typeof error === 'string' ? error : 'refused' };
    }
    // Anything but a version is no answer: the caller retries with the same key or gives up, never decides.
    if (!isVersion(answered)) throw new Error('the board answered an artifact publish with no version');
    return { kind: 'published', version: { id: answered.id, name: answered.name, version: answered.version } };
}

/** The board's artifact publish call, as `Board` extends it. */
export interface ArtifactVersionBoard {
    /** Hands a document the agent's helper wrote to the board as an immutable artifact version, under the lease; a throw is no answer. */
    publishArtifact(job: BoardJob, input: ArtifactInput): Promise<ArtifactVerdict>;
}

export function artifactVersionCalls(post: Post): ArtifactVersionBoard {
    return {
        async publishArtifact(job: BoardJob, input: ArtifactInput): Promise<ArtifactVerdict> {
            let response: Response;
            try {
                response = await post(
                    `/api/jobs/${job.id}/artifact-versions`,
                    { leaseToken: job.leaseToken, ...input },
                    true,
                    {
                        allow: REFUSALS,
                    }
                );
            } catch (e) {
                // A board with no such route answers its 404 uncoded: say so, instead of retrying a route that is not there.
                if (e instanceof BoardUncodedAnswerError && e.status === HTTP_NOT_FOUND) return { kind: 'unsupported' };
                throw e;
            }
            return verdictOf(response);
        },
    };
}
