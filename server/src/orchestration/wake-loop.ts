import { QUESTION_PARENTS_PER_PASS } from './question-pass.js';
import { REQUESTS_PER_PASS } from './result-pass.js';
import { WAITS_PER_PASS } from './wait-pass.js';
import { startIntervalLoop } from '../interval-loop.js';
import { logger } from '../log.js';
import type { ServerMetrics } from '../metrics.js';
import type { OrgRegistry } from '../orgs.js';
import type { Track } from '../shutdown.js';

/**
 * Orchestration wake delivery (docs/orchestration.md): every org's pending wakes become one follow-up per idle parent.
 * Safe on every replica (each delivery is one transaction that locks the wakes it carries); a pass never overlaps the
 * previous one and never throws; the next tick is the retry.
 */

export const ORCHESTRATION_WAKE_INTERVAL_MS = 5_000;
export const PARENTS_PER_PASS = 25;

/** Runs one step of an org's pass in a try of its own: its failure is logged and never holds back what follows. */
async function guarded(orgId: string, what: string, pass: (() => Promise<unknown>) | undefined): Promise<void> {
    try {
        await pass?.();
    } catch (e) {
        logger('orchestration').error({ orgId, err: e }, `${what} pass failed`);
    }
}

/** One delivery pass over every org; one org's failure is logged, not thrown. */
export function createOrchestrationWaker({ orgs }: { orgs: Pick<OrgRegistry, 'list' | 'for'> }): () => Promise<void> {
    return async () => {
        for (const org of await orgs.list()) {
            try {
                const runtime = await orgs.for(org.id);
                // The stop cascade first, then the archive cascade, each in a try of its own: a cancellation unfinished
                // by a restart is finished here, and a failure of either never holds back the wakes.
                await guarded(org.id, 'stop cascade', runtime?.stopCascade && (() => runtime.stopCascade!.run()));
                await guarded(
                    org.id,
                    'archive cascade',
                    runtime?.archiveCascade && (() => runtime.archiveCascade!.run())
                );
                // The subtasks whose asker ended, last of the cascades.
                await guarded(org.id, 'asker cascade', runtime?.askerCascade && (() => runtime.askerCascade!.run()));
                // The waits before the wakes: a wait that resolves delivers the wakes of the requests it hands over.
                await guarded(
                    org.id,
                    'task wait',
                    runtime?.taskWaits && (() => runtime.taskWaits!.resolve(WAITS_PER_PASS))
                );
                // Every step below is guarded as well: one parent whose delivery always throws ends nothing behind it.
                await guarded(
                    org.id,
                    'orchestration wake',
                    runtime?.orchestrationWakes && (() => runtime.orchestrationWakes!.deliver(PARENTS_PER_PASS))
                );
                // The questions after the wakes: a parent a wake just started runs, and is told when its run ends.
                await guarded(
                    org.id,
                    'question',
                    runtime?.questionPass && (() => runtime.questionPass!.tell(QUESTION_PARENTS_PER_PASS))
                );
                // Last: the wakes delivered above may have ended what the leftovers pass would write.
                await guarded(
                    org.id,
                    'request result',
                    runtime?.requestResults && (() => runtime.requestResults!.finalizeLeftovers(REQUESTS_PER_PASS))
                );
            } catch (e) {
                logger('orchestration').error({ orgId: org.id, err: e }, 'orchestration wake pass failed');
            }
        }
    };
}

/** Starts the wake loop on this replica after the migrations. */
export function startOrchestrationWakes({
    orgs,
    metrics,
    ready,
    track,
}: {
    orgs: OrgRegistry;
    metrics: Pick<ServerMetrics, 'timedPass'>;
    ready: Promise<unknown>;
    track: Track;
}): void {
    const pass = createOrchestrationWaker({ orgs });
    void ready.then(() =>
        track(() =>
            startIntervalLoop(
                'orchestration-wakes',
                () => metrics.timedPass('orchestration_wake', pass),
                ORCHESTRATION_WAKE_INTERVAL_MS
            )
        )
    );
}
