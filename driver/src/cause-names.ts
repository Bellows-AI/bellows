/** Leaf names of the causes the attempt ledger reads: no imports, so a reader of them does not reach the executors. */

/** The attempt failure cause when the spool cap is hit; also the manifest's terminal cause for it. */
export const SPOOL_FULL_CAUSE = 'artifact_spool_full';

/** The state a declared service reports when the executor lists nothing for it: gone, not failed. */
export const MISSING_SERVICE_STATE = 'missing';
