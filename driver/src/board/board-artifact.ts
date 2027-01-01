import type { BoardJob } from './board.js';
import {
    ARTIFACT_PUBLISH_STOPPING_CODE,
    ARTIFACT_VERSION_NOT_AUTHORIZED_CODE,
    ARTIFACT_VERSION_NOT_PUBLISHABLE_CODE,
    ARTIFACT_VERSION_TOO_LARGE_CODE,
    BAD_ARTIFACT_VERSION_CODE,
    BAD_RESULT_CODE,
    LEASE_LOST_CODE,
    NOT_FOUND_CODE,
    PLAN_LIMIT_CODE,
    RESULT_NOT_SUBMITTABLE_CODE,
    RESULT_SUBMIT_STOPPING_CODE,
    RESULT_TOO_LARGE_CODE,
} from '../http.js';
import { BoardHttpError, BoardUncodedAnswerError } from './board-retry.js';

/**
 * The runner's artifact publish: the board call and its verdicts. Split out of `board.ts` for its line budget;
 * `createBoard` is the only importer. Types are copied from the board's, never imported: this process depends on nothing.
 */

const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_UNPROCESSABLE = 422;
const HTTP_LOCKED = 423;
const ERROR_BODY_PREVIEW_LENGTH = 200;

/**
 * A status alone says nothing here: a 403 may be the board refusing the document or the driver's own credential refused,
 * and only the route's code (`../http.ts`) tells them apart. The route answers each cause with a status and code of its own.
 */
