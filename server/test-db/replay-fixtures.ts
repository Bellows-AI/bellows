import type { Sql } from 'postgres';
import { vi } from 'vitest';
import type { ReplayStartReaders } from '../src/db/jobs/job-store-replays.js';

/** Three distinct 40-hex revisions. */
export const SHA_A = 'a'.repeat(40);
export const SHA_B = 'b'.repeat(40);
export const SHA_C = 'c'.repeat(40);

/** Unwraps a create result: the store answers a string for a refusal. */
export const unwrap = <T extends { id: string }>(ref: T | string): T => {
    if (typeof ref === 'string') throw new Error(ref);
    return ref;
};

/** Writes the root's recorded start commit directly, as the first starting claim does. */
export const recordStart = (sql: Sql, orgId: string, id: string, sha: string) =>
    sql`update job set start_revision = ${sha} where org_id = ${orgId} and id = ${id}`;

/** Readers that answer the given revisions; a spy per reader so a test asserts which were called. */
export const readersAnswering = (
    checkpoint: string | null,
    pr: string | null
): { [K in keyof ReplayStartReaders]: ReturnType<typeof vi.fn> } => ({
    checkpointBase: vi.fn().mockResolvedValue(checkpoint),
    prMergeBase: vi.fn().mockResolvedValue(pr),
});
