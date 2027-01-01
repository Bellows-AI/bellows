/**
 * The review verdict markers: the output contract a review turn ends on, matched exactly by the
 * reviewer-profile evidence and the review verdict read.
 */

/** The final line a review turn must emit. */
export const REVIEW_VERDICT_MARKER = 'VERDICT: CLEAN';
export const REVIEW_BLOCKERS_MARKER = 'VERDICT: BLOCKERS';

/** Validates the tail-marker contract: the run's final non-empty line must equal the marker. */
export function tailMatches(output: string | null, marker: string): boolean {
    if (output === null) return false;
    const lines = output
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '');
    const last = lines[lines.length - 1];
    return last !== undefined && last === marker.trim();
}
