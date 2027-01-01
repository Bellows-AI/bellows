/**
 * What the driver and the containers of a run's pod (docker: its container group) agree on about the
 * task supervisor (`scripts/supervisor.cjs`): where each mailbox is mounted, who mounts it, the
 * names of the files that cross it, and the supervisor's exit statuses. The scripts and the agent
 * images spell the same literals — they cannot import this module — and `driver/test/supervisor.test.ts`
 * pins the two to each other.
 *
 * The control between the supervisor and another container is a directory only those two mount.
 * Nothing the agent container can reach holds the supervisor's credential or its private state.
 */

/** The mailbox root every container of the run mounts its own directories under. */
export const CTL_ROOT = '/factory';

/** One mailbox: its container path, and which containers mount it and how. */
export interface Mailbox {
    /** The volume name (pod) and the volume-name suffix (docker). */
    name: string;
    path: string;
    supervisor: 'rw';
    agent: 'ro' | 'rw' | null;
    exporter: 'rw' | null;
    gate: 'rw' | null;
    reviewer: 'rw' | null;
}

/** `in`: supervisor to agent. The agent reads it and cannot write it, so it cannot forge a Stop or an answer. */
const IN: Mailbox = {
    name: 'ctl-in',
    path: `${CTL_ROOT}/in`,
    supervisor: 'rw',
    agent: 'ro',
    exporter: null,
    gate: null,
    reviewer: null,
};
/** `out`: agent to supervisor — its questions and its heartbeat; the one directory the agent writes. */
const OUT: Mailbox = {
    name: 'ctl-out',
    path: `${CTL_ROOT}/out`,
    supervisor: 'rw',
    agent: 'rw',
    exporter: null,
    gate: null,
    reviewer: null,
};
/** `export`: supervisor to exporter. The agent mounts nothing of it. */
const EXPORT: Mailbox = {
    name: 'ctl-export',
    path: `${CTL_ROOT}/export`,
    supervisor: 'rw',
    agent: null,
    exporter: 'rw',
    gate: null,
    reviewer: null,
};
/** The supervisor's own state: no other container mounts it. */
const OWN: Mailbox = {
    name: 'ctl-supervisor',
    path: `${CTL_ROOT}/supervisor`,
    supervisor: 'rw',
    agent: null,
    exporter: null,
    gate: null,
    reviewer: null,
};
/** `gate`: supervisor to gate container — the gate requests and their answers (`GATE_FILES`). The agent mounts nothing of it. */
const GATE: Mailbox = {
    name: 'ctl-gate',
    path: `${CTL_ROOT}/gate`,
    supervisor: 'rw',
    agent: null,
    exporter: null,
    gate: 'rw',
    reviewer: null,
};

/** `review`: supervisor to reviewer container — the review requests and their answers (`REVIEW_FILES`). Nothing else mounts it. */
const REVIEW: Mailbox = {
    name: 'ctl-review',
    path: `${CTL_ROOT}/review`,
    supervisor: 'rw',
    agent: null,
    exporter: null,
    gate: null,
    reviewer: 'rw',
};

/**
 * `checkout`: the read-only checkout of a repository that a coordinator's subtask names (`hasProtectedCheckout`). The
 * supervisor makes the tree there and the agent mounts it read-only, so nothing the agent does in its scratch can put
 * its own tree at that path. Its own volume, not a sub-mount of `/task`: a parent directory of a sub-mount can be
 * renamed away from under it. Nothing else mounts it.
 */
const CHECKOUT: Mailbox = {
    name: 'ctl-checkout',
    path: `${CTL_ROOT}/checkout`,
    supervisor: 'rw',
    agent: 'ro',
    exporter: null,
    gate: null,
    reviewer: null,
};

export const MAILBOXES = {
    in: IN,
    out: OUT,
    export: EXPORT,
    supervisor: OWN,
    gate: GATE,
    review: REVIEW,
    checkout: CHECKOUT,
} as const;

/**
 * The gate mailbox's layout (`GATE_FILES` of supervisor.cjs, the names `scripts/gate-loop.sh` spells):
 * the supervisor stages a request (`command`, `cwd`, `env`) and renames it into `requests/<step id>`;
 * the gate loop claims it by renaming it to `running/<id>`, and answers by writing `output` and,
 * atomically, `exit`, then renaming it to `done/<id>`. `cancel` inside a running request is the
 * supervisor's order to kill it; `alive` is the loop's heartbeat; `parallel` exists while the loop
 * can run requests side by side, which is what lets the supervisor post `parallel` gates together.
 */
