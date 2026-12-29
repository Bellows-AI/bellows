import type { Board, BoardJob } from './board/board.js';
import type { SourceRecord } from './board/board-source.js';
import { StartupRefused } from './startup-cause.js';

/** The one absolute deadline over every ask of the board about the source identity, pauses included. */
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
    if (source.recorded === source.identity) return;
    const root = source.rootJobId;
    const refuse = (why: string): never => {
        throw new StartupRefused(`the source volume of thread ${root} ${why}; nothing was started`, 'transient');
    };
    if (!sources) return refuse('could not be confirmed with the board');
    const deadline = performance.now() + deadlineMs;
    const left = () => deadline - performance.now();
    let why = 'the board was not reached';
    for (let wait = FIRST_PAUSE_MS; left() > 0; wait = Math.min(wait * 2, MAX_PAUSE_MS)) {
        const bound = AbortSignal.timeout(Math.ceil(Math.min(left(), REQUEST_TIMEOUT_MS)));
        const asked = signal ? AbortSignal.any([signal, bound]) : bound;
        // The board's call never throws; a stand-in that does is no answer either.
        const answer = await sources
            .recordSourceVolume(job, source.identity, asked)
            .catch((e: unknown): SourceRecord => ({ state: 'unconfirmed', reason: String(e), retry: false }));
        signal?.throwIfAborted();
        if (answer.state === 'recorded') return;
        if (answer.state !== 'unconfirmed') return refuse(refusalOf(answer, source.recorded));
        why = answer.reason;
        if (!answer.retry) break;
        await pause(Math.min(wait, Math.max(left(), 0)), signal);
    }
    return refuse(`could not be confirmed with the board: ${why}`);
}
