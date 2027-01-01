import { containerScript } from './container-scripts.js';
import type { BoardJob } from './board/board.js';
import { parseLastJsonLine } from './json-parse.js';
import { repoSegmentOf, type RunPublishStep } from './publish/publish.js';
import { SOURCE_MOUNT } from './task-volume.js';

/** The scan's own deadline: a tree it cannot walk in this long is not known to have changed or not. */
export const SOURCE_SCAN_DEADLINE_MS = 120_000;

/** What the board is told when the scan before the agent failed: a first value of `failed` reads as `unknown`. */
export const FAILED_FINGERPRINT = 'failed';

/** Whether the source's files changed while a subtask ran; `unknown` only when a check failed. */
export type SourceChanged = 'yes' | 'no' | 'unknown';

/** The scan's node script: see scripts/source-scan.cjs. */
const sourceScanScript = containerScript('source-scan.cjs');

/**
 * The tree the subtask reads, as one supervised step in the group's supervisor (which mounts `/source` read-only): the
 * checkout of the SOURCE's repository (the claim's `sourceVolume.repo`, never the run's own, which a coordinator's
 * subtask may name for a checkout that is not there), else the source's whole volume. Answers the digest,
 * or null for a scan that failed, passed its deadline or answered nothing readable: unknown, never a guess.
 */
export async function scanSourceTree(job: BoardJob, runStep: RunPublishStep): Promise<string | null> {
    const repo = job.sourceVolume?.repo;
    const segment = typeof repo === 'string' ? repoSegmentOf({ repo }) : null;
    const answer = await runStep({
        label: 'source scan',
        entrypoint: 'node',
        args: ['-e', sourceScanScript],
        env: false,
        envLiterals: {
            SOURCE_ROOT: SOURCE_MOUNT,
            ...(segment ? { SOURCE_CHECKOUT: `${SOURCE_MOUNT}/${segment}` } : {}),
            SCAN_DEADLINE_MS: String(SOURCE_SCAN_DEADLINE_MS),
        },
        inRepo: false,
        // The supervisor ends the scan itself at its deadline, and a scan the caller gave up on is cancelled.
        timeoutMs: SOURCE_SCAN_DEADLINE_MS,
        cancelOnAbort: true,
    }).catch(() => null);
    const scanned = parseLastJsonLine<{ ok?: unknown; digest?: unknown }>(answer?.stdout ?? '', () => ({}));
    return scanned.ok === true && typeof scanned.digest === 'string' && scanned.digest ? scanned.digest : null;
}

/** What the run's two digests say: `unknown` for a first value that failed or none, or a second that failed. */
export function sourceChangedOf(before: string | null, after: string | null): SourceChanged {
    if (before === null || before === FAILED_FINGERPRINT || after === null) return 'unknown';
    return before === after ? 'no' : 'yes';
}