const REFUSAL_CODES: Readonly<Record<number, string>> = {
    [HTTP_BAD_REQUEST]: BAD_ARTIFACT_VERSION_CODE,
    [HTTP_FORBIDDEN]: ARTIFACT_VERSION_NOT_AUTHORIZED_CODE,
    [HTTP_PAYLOAD_TOO_LARGE]: ARTIFACT_VERSION_TOO_LARGE_CODE,
    [HTTP_UNPROCESSABLE]: ARTIFACT_VERSION_NOT_PUBLISHABLE_CODE,
    [HTTP_TOO_MANY_REQUESTS]: PLAN_LIMIT_CODE,
};
/** The result route answers the same statuses with codes of its own; an unreadable artifact keeps the artifact code. */
const RESULT_REFUSAL_CODES: Readonly<Record<number, string>> = {
    [HTTP_BAD_REQUEST]: BAD_RESULT_CODE,
    [HTTP_FORBIDDEN]: ARTIFACT_VERSION_NOT_AUTHORIZED_CODE,
    [HTTP_PAYLOAD_TOO_LARGE]: RESULT_TOO_LARGE_CODE,
    [HTTP_UNPROCESSABLE]: RESULT_NOT_SUBMITTABLE_CODE,
};
/** The statuses the routes answer on purpose beside 404 and 409, which `post` lets through itself. */
const ANSWERED: readonly number[] = [...Object.keys(REFUSAL_CODES).map(Number), HTTP_LOCKED];
/** The result route has no plan limit: a 429 there stays what the transport retries. */
const RESULT_ANSWERED: readonly number[] = [...Object.keys(RESULT_REFUSAL_CODES).map(Number), HTTP_LOCKED];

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
 * How the board took the publish: the version, or `refused` (its own reason), `lost` (the lease is no longer this
 * attempt's), `removed` (the job is gone), `stopping` (a stop is recorded: this publish is refused, the stop goes on) or
 * `unsupported` (a 404 the board did not code: a board with no such route). Any answer with another code throws.
 */
export type ArtifactVerdict =
    | { kind: 'published'; version: PublishedVersion }
    | { kind: 'refused'; message: string }
    | { kind: 'lost' | 'removed' | 'stopping' | 'unsupported' };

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

type Refusal = { kind: 'refused'; message: string } | { kind: 'lost' | 'removed' | 'stopping' };

/**
 * What a board's answer means besides success, for the route whose codes are `codes`: the lease verdicts, the stop, the
 * board's refusal with its reason. Null for an answer that is none of them (the caller reads it as the route's success). A
 * status under another code is no verdict about the document and throws, as everywhere here.
 */
async function classify(
    response: Response,
    codes: { stopping: string; refusals: Readonly<Record<number, string>> }
): Promise<{ answered: unknown; verdict: Refusal | null }> {
    const { status } = response;
    const answered = (await response.json().catch(() => null)) as { code?: unknown; error?: unknown } | null;
    const ifCode = <V extends Refusal>(code: string, verdict: V): V => {
        if (answered?.code === code) return verdict;
        // Another cause under the same status (a refused credential, a route of another kind): no verdict about the document.
        throw new BoardHttpError(
            status,
            `the board answered ${status}: ${JSON.stringify(answered).slice(0, ERROR_BODY_PREVIEW_LENGTH)}`
        );
    };
    if (status === HTTP_NOT_FOUND) return { answered, verdict: ifCode(NOT_FOUND_CODE, { kind: 'removed' }) };
    if (status === HTTP_CONFLICT) return { answered, verdict: ifCode(LEASE_LOST_CODE, { kind: 'lost' }) };
    if (status === HTTP_LOCKED) return { answered, verdict: ifCode(codes.stopping, { kind: 'stopping' }) };
    const refusal = codes.refusals[status];
    if (refusal === undefined) return { answered, verdict: null };
    const message = typeof answered?.error === 'string' ? answered.error : 'refused';
    return { answered, verdict: ifCode(refusal, { kind: 'refused', message }) };
}

/** What the board's answer says; anything but a version, a refusal or a lease verdict throws (no answer). */
async function verdictOf(response: Response): Promise<ArtifactVerdict> {
    const { answered, verdict } = await classify(response, {
        stopping: ARTIFACT_PUBLISH_STOPPING_CODE,
        refusals: REFUSAL_CODES,
    });
    if (verdict) return verdict;
    // Anything but a version is no answer: the caller retries with the same key or gives up, never decides.
    if (!isVersion(answered)) throw new Error('the board answered an artifact publish with no version');
    return { kind: 'published', version: { id: answered.id, name: answered.name, version: answered.version } };
}

/** What a helper asks to submit: the schema and the payload, which the board validates again. */
export interface ResultInput {
    schema: string;
    payload: unknown;
}

/**
 * How the board took the submission: `submitted`, or `refused` (its own reason, so the agent can fix the payload), `lost`,
 * `removed`, `stopping` (a stop is recorded: this submission is refused, the stop goes on) or `unsupported` (an older
 * board with no such route). Any answer with another code throws.
 */
export type ResultVerdict = { kind: 'submitted' } | Refusal | { kind: 'unsupported' };

async function resultVerdictOf(response: Response): Promise<ResultVerdict> {
    const { answered, verdict } = await classify(response, {
        stopping: RESULT_SUBMIT_STOPPING_CODE,
        refusals: RESULT_REFUSAL_CODES,
    });
    if (verdict) return verdict;
    if (typeof (answered as { schema?: unknown } | null)?.schema !== 'string') {
        throw new Error('the board answered a result submission with no schema');
    }
    return { kind: 'submitted' };
}

/** The board's artifact publish call, as `Board` extends it. */
export interface ArtifactVersionBoard {
    /** Hands a document the agent's helper wrote to the board as an immutable artifact version, under the lease; a throw is no answer. */
    publishArtifact(job: BoardJob, input: ArtifactInput): Promise<ArtifactVerdict>;
    /** Hands the typed result of the request the run answers to the board under the lease; a throw is no answer. A repeat replaces the earlier submission. */
    submitResult(job: BoardJob, input: ResultInput): Promise<ResultVerdict>;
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
                        allow: ANSWERED,
                    }
                );
            } catch (e) {
                // A board with no such route answers its 404 uncoded: say so, instead of retrying a route that is not there.
                if (e instanceof BoardUncodedAnswerError && e.status === HTTP_NOT_FOUND) return { kind: 'unsupported' };
                throw e;
            }
            return verdictOf(response);
        },

        async submitResult(job: BoardJob, input: ResultInput): Promise<ResultVerdict> {
            let response: Response;
            try {
                response = await post(`/api/jobs/${job.id}/result`, { leaseToken: job.leaseToken, ...input }, true, {
                    allow: RESULT_ANSWERED,
                });
            } catch (e) {
                // A board with no such route answers its 404 uncoded: say so, instead of retrying a route that is not there.
                if (e instanceof BoardUncodedAnswerError && e.status === HTTP_NOT_FOUND) return { kind: 'unsupported' };
                throw e;
            }
            return resultVerdictOf(response);
        },
    };
}