export const GATE_FILES = {
    staging: 'staging',
    requests: 'requests',
    running: 'running',
    done: 'done',
    alive: 'alive',
    parallel: 'parallel',
    command: 'command',
    cwd: 'cwd',
    env: 'env',
    output: 'output',
    exit: 'exit',
    cancel: 'cancel',
} as const;
/**
 * What a gate request keeps beside its answer (`GATE_REPORT_FILES` of supervisor.cjs, the names `scripts/gate-loop.sh`
 * spells): the `report/` directory of `<section>.json` files its gate wrote, and `report/resources`, the loop's samples
 * of the guest. A review has none of it.
 */
export const GATE_REPORT_FILES = { dir: 'report', resources: 'resources' } as const;
/**
 * A gate request's GitHub token mailbox, beside `GATE_FILES` (`GATE_ASK_FILES` of supervisor.cjs, the
 * names `scripts/gate-github.sh` and `scripts/gate-loop.sh` spell): the supervisor makes `asks/` and
 * `answers/` in the request, the helper writes `asks/<pid>` and reads `answers/<pid>`, and the loop
 * installs the helper at `bin/gh`. `relay`, `gatewayClient` and `ghGit` are the supervisor's own `gh-relay.cjs`, the
 * `gateway-client.cjs` it loads and the `gh-git.sh` it gives gh as its git, staged for a non-review gate whose `gh`
 * runs through it. A review has none of it.
 */
export const GATE_ASK_FILES = {
    asks: 'asks',
    answers: 'answers',
    bin: 'bin',
    relay: 'gh-relay.cjs',
    gatewayClient: 'gateway-client.cjs',
    ghGit: 'gh-git.sh',
} as const;
/** The review mailbox's layout is the gate mailbox's (`scripts/review-loop.sh` spells the same names). */
export const REVIEW_FILES = GATE_FILES;
/** How long a cancelled or timed-out gate may take to answer before the supervisor answers for it. */
export const GATE_CANCEL_GRACE_MS = 10_000;
/** A gate loop whose heartbeat is older than this is lost: its request never ran, or its answer is gone. */
export const GATE_LOST_MS = 30_000;

/**
 * The kubernetes restart of the declared services: a generation file per service under
 * `path`, the supervisor's to write (`scripts/service-generation-bump.sh`, run as a `restart` step)
 * and every service sidecar's to read, and one acknowledgement directory per service, which its
 * sidecar mounts at `ackPath` and the supervisor reads under `ackRoot/<name>`. The sidecar's liveness
 * probe (`scripts/service-generation-probe.sh`) fails once the generation moves past the one its
 * writable layer recorded, so the kubelet restarts it; the restarted one acknowledges the new one.
 * An ack outlives the container that wrote it, so the supervisor deletes them (`reset`) before a bump
 * and bumps only once the containers running now acknowledged again.
 */
export const SERVICE_GENERATIONS = {
    volume: 'ctl-services',
    path: `${CTL_ROOT}/services`,
    ackRoot: `${CTL_ROOT}/service-acks`,
    ackPath: `${CTL_ROOT}/service-ack`,
} as const;
/** A service's acknowledgement volume: its own, so no sidecar can speak for another. */
export const serviceAckVolume = (name: string): string => `svc-ack-${name}`;
/** What the bump answers while a service has not acknowledged its current generation: nothing was bumped. */
export const SERVICE_NOT_ACKED_EXIT = 3;
/** The sidecar container a declared service runs as in the task pod: the reserved `svc-` prefix and its name. */
export const serviceContainerOf = (name: string): string => `svc-${name}`;

/** The file names that cross the mailboxes; `FILES` of supervisor.cjs. */
export const MAILBOX_FILES = {
    stop: 'stop',
    kill: 'kill',
    answers: 'answers',
    questions: 'questions',
    agentAlive: 'agent.alive',
    agentExit: 'agent.exit',
    supervisorAlive: 'supervisor.alive',
    drain: 'drain.json',
    exportStatus: 'status.json',
    state: 'state.json',
    go: 'go',
    steps: 'steps',
    report: 'report.json',
    relay: 'control.sock',
} as const;

