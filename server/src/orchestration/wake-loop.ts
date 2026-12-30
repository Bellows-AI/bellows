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

type Runtime = NonNullable<Awaited<ReturnType<Pick<OrgRegistry, 'for'>['for']>>>;

/** One step of an org's pass, in a try of its own: a failure is logged and never holds back the steps after it. */
async function step(orgId: string, what: string, work: () => Promise<unknown> | undefined): Promise<void> {
    try {
        await work();
    } catch (e) {
        logger('orchestration').error({ orgId, err: e }, `${what} pass failed`);
    }
}

/**
 * One org's pass. The stop cascade first: a cancellation unfinished by a restart is finished here. The wakes next. The
 * leftovers of request results last: the wakes delivered above may have ended what it would write.
 */
async function passOf(orgId: string, runtime: Runtime): Promise<void> {
    await step(orgId, 'stop cascade', () => runtime.stopCascade?.run());
    await runtime.orchestrationWakes?.deliver(PARENTS_PER_PASS);
    await step(orgId, 'request result', () => runtime.requestResults?.finalizeLeftovers(REQUESTS_PER_PASS));
}

/** One delivery pass over every org; one org's failure is logged, not thrown. */
export function createOrchestrationWaker({ orgs }: { orgs: Pick<OrgRegistry, 'list' | 'for'> }): () => Promise<void> {
    return async () => {
        for (const org of await orgs.list()) {
            try {
                const runtime = await orgs.for(org.id);
                if (runtime) await passOf(org.id, runtime);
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
