import type { Board, BoardJob } from './board/board.js';
import type { SourceRecord } from './board/board-source.js';
import { StartupRefused } from './startup-cause.js';

/** The one absolute deadline over every ask of the board about the source, pauses included. */
export const SOURCE_RECORD_DEADLINE_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
const FIRST_PAUSE_MS = 500;
const MAX_PAUSE_MS = 5_000;

/** The board calls this module makes: the identity of the source volume. */
export type SourceRecorder = Pick<Board, 'recordSourceVolume'>;

const pause = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
    new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener(
            'abort',
            () => {
                clearTimeout(timer);
                reject(signal.reason);
            },
            { once: true }
        );
    });

/** A call to the board that gave no answer: `retry` says whether it is worth asking again (a 503). */
export interface Unconfirmed {
    state: 'unconfirmed';
    reason: string;
    retry: boolean;
}

/**
 * Asks the board until it gives an answer, within one absolute deadline pauses included: each call is bounded by what
 * is left and takes the caller's signal, and only a 503 is asked again. What comes back is the board's answer, or
 * `unconfirmed` with the reason it could not be had; an aborted signal throws. A call that throws is no answer either.
 */
export async function askWithin<A extends { state: string }>(
    ask: (signal: AbortSignal) => Promise<A | Unconfirmed>,
    signal: AbortSignal | undefined,
    deadlineMs: number
): Promise<Exclude<A, Unconfirmed> | Unconfirmed> {
    const deadline = performance.now() + deadlineMs;
    const left = () => deadline - performance.now();
    let why = 'the board was not reached';
    for (let wait = FIRST_PAUSE_MS; left() > 0; wait = Math.min(wait * 2, MAX_PAUSE_MS)) {
        const bound = AbortSignal.timeout(Math.ceil(Math.min(left(), REQUEST_TIMEOUT_MS)));
        const answer = await ask(signal ? AbortSignal.any([signal, bound]) : bound).catch(
            (e: unknown): Unconfirmed => ({ state: 'unconfirmed', reason: String(e), retry: false })
        );
        signal?.throwIfAborted();
        if (answer.state !== 'unconfirmed') return answer as Exclude<A, Unconfirmed>;
        const failed = answer as Unconfirmed;
        why = failed.reason;
        if (!failed.retry) break;
        await pause(Math.min(wait, Math.max(left(), 0)), signal);
    }
    return { state: 'unconfirmed', reason: why, retry: false };
}

/** Why an answer that is neither `recorded` nor a failed call stops the run. */
function refusalOf(answer: { state: 'replaced' | 'lost' }, held: string | null): string {
    if (answer.state === 'replaced')
        return `was replaced (the board held ${held ?? 'none'}); the next claim starts fresh on the new one`;
    return 'could not be confirmed: the lease is not this attempt’s';
}

/**
 * After the first resolve of a subtask's source, before its own volume is planned: is it the source the board knows?
 * The same identity goes on. None recorded is recorded, and the run goes on only once the board confirms it. Another one
 * is reported, and the run stops with a transient refusal: the board has then stored the new one and the next claim
 * carries it, with no session, so the subtask starts fresh. No volume, checkpoint or group is touched here. An answer
 * that never came (a lost lease, a failed call, the deadline) hands the claim back the same way; it never goes on.
 * Every call has one absolute deadline and takes the attempt's signal; a 503 is asked again within it.
 */
export async function confirmSourceIdentity(
    sources: SourceRecorder | undefined,
    job: BoardJob,
    signal?: AbortSignal,
    deadlineMs = SOURCE_RECORD_DEADLINE_MS
): Promise<void> {
    const source = job.sourceVolume;
    // Only a claim read off the wire carries what the board holds (`parseClaim` makes it mandatory).
    if (source?.recorded === undefined || source.identity === undefined) return;
    const { recorded, identity, rootJobId } = source;
    if (recorded === identity) return;
    const refuse = (why: string): never => {
        throw new StartupRefused(`the source volume of thread ${rootJobId} ${why}; nothing was started`, 'transient');
    };
    if (!sources) return refuse('could not be confirmed with the board');
    const answer = await askWithin<SourceRecord>(
        (asked) => sources.recordSourceVolume(job, identity, asked),
        signal,
        deadlineMs
    );
    if (answer.state === 'recorded') return;
    if (answer.state !== 'unconfirmed') return refuse(refusalOf(answer, recorded));
    return refuse(`could not be confirmed with the board: ${answer.reason}`);
}