/**
 * The agent's own directory inside `in` and `out`, which the supervisor creates owner-only (`AGENT_DIR`
 * of supervisor.cjs). The agent container mounts both mailboxes whole, and its tools run as their own
 * uid: they can neither read what the agent is told nor forge what it says.
 */
export const AGENT_MAILBOX_DIR = 'agent';
/** The agent's side of `in` (`FACTORY_CTL_IN`) and of `out` (`FACTORY_CTL_OUT`). */
export const AGENT_IN = `${MAILBOXES.in.path}/${AGENT_MAILBOX_DIR}`;
export const AGENT_OUT = `${MAILBOXES.out.path}/${AGENT_MAILBOX_DIR}`;
/**
 * The supervisor's relays (`serveRelay` of supervisor.cjs) are an owner-only unix socket per role, each in a
 * directory only that role mounts; neither client holds a token, the supervisor attaches the role's. This is the
 * exporter's; the agent's is the same file name under `AGENT_OUT`.
 */
export const EXPORT_RELAY_SOCKET = `${MAILBOXES.export.path}/${MAILBOX_FILES.relay}`;

/**
 * The marker the supervisor writes in the agent's read-only mailbox when the driver releases the
 * agent: the group exists from the attempt's first step (the sync), and the agent's entrypoint waits
 * on this file (`FACTORY_CTL_GO`) so it never starts before its tree does.
 */
export const GO_MARKER = `${AGENT_IN}/${MAILBOX_FILES.go}`;

/** How often the supervisor reads the driver's run-control endpoint, and so the pace a Stop reaches the agent at. */
export const RUN_CONTROL_POLL_MS = 5_000;
/** How long the exporter may take to drain and close its manifests once the agent is gone. */
export const SUPERVISOR_DRAIN_MS = 300_000;
/**
 * A minute for the supervisor to report once the drain is over: how long a supervisor that ends the
 * attempt itself redelivers its departure before it finalizes unacknowledged; `REPORT_MS` of supervisor.cjs.
 */
export const SUPERVISOR_REPORT_MS = 60_000;
/**
 * How long the supervisor's finalize stage may take to run the checkpoint and upload it,
 * as one absolute wall-clock bound over the script, every chunk, every retry and the manifest;
 * `DEFAULT_CHECKPOINT_MS` of supervisor.cjs.
 */
export const SUPERVISOR_CHECKPOINT_MS = 120_000;
/** The bound of the result-bundle stage, which follows the checkpoint at finalize and never shares its clock. */
export const SUPERVISOR_RESULT_BUNDLE_MS = 120_000;
/** The bound of the replay-diff stage, which follows the checkpoint at finalize. */
export const SUPERVISOR_REPLAY_DIFF_MS = 30_000;
/** Everything the supervisor's finalize stage may spend after the report: the checkpoint, the result bundle, then the replay diff. */
export const SUPERVISOR_FINALIZE_MS =
    SUPERVISOR_CHECKPOINT_MS + SUPERVISOR_RESULT_BUNDLE_MS + SUPERVISOR_REPLAY_DIFF_MS;
/**
 * What the kubelet's (or docker's) backstop deadline allows on top of the run budget: the drain, a
 * minute to report, the checkpoint and the replay diff. The supervisor ends the agent at the budget itself; the
 * backstop only ends a supervisor that stopped doing so.
 */
export const SUPERVISOR_WINDDOWN_MS = SUPERVISOR_DRAIN_MS + SUPERVISOR_REPORT_MS + SUPERVISOR_FINALIZE_MS;
/** How long a Stop's kill order may take to wind the group down before the driver deletes it outright. */
export const KILL_WINDDOWN_MS = SUPERVISOR_WINDDOWN_MS;

/**
 * The supervised steps: the commands the driver has the supervisor run for an attempt — the
 * startup sync, the terminal reclaim, the tree probe, the review snapshot, the publish steps and
 * the allowlisted helpers — the declared gates and setup, the declared services' generation reads
 * and bumps (`restart`, kubernetes), and the two orders that govern the group itself. Each is a
 * request the supervisor pulls from the driver's control endpoint (`GET /step`, long-poll) and
 * answers (`POST /step/:id`); the agent container holds neither route. A step is a
 * request, never a container or Job of its own: it runs in the supervisor, in the executor image,
 * over the task volume the supervisor mounts — but a `gate`, which the supervisor hands to the gate
 * container through the gate mailbox, and serves beside the other steps rather than before them.
 */
