/**
 * The labels every runner-owned object carries — docker containers, networks and volumes, and
 * kubernetes pods, jobs, services and secrets alike. Orphan sweeps and re-claims find a job's
 * leftovers by them, so both executors must spell them identically.
 */
export const JOB_LABEL = 'factory.job';
export const LEASE_LABEL = 'factory.lease';
export const SERVICE_LABEL = 'factory.service';
/**
 * The thread an attempt's object belongs to, by its root job id: what a run finds the other jobs' runners
 * of its task volume by (`thread-fence.ts`). Not `factory.task-root`, which names task volumes alone.
 */
export const THREAD_LABEL = 'factory.thread';
/**
 * Kubernetes only: set on the pod template of a subtask to the root of the thread whose volume it mounts read-only,
 * which is what the admission policy lets a second task volume claim ride on. Never `factory.thread`: the fence of
 * either thread then never waits for the other.
 */
export const SOURCE_THREAD_LABEL = 'factory.source-thread';
export const threadOf = (job: { id: string; rootJobId?: string | null }): string => job.rootJobId ?? job.id;
/**
 * Kubernetes only: the runner class a pod was specced from (`runner-classes.ts`), on every pod
 * template the driver creates. The admission policy checks the pod's RuntimeClass against it.
 */
export const RUNNER_CLASS_LABEL = 'factory.runner-class';
/**
 * Docker only: the board a group object was made for (`boardIdentity`), stable across restarts of the
 * same driver. The docker reaper scans and removes only objects carrying its own, so two boards on one
 * daemon never reap each other's groups; the kubernetes reaper is scoped by `K8S_RELEASE` instead.
 */
export const BOARD_LABEL = 'factory.board';
/** The board the group object is made for (`boardIdentity`): what the docker reaper scopes its scan and removals by. */
export const boardLabelArgs = (board: string): string[] => ['--label', `${BOARD_LABEL}=${board}`];
/**
 * The claim sequence and session a runner ran under — a kubernetes runner Job's
 * annotations, a docker runner container's labels — so the claim that supersedes a dead driver
 * can adopt the newest finished runner and report its session. Docker puts the sequence on every
 * object of the attempt (`attemptLabelArgs`): the re-claim fence orders attempts by it.
 */
export const CLAIM_SEQ_MARK = 'factory.claim-seq';
/** Docker only: the labels naming the attempt an object belongs to, on every container and volume of it. */
export const attemptLabelArgs = (job: {
    id: string;
    rootJobId?: string | null;
    leaseToken: string;
    claimSeq: number;
}): string[] => [
    '--label',
    `${JOB_LABEL}=${job.id}`,
    '--label',
    `${LEASE_LABEL}=${job.leaseToken}`,
    '--label',
    `${THREAD_LABEL}=${threadOf(job)}`,
    '--label',
    `${CLAIM_SEQ_MARK}=${job.claimSeq}`,
];
export const SESSION_MARK = 'factory.session';
/** The run's command, hashed (`commandMark`): a queued task's command edited since is not adopted. */
export const COMMAND_MARK = 'factory.command';
/** A claim sequence as a mark spells it: digits that survive `Number` (an empty one is 0, a long run Infinity). */
export const isSeq = (value: unknown): value is string =>
    typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
/** A `commandMark`: sixteen lowercase hex digits. */
export const isCommandMark = (value: unknown): value is string =>
    typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
/**
 * Kubernetes only: the checkout claim's holder a group serves, on its Job and its pod template.
 * The reaper finds what a holder left by it.
 */
export const HOLDER_LABEL = 'factory.holder';
/**
 * Why the driver ended a run itself (`termination.ts`), one mark per reason, its detail the value:
 * on a kubernetes runner Job's annotations, a docker kill marker volume's labels.
 */
export const KILL_MARK_PREFIX = 'factory.kill.';
/**
 * Docker only: which container of a run's group this is — `agent`, `supervisor` or `exporter`
 * (`supervisor-contract.ts`). The group's containers share the job and lease labels; this one tells
 * a kill of the agent from the teardown of the whole group.
 */
export const ROLE_LABEL = 'factory.role';
/**
 * A volume export's workload, a docker container or a kubernetes pod: the thread root whose task
 * volume it drains. It carries neither the job-and-lease pair nor the role label, so no group scan meets it.
 */
export const VOLUME_EXPORT_LABEL = 'factory.volume-export';
/** One export's own id: what lets the arm remove only the workload it created, never another replica's under the same name. */
export const VOLUME_EXPORT_RUN_LABEL = 'factory.volume-export-run';
