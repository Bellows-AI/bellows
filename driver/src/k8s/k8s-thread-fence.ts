import type { BoardJob } from '../board/board.js';
import { JOB_LABEL, THREAD_LABEL, threadOf } from '../labels.js';
import { awaitThreadClear } from '../thread-fence.js';
import { podsPath } from './k8s-auxspec.js';
import { asNamed, asPod, FINISHED_PHASES } from './k8s-pod-shapes.js';
import { jobsPath } from './k8s-podspec.js';
import { asJob, jobOutcome, type ReadJobObject, readTypedList } from './k8s-poll.js';
import { boundedBy, type K8sDeps, waitOf, withSignal } from './k8s-transport.js';

type ListedJob = ReadJobObject & { metadata: { name: string } };

const asListedJob = (value: unknown): ListedJob | null =>
    asNamed(value) !== null && asJob(value) !== null ? (value as ListedJob) : null;

/**
 * The thread's other jobs' Jobs and pods that are not over. Jobs first: a suspended one can still be
 * resumed, and a pod is listed after the Job that made it. Finished ones stay for adoption and write nothing.
 */
async function otherRunners(deps: K8sDeps, job: BoardJob): Promise<string[] | null> {
    const { k8sNamespace } = deps.config;
    const selector = `?labelSelector=${encodeURIComponent(`${THREAD_LABEL}=${threadOf(job)},${JOB_LABEL}!=${job.id}`)}`;
    const jobs = await readTypedList(deps, `${jobsPath(k8sNamespace)}${selector}`, "listing the thread's runner jobs", {
        entry: asListedJob,
        once: true,
    });
    if (jobs.kind !== 'value') return null;
    const pods = await readTypedList(deps, `${podsPath(k8sNamespace)}${selector}`, "listing the thread's pods", {
        entry: asPod,
        once: true,
    });
    if (pods.kind !== 'value') return null;
    return [
        ...jobs.value
            .filter(({ status }) => jobOutcome(status) === 'pending')
            .map(({ metadata }) => `job ${metadata.name}`),
        ...pods.value
            .filter(({ status }) => !FINISHED_PHASES.includes(status?.phase ?? ''))
            .map(({ metadata }) => `pod ${metadata?.name}`),
    ];
}

/** `awaitThreadClear` over the cluster's own lists; `standDown` ends what this attempt already created. */
export async function awaitVolumeFree(
    deps: K8sDeps,
    job: BoardJob,
    signal: AbortSignal,
    standDown?: () => Promise<unknown>
): Promise<void> {
    const live = withSignal(deps, signal);
    try {
        await awaitThreadClear(job, waitOf(live, Infinity), (by) => otherRunners(boundedBy(live, by), job));
    } catch (e) {
        await standDown?.();
        throw e;
    }
}