export const STEP_KINDS = [
    'sync',
    'reclaim',
    'probe',
    'snapshot',
    'publish',
    'helper',
    'gate',
    'review',
    'restart',
    'go',
    'finish',
] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/**
 * One supervised step as the driver sends it. `id` is the logical effect (a publish's push is the
 * same `id` however often it is asked); `invocation` is one call of it. A redelivery of a call keeps
 * its invocation and is answered from the supervisor's ledger, never run twice; a new call — a
 * deliberate retry after the caller reconciled — is a new invocation and runs, unless the effect
 * already landed.
 */
export interface StepRequest {
    id: string;
    invocation: string;
    kind: StepKind;
    /** The executable and its arguments; empty for `go` and `finish`, the declared command alone for `gate`. */
    argv: string[];
    cwd?: string;
    /** The step's own environment: literals, and — only for a step that needs it — the claim env or publish token. */
    env: Record<string, string>;
    timeoutMs: number;
    /** A `gate` step only: it runs beside the other parallel gates instead of waiting its turn in the gate lane. */
    parallel?: true;
    /** A `gate` step only: an agent's exec, whose gate ask the supervisor refuses (`none refused`). */
    tokenless?: true;
    /** A `publish` or `helper` step that runs `gh`: the supervisor adds the gateway pair to its environment (`FACTORY_GH_GATEWAY_URL`, `FACTORY_GH_GATEWAY_TOKEN`). */
    github?: true;
    /** A step the driver may cancel while it runs (the source scan): the supervisor ends its process group on a cancel. Any other step is never ended this way. */
    cancellable?: true;
}

/** What the supervisor answers a step with. `replayed` marks an answer read back from its ledger. */
export interface StepResult {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    replayed?: boolean;
    /** Set by the driver's own pre-flight steps, never by the supervisor: why the run was refused (a review's missing input file). */
    failureKind?: string;
    /** A gate that asked for its GitHub token and was never answered: it has no verdict, whatever its exit (`gateRunOf` reads it as a lost step). */
    tokenAskUnanswered?: true;
    /**
     * The failure and summary lines (`FAIL`, `×`, `Test Files`, `Tests`) the supervisor read off a gate's WHOLE output
     * file, bounded, when that file outgrew `STEP_OUTPUT_LIMIT_BYTES` and the tail cut them off; absent otherwise.
     */
    failureLines?: string;
    /** Set when the supervisor cut the gate's output before answering (its tail past the cap, raw or JSON-escaped): the answer is not the whole log. */
    outputCut?: true;
    /** What the gate left in its report directory beside its verdict (`scripts/gate-loop.sh`); absent when it left nothing. */
    report?: GateReportFiles;
}

/** A gate request's report directory as the supervisor read it: each parsed `<section>.json`, and the loop's raw resource samples. */
export interface GateReportFiles {
    sections: Record<string, unknown>;
    resources: string;
}

/**
 * The supervisor's report once the agent is over and the exporter drained, redelivered under its
 * `id` until the driver acknowledges it. `serving` says whether the group still serves steps until
 * `finish`; it only ever turns false — the supervisor ended the attempt itself and leaves — and the
 * driver then refuses every step still waiting on the group.
 */
export interface SupervisorReport {
    id: string;
    outcome: string | null;
    cause: string | null;
    agentExit: number | null;
    agentEnd: string;
    drained: boolean;
    serving: boolean;
}

/** The line the supervisor logs its final report on, last thing before it exits; `REPORT_PREFIX` of supervisor.cjs. */
export const SUPERVISOR_REPORT_PREFIX = 'FACTORY_SUPERVISOR_REPORT ';
/** Logged once when the agent is released; `RELEASED_LINE` of supervisor.cjs. */
export const SUPERVISOR_RELEASED_LINE = 'supervisor: released the agent';
/** Logged once when the group stops serving the driver's steps; `SERVED_LINE` of supervisor.cjs. */
export const SUPERVISOR_SERVED_LINE = 'supervisor: stopped serving the steps';

