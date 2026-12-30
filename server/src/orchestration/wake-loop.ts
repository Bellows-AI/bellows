import { REQUESTS_PER_PASS } from './result-pass.js';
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

/** One delivery pass over every org; one org's failure is logged, not thrown. */
export function createOrchestrationWaker({ orgs }: { orgs: Pick<OrgRegistry, 'list' | 'for'> }): () => Promise<void> {
    return async () => {
        for (const org of await orgs.list()) {
            try {
                const runtime = await orgs.for(org.id);
                // The stop cascade first, in a try of its own: a cancellation unfinished by a restart is finished here,
                // and a failure of it never holds back the wakes.
                try {
                    if (runtime?.stopCascade) await runtime.stopCascade.run();
                } catch (e) {
                    logger('orchestration').error({ orgId: org.id, err: e }, 'stop cascade pass failed');
                }
                if (runtime?.orchestrationWakes) await runtime.orchestrationWakes.deliver(PARENTS_PER_PASS);
                // Last, in a try of its own: the wakes delivered above may have ended the leftovers it would write.
                try {
                    if (runtime?.requestResults) await runtime.requestResults.finalizeLeftovers(REQUESTS_PER_PASS);
                } catch (e) {
                    logger('orchestration').error({ orgId: org.id, err: e }, 'request result pass failed');
                }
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
