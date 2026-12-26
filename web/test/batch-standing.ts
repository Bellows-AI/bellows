import { batchStanding } from '@factory-ai/core/batch';
import type { BatchRecord } from '../src/batch-model.js';

/** What a test holds of a batch before the board's verdict is put on it. */
export type BareBatch = Omit<BatchRecord, 'standing' | 'report'>;

/**
 * The record as the board answers it: `standing` computed by core's own rule, never written by hand.
 * `next` names the board's next step per task (`merge`, a person's, unless named); null is a report the
 * board could not read.
 */
export const withStanding = (record: BareBatch, next: Record<string, string> | null = {}): BatchRecord => ({
    ...record,
    report: next && {},
    standing: batchStanding(
        record,
        next && record.tasks.map(({ key }) => ({ key, next: { action: next[key] ?? 'merge' } }))
    ),
});