/** The final report as the supervisor logged it: what a claim adopting its group reads back. */
export type FinalReport = Pick<SupervisorReport, 'outcome' | 'cause' | 'agentExit' | 'agentEnd' | 'drained'>;

/** The last final report in a supervisor's log; null when it logged none, or none that parses. */
export function finalReportOf(log: string): FinalReport | null {
    const line = log
        .split('\n')
        .reverse()
        .find((l) => l.startsWith(SUPERVISOR_REPORT_PREFIX));
    if (!line) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(line.slice(SUPERVISOR_REPORT_PREFIX.length));
    } catch {
        return null;
    }
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { outcome, cause, agentExit, agentEnd, drained } = parsed as Record<string, unknown>;
    if (typeof agentEnd !== 'string' || typeof drained !== 'boolean') return null;
    return {
        outcome: typeof outcome === 'string' ? outcome : null,
        cause: typeof cause === 'string' ? cause : null,
        agentExit: typeof agentExit === 'number' ? agentExit : null,
        agentEnd,
        drained,
    };
}

/** The routes a supervisor reaches the driver's control endpoint by, beside `GET /control`. */
export const STEP_PATH = '/step';
export const REPORT_PATH = '/report';

/**
 * How long past its own timeout the driver waits for a step's answer before it counts the answer
 * lost (`StepTimedOut`): the supervisor kills a step at its timeout, so only a lost answer or a
 * step still queued behind others outlasts this.
 */
export const STEP_ANSWER_GRACE_MS = 30_000;
/** The most stdout/stderr (each) a step result carries; the tail is kept. */
export const STEP_OUTPUT_LIMIT_BYTES = 1_048_576;
/**
 * How long a supervisor whose driver does not answer keeps serving before it finalizes, and how long
 * a draining exporter tolerates that driver: a driver that died leaves its group to end by itself,
 * inside its lease, so the next claim adopts what the agent finished instead of sweeping it. The
 * bound is a share of the lease (`orphanBoundMs`), floored above one `GET /step` long poll and its
 * timeout so a live driver always answers inside it.
 */
export const SUPERVISOR_ORPHAN_LEASE_SHARE = 4;
export const SUPERVISOR_ORPHAN_MIN_MS = 30_000;
export const SUPERVISOR_ORPHAN_MAX_MS = 90_000;
/**
 * One `GET /step` long poll (DRIVER_STEP_WAIT_MS, `supervisor.cjs` SUPERVISOR_STEP_WAIT_MS). A live driver answers it
 * inside this hold, and the answer is the supervisor's contact, so the orphan floor must outlast it by
 * `SUPERVISOR_ORPHAN_SLACK_MS`: the answer's own latency on a loaded host. The production values (15 s, 30 s) keep
 * a 15 s slack; a lane that lowers the floor (DRIVER_ORPHAN_MIN_MS) lowers the long poll with it.
 */
export const SUPERVISOR_STEP_WAIT_MS = 15_000;
export const SUPERVISOR_ORPHAN_SLACK_MS = 5_000;
/** The pace a lease is renewed at while the driver holds it, as a share of the lease (`heartbeatPeriodMs`). */
export const SUPERVISOR_HEARTBEAT_DIVISOR = 3;

const MS_PER_SECOND = 1000;

/** The orphan bound at a lease: a share of it, clamped to [`floorMs`, `SUPERVISOR_ORPHAN_MAX_MS`] (`orphanBoundMs`). */
export const orphanBoundOf = (leaseSeconds: number, floorMs: number): number =>
    Math.min(
        SUPERVISOR_ORPHAN_MAX_MS,
        Math.max(floorMs, (leaseSeconds * MS_PER_SECOND) / SUPERVISOR_ORPHAN_LEASE_SHARE)
    );

/**
 * Why the orphan floor, the step long poll and the lease cannot all hold, or null. The floor outlasts the long poll
 * by `SUPERVISOR_ORPHAN_SLACK_MS` (else a live driver reads as lost between two answers); and, where a lane lowered
 * the floor (`lowered`), the lease outlasts the orphan bound plus one heartbeat (else a lost driver's group can end
 * after its lease did). The production floor is the contract the default leases were sized for, not rechecked.
 */
