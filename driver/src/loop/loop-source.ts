import { UUID } from '../task-volume.js';
import { type AttemptCtx, type SetupConclusion } from './loop-types.js';

/** The claim field a subtask's source volume rides (`ClaimSource`), the name a hand-back's reason gives. */
export const SOURCE_VOLUME_FIELD = 'sourceVolume';

/**
 * A claim whose `sourceVolume` is present and malformed starts nothing: a subtask run without the files it was asked
 * to read would answer about the wrong tree. It is handed back as an infrastructure interruption that names the field,
 * `refused` because no runner ever started, so the board's own bounds end a claim that never gets better.
 */
export function sourceVolumeStep({ job }: Pick<AttemptCtx, 'job'>): Promise<SetupConclusion | null> {
    const named = job.sourceVolume !== undefined && UUID.test(job.sourceVolume.rootJobId);
    if (job.sourceVolumeFault !== true && (job.sourceVolume === undefined || named)) return Promise.resolve(null);
    return Promise.resolve({
        halt: 'interrupt',
        reason: `the claim's ${SOURCE_VOLUME_FIELD} is malformed; nothing was started without the source volume`,
        refused: true,
    });
}
