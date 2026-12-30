/**
 * The slots a claim's acquisition gives a candidate: its budgets' slots, or its asker's (212).
 */

import type { Fragment, TransactionSql } from 'postgres';
import { admitInTx, type ClaimOptions, takeAskerSlot } from './job-store-admission.js';
import type { startAcquire } from './job-store-claim-probe.js';
import type { JobStoreContext } from './job-store-context.js';

/** The answer an acquisition a full budget refused gives: the candidate keeps its place, skipped this poll. */
export const REFUSED = Symbol('refused by a budget');

/** What the claim may take; `askers` is a full driver's poll, which takes no ordinary work. */
export type ClaimGate = Required<Omit<ClaimOptions, 'askers'>> & { askers: readonly string[] | null };

/**
 * New work takes a slot in every budget; a takeover keeps the slots its row holds, and its `asker_slot`. A queued
 * subtask first tries its asker's slot (212): taken, it counts in no budget. Otherwise a queued row is an ordinary run,
 * REFUSED when the claim is takeover-only (the row changed under its reservation), when a full driver's poll takes no
 * ordinary work, or when a budget is full.
 */
export async function slotsFor(
    tx: TransactionSql,
    ctx: JobStoreContext,
    reserved: { id: string; repo: string | null; prior_deferral: Date | null },
    step: { status: string; gate: ClaimGate; probe: ReturnType<typeof startAcquire> }
): Promise<{ slots: Fragment; askerSlot: Fragment } | typeof REFUSED> {
    // Wrapped: a bare fragment is a thenable, and returning it from an async function would run it as a query.
    const { sql, orgId, admission } = ctx;
    const { status, gate, probe } = step;
    if (status !== 'queued') {
        return {
            slots: sql`admission_slot_global, admission_slot_org, admission_slot_repo`,
            askerSlot: sql`asker_slot`,
        };
    }
    // A refusal gives the reservation's deferral back under this row lock, so the next poll can claim the row at once.
    const restoreDeferral = () =>
        tx`update job set claim_deferred_until = ${reserved.prior_deferral}
           where org_id = ${orgId} and id = ${reserved.id}`;
    if (await takeAskerSlot(tx, orgId, reserved.id)) {
        return { slots: sql`null::int, null::int, null::int`, askerSlot: sql`true` };
    }
    if (gate.takeoverOnly || gate.askers !== null) {
        await restoreDeferral();
        return REFUSED;
    }
    const admitted = await admitInTx(tx, admission, orgId, reserved.repo);
    if (!('full' in admitted)) {
        return {
            slots: sql`${admitted.global}::int, ${admitted.org}::int, ${admitted.repo}::int`,
            askerSlot: sql`false`,
        };
    }
    if (admitted.full === 'global') gate.refusal.global = true;
    await restoreDeferral();
    probe.refused(admitted.full);
    return REFUSED;
}