export function orphanConfigFault(
    config: { leaseSeconds: number; orphanMinMs: number; stepWaitMs: number },
    lowered: boolean
): string | null {
    if (config.orphanMinMs < config.stepWaitMs + SUPERVISOR_ORPHAN_SLACK_MS)
        return `DRIVER_ORPHAN_MIN_MS=${config.orphanMinMs} must outlast DRIVER_STEP_WAIT_MS=${config.stepWaitMs} by ${SUPERVISOR_ORPHAN_SLACK_MS} ms, or a live driver reads as lost between two answers`;
    const leaseMs = config.leaseSeconds * MS_PER_SECOND;
    const bound = orphanBoundOf(config.leaseSeconds, config.orphanMinMs);
    const beat = Math.floor(leaseMs / SUPERVISOR_HEARTBEAT_DIVISOR);
    if (lowered && bound + beat > leaseMs)
        return `DRIVER_LEASE_SECONDS=${config.leaseSeconds} must outlast the orphan bound (${bound} ms, floor DRIVER_ORPHAN_MIN_MS) plus one heartbeat (${beat} ms), or a lost driver's group can end after its lease`;
    return null;
}
/**
 * What a released group (its agent went) waits for a newer holder on top of the lease: the
 * next claim must find the group, learn it is released and write its binding, which a driver that
 * lost its lease only then stops hanging up on. `takeoverBoundMs` is the lease plus this. The
 * default of DRIVER_REBIND_GRACE_MS (driver/src/config.ts).
 */
export const SUPERVISOR_REBIND_GRACE_MS = 240_000;
/** What a taken-over run's supervisor has, after its rebind is written, to first poll the new endpoint. */
export const SUPERVISOR_REBIND_DELIVERY_MS = 150_000;
/**
 * What the kubelet's (or docker's) backstop allows on top of the run budget for the steps a task
 * group serves before and after its agent — the sync, the gates, the helpers, the publish. The
 * driver ends the group itself well before; this only bounds a group the driver forgot.
 */
export const SUPERVISOR_STEPS_MS = 7_200_000;

/**
 * The supervisor's exit statuses; `EXIT` of supervisor.cjs. 124 echoes `timeout(1)`, as the gates' deadline does.
 * 75 (`EX_TEMPFAIL`) is a group whose driver was lost before it released the agent: the Job must not
 * complete, or the next claim would adopt a run that never happened as a finished one.
 */
export const SUPERVISOR_EXIT = { finalized: 0, deadline: 124, failed: 70, lost: 75 } as const;
/** Why a group whose supervisor exited `SUPERVISOR_EXIT.lost` is an interruption, in both executors' words. */
export const DRIVER_LOST_LOSS = 'the task supervisor lost its driver before the agent was released';

/**
 * The supervisor's environment names. Only the supervisor container carries the control pair and the
 * two tokens it relays under — the agent's (`agentToken`) and the transcript exporter's
 * (`exportToken`): the agent's proxy and the exporter reach the holder through its sockets and hold none.
 */
