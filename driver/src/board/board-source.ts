/**
 * The two board calls a subtask's driver makes about its source: the identity of the volume it reads
 * (`recordSourceVolume`) and the digest of that tree before the agent started (`sourceFingerprint`). Split out of
 * `board.ts` for its line budget; `createBoard` is the only importer. Neither throws: an answer the driver cannot read
 * is `unconfirmed`, and the caller never acts on it as if the board had said something.
 */

import type { BoardJob } from './board.js';
import { describeError } from '../log.js';
import type { Post } from './board-lease-write.js';

const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;

/**
 * What the board said about the source identity. `recorded`: none was stored, or this one. `replaced`: another one was
 * stored and the board has stored this one in its place. `retry`: a 503, to be asked again within the caller's deadline.
 */
export type SourceRecord =
    | { state: 'recorded' }
    | { state: 'replaced' }
    | { state: 'lost' }
    | { state: 'unconfirmed'; reason: string; retry: boolean };

/** The first digest of a run's source, as the board holds it. */
export type SourceFingerprintAnswer =
    | { state: 'stored'; fingerprint: string }
    | { state: 'lost' }
    | { state: 'unconfirmed'; reason: string; retry: boolean };

export interface SourceBoard {
    /** Reports the identity of the source volume the claim resolved to, under the lease. */
    recordSourceVolume(job: BoardJob, identity: string, signal?: AbortSignal): Promise<SourceRecord>;
    /** Stores the run's first digest of its source, answered with the value the run holds (the first one's). */
    sourceFingerprint(job: BoardJob, fingerprint: string, signal?: AbortSignal): Promise<SourceFingerprintAnswer>;
}

type Failed = { state: 'unconfirmed'; reason: string; retry: boolean };

async function answerOf(response: Response): Promise<{ lost: true } | Failed | { body: Record<string, unknown> }> {
    // A board without the route answers 404 like one that lost the lease: neither confirms a thing.
    if (response.status === HTTP_NOT_FOUND || response.status === HTTP_CONFLICT) return { lost: true };
    if (!response.ok) {
        return {
            state: 'unconfirmed',
            reason: `HTTP ${response.status}`,
            retry: response.status === HTTP_UNAVAILABLE,
        };
    }
    const body: unknown = await response.json().catch(() => null);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return { state: 'unconfirmed', reason: 'the board answered no object', retry: false };
    }
    return { body: body as Record<string, unknown> };
}

export function sourceCalls(post: Post): SourceBoard {
    const send = async (path: string, job: BoardJob, write: object, signal: AbortSignal | undefined) => {
        try {
            const body = { leaseToken: job.leaseToken, ...write };
            return await answerOf(await post(path, body, true, { signal, allow: [HTTP_UNAVAILABLE] }));
        } catch (e) {
            return { state: 'unconfirmed', reason: describeError(e), retry: false } as Failed;
        }
    };
    return {
        async recordSourceVolume(job, identity, signal) {
            const answer = await send(`/api/jobs/${job.id}/source-volume`, job, { identity }, signal);
            if ('lost' in answer) return { state: 'lost' };
            if ('state' in answer) return answer;
            const { state } = answer.body;
            return state === 'recorded' || state === 'replaced'
                ? state === 'recorded'
                    ? { state: 'recorded' }
                    : { state: 'replaced' }
                : { state: 'unconfirmed', reason: 'the board answered neither recorded nor replaced', retry: false };
        },
        async sourceFingerprint(job, fingerprint, signal) {
            const answer = await send(`/api/jobs/${job.id}/source-fingerprint`, job, { fingerprint }, signal);
            if ('lost' in answer) return { state: 'lost' };
            if ('state' in answer) return answer;
            const held = answer.body.fingerprint;
            return typeof held === 'string' && held !== ''
                ? { state: 'stored', fingerprint: held }
                : { state: 'unconfirmed', reason: 'the board answered no fingerprint', retry: false };
        },
    };
}
