import type { BoardJob } from '../board/board.js';
import { GROUP_WATCH_READ_MS } from '../group-watch.js';
import type { SourceWatch } from '../runner.js';
import { jobPodsPath } from './k8s-auxspec.js';
import { runnerName } from './k8s-podspec.js';
import { readTypedList } from './k8s-poll.js';
import { listSourceClaims, listSourcePods, sourcePodOf } from './k8s-source-volume.js';
import { boundedBy, type K8sDeps, withSignal } from './k8s-transport.js';

/**
 * Whether the source a running subtask reads moved from under it (`Runner.sourceMoved`), by confirmed reads only: the
 * newest generation of the source's claims has another identity than the one the run began on, or a live pod of the
 * source's thread is assigned to another node than this subtask's own pod, which then can no longer read the volume
 * beside it. A read that failed, timed out or was malformed answers `unread`, and so does a pod not assigned yet; a lost
 * pod alone is neither, for a parent that finished leaves a subtask a person asked for to go on.
 */
export async function k8sSourceMoved(deps: K8sDeps, job: BoardJob, signal: AbortSignal): Promise<SourceWatch> {
    const source = job.sourceVolume;
    if (source === undefined) return 'same';
    const began = source.identity ?? source.recorded ?? null;
    if (began === null) return 'unread';
    const bound = boundedBy(withSignal(deps, signal), Date.now() + GROUP_WATCH_READ_MS);
    const root = source.rootJobId;
    const claims = await listSourceClaims(bound, root);
    if (claims.kind !== 'value') return 'unread';
    const [newest] = [...claims.value].sort((a, b) => b.generation - a.generation);
    if (newest?.uid == null) return 'unread';
    if (`${root}@${newest.uid}` !== began) return 'moved';
    const own = await readTypedList(
        bound,
        jobPodsPath(deps.config.k8sNamespace, runnerName(job)),
        'reading the subtask pod',
        {
            entry: sourcePodOf,
        }
    );
    const beside = await listSourcePods(bound, root);
    if (own.kind !== 'value' || beside === null) return 'unread';
    const node = own.value.find((pod) => pod.live && pod.node !== null)?.node;
    if (node === undefined) return 'unread';
    return beside.some((pod) => pod.live && pod.node !== null && pod.node !== node) ? 'moved' : 'same';
}