export const SUPERVISOR_ENV = {
    controlUrl: 'SUPERVISOR_CONTROL_URL',
    controlToken: 'SUPERVISOR_CONTROL_TOKEN',
    agentToken: 'SUPERVISOR_AGENT_TOKEN',
    exportToken: 'SUPERVISOR_EXPORT_TOKEN',
    gatewayToken: 'SUPERVISOR_GATEWAY_TOKEN',
    gatewayUrl: 'SUPERVISOR_GATEWAY_URL',
    controlMs: 'SUPERVISOR_CONTROL_MS',
    deadlineMs: 'SUPERVISOR_DEADLINE_MS',
    drainMs: 'SUPERVISOR_DRAIN_MS',
    orphanMs: 'SUPERVISOR_ORPHAN_MS',
    stepWaitMs: 'SUPERVISOR_STEP_WAIT_MS',
    takeoverMs: 'SUPERVISOR_TAKEOVER_MS',
    /** The wall-clock bound of one relayed finish pass (`finishRelayBoundMs`); absent with no end-of-run gate. */
    finishRelayMs: 'SUPERVISOR_FINISH_RELAY_TIMEOUT_MS',
    exports: 'SUPERVISOR_EXPORTS',
    agentless: 'SUPERVISOR_AGENTLESS',
    gate: 'SUPERVISOR_GATE',
    reviewer: 'SUPERVISOR_REVIEWER',
    // The claim this supervisor's binding belongs to, and the file a newer holder names itself in.
    claimSeq: 'SUPERVISOR_CLAIM_SEQ',
    bindingFile: 'SUPERVISOR_BINDING_FILE',
    /** The attempt's checkpoint at finalize: the script by content, and the tree it works on. */
    /** The hardened `git` every step runs (scripts/git-harden.cjs), by content. */
    gitHardenScript: 'SUPERVISOR_GIT_HARDEN_SCRIPT',
    checkpointScript: 'SUPERVISOR_CHECKPOINT_SCRIPT',
    checkpointCheckout: 'SUPERVISOR_CHECKPOINT_CHECKOUT',
    checkpointBranch: 'SUPERVISOR_CHECKPOINT_BRANCH',
    checkpointBase: 'SUPERVISOR_CHECKPOINT_BASE',
    checkpointStart: 'SUPERVISOR_CHECKPOINT_START',
    checkpointDir: 'SUPERVISOR_CHECKPOINT_DIR',
    checkpointOpencodeDb: 'SUPERVISOR_CHECKPOINT_OPENCODE_DB',
    checkpointMs: 'SUPERVISOR_CHECKPOINT_MS',
    replayDiffScript: 'SUPERVISOR_REPLAY_DIFF_SCRIPT',
    replayDiffCheckout: 'SUPERVISOR_REPLAY_DIFF_CHECKOUT',
    replayDiffStart: 'SUPERVISOR_REPLAY_DIFF_START',
    replayDiffDir: 'SUPERVISOR_REPLAY_DIFF_DIR',
    resultBundleMs: 'SUPERVISOR_RESULT_BUNDLE_MS',
    replayDiffMs: 'SUPERVISOR_REPLAY_DIFF_MS',
} as const;

/** Where a newer holder names itself to a live supervisor: a file only the supervisor container mounts. */
export const SUPERVISOR_BINDING = { volume: 'ctl-binding', dir: `${CTL_ROOT}/binding`, file: 'binding.json' } as const;
export const SUPERVISOR_BINDING_PATH = `${SUPERVISOR_BINDING.dir}/${SUPERVISOR_BINDING.file}`;
/** What the binding file holds: a supervisor follows it only to a strictly newer `claimSeq`. */
export interface SupervisorBinding {
    claimSeq: number;
    url: string;
    token: string;
    agentToken: string;
    exportToken: string;
    /** The claim's lease token: the agent's helpers read it from the supervisor, never from an env fixed at creation. */
    leaseToken: string;
    /** The gateway pair of this claim: the agent's helpers read it from the supervisor, never from an env fixed at creation. Both or neither. */
    gatewayToken?: string;
    gatewayUrl?: string;
}

/** The names that carry the run-control credentials: only the supervisor container receives one. */
export const SUPERVISOR_CREDENTIAL_NAMES: readonly string[] = [
    SUPERVISOR_ENV.controlUrl,
    SUPERVISOR_ENV.controlToken,
    SUPERVISOR_ENV.agentToken,
    SUPERVISOR_ENV.exportToken,
    SUPERVISOR_ENV.gatewayToken,
];

/** The container names of a run's pod, and the docker group's name suffixes. */
export const SUPERVISOR_CONTAINER = 'supervisor';
export const AGENT_CONTAINER = 'agent';
export const EXPORTER_CONTAINER = 'exporter';
/** The declared gate image's container, beside the supervisor in a group whose checkout declares gates or setup. */
export const GATE_CONTAINER = 'gate';
/** The reviewer container, beside the supervisor in a group whose claim lists reviewer profiles. */
export const REVIEWER_CONTAINER = 'reviewer';

/**
 * The mailboxes a group holds, on both executors: the review mailbox only where a reviewer container is, the checkout
 * only for a run with a protected one.
 */
export const mailboxesOf = (reviewing: boolean, protectedCheckout: boolean): Mailbox[] =>
    Object.values(MAILBOXES).filter(
        (box) => (reviewing || box !== MAILBOXES.review) && (protectedCheckout || box !== MAILBOXES.checkout)
    );
