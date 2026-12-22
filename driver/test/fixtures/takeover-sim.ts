/**
 * A compressed world for driver loss, takeover and adoption. Real: the claim loop, the gate
 * server and step broker (the supervisor's control endpoint), `supervisor.cjs` and the binding it
 * follows, `settleEnd`'s callers, the takeover and adoption decisions of `loop-adopt.ts`. Played:
 * the board (`server/src/db/jobs/job-store-claim.ts` semantics, copied as shapes: a claim of an expired
 * lease records the interruption and moves the claim sequence; a heartbeat or complete under the
 * current token holds; a staged conclusion of an expired lease commits), the cluster (a group is a
 * supervisor in this process; its binding Secret reaches the mounted file `refreshMs` after a
 * rebind, as the kubelet's refresh does), and the agent (a file in the group's mailbox).
 */
import { randomUUID } from 'node:crypto';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AskedQuestion, Board, BoardJob } from '../../src/board/board.js';
import { BoardHttpError } from '../../src/board/board-retry.js';
import { envFileBody } from '../../src/claim.js';
import { createSupervisedGateManager } from '../../src/gates/gate-manager.js';
import { createGateServer } from '../../src/gates/gates.js';
import { killedOutcome } from '../../src/k8s/k8s-kill.js';
import { createKillLedger } from '../../src/kill-ledger.js';
import { createLoop, type Loop } from '../../src/loop/loop.js';
import { type AdoptedRun, type LiveRun, ownGroup, type Read, type Runner } from '../../src/runner.js';
import { createStepBroker, StepChannelClosed } from '../../src/step-control.js';
import {
    type GateStepRequest,
    orderFinish,
    orderGo,
    runGateStep,
    stepHostOf,
    stepRequest,
    submitStep,
} from '../../src/supervisor/supervised-steps.js';
import {
    AGENT_MAILBOX_DIR,
    finalReportOf,
    GATE_FILES,
    MAILBOX_FILES,
    MAILBOXES,
    SUPERVISOR_ENV,
    SUPERVISOR_RELEASED_LINE,
    SUPERVISOR_SERVED_LINE,
    type StepResult,
} from '../../src/supervisor-contract.js';
import { StartupRefused } from '../../src/startup-cause.js';
import { reportFinalized } from '../../src/termination.js';
import { loadDriverConfig } from '../../src/config.js';
import { RUN_CONTROL_POLL_MS } from '../../src/supervisor-contract.js';
import {
    bindingBody,
    orphanBoundMs,
    supervisorLiterals,
    takeoverBoundMs,
} from '../../src/supervisor/supervisor-plan.js';
import { StallWatch } from './host-stall.js';
import { config as baseConfig, job as baseJob, ok, stubBoard, stubRunner } from './loop-stubs.js';
import { stopSupervisorsOf, superviseTracked } from './supervisor-tracker.js';

process.env.SUPERVISOR_NO_MAIN = '1';
const supervisor = createRequire(import.meta.url)('../../src/scripts/supervisor.cjs') as {
    supervise(env: Record<string, string>, log: (line: string) => void): Promise<number>;
};

/** What a deleted pod's supervisor is pointed at (`deleteGroup`): a holder newer than any claim, on a port nothing listens on. */
const GONE_BINDING = bindingBody({
    claimSeq: Number.MAX_SAFE_INTEGER,
    url: 'http://127.0.0.1:9',
    token: 'gone',
    agentToken: 'gone',
    exportToken: 'gone',
    leaseToken: 'gone',
});

export interface Timing {
    leaseSeconds: number;
    rebindGraceMs: number;
    /** The kubelet's Secret refresh into the mounted binding file (2 x its sync period). */
    refreshMs: number;
    /** The supervisor's orphan bound before release (the production floor, scaled). */
    orphanMs: number;
    /** The supervisor's poll of its driver (`RUN_CONTROL_POLL_MS`, scaled). */
    controlMs: number;
    /** The driver's claim poll. */
    pollMs: number;
    /** The supervisor's own tick (`SUPERVISOR_TICK_MS`); the default is a fast one for a few runs at a time. */
    tickMs?: number;
    /** The `GET /step` long poll (`DRIVER_STEP_WAIT_MS`); the production 15 s where unset. */
    stepWaitMs?: number;
}

/** The kind lane's timing (lease 45, grace 20, sync 5) divided by `by`; the lease stays whole seconds. */
export const scaled = (by: number): Timing => ({
    leaseSeconds: Math.max(1, Math.round(45 / by)),
    rebindGraceMs: Math.round(20_000 / by),
    refreshMs: Math.round(10_000 / by),
    orphanMs: Math.round(30_000 / by),
    controlMs: Math.round(5_000 / by),
    pollMs: Math.round(5_000 / by),
});

/**
 * The kind lane's 15 s lease in real time, not divided down: the orphan bound, long poll and heartbeat come from
 * the production derivation (`loadDriverConfig` and `orphanBoundMs`) at the lane's `DRIVER_*` values, so a floor the lease
 * cannot hold throws here rather than passing a hand-copied number. The rebind grace is the lane's 30 s floor and the
 * refresh two 5 s kubelet syncs; the control and claim polls keep their production 5 s.
 */
export const lane15 = (): Timing => {
    const config = loadDriverConfig({
        DRIVER_LEASE_SECONDS: '15',
        DRIVER_ORPHAN_MIN_MS: '10000',
        DRIVER_STEP_WAIT_MS: '2000',
        DRIVER_REBIND_GRACE_MS: '30000',
    });
    return {
        leaseSeconds: config.leaseSeconds,
        rebindGraceMs: config.rebindGraceMs,
        refreshMs: 10_000,
        orphanMs: orphanBoundMs(config),
        controlMs: RUN_CONTROL_POLL_MS,
        pollMs: config.pollMs,
        stepWaitMs: config.stepWaitMs,
    };
};

export const TOOK_OVER = 'took over the running agent of claim 1, whose driver was lost';
export const ADOPTED = 'adopted the finished runner of claim 1, whose driver was lost';

const never = new Promise<never>(() => {});
export const nap = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface Group {
    lease: string;
    claimSeq: number;
    root: string;
    file: string;
    logs: string[];
    exit: number | null;
    done: Promise<number>;
    secretWrites: number;
    /** The node a cluster model placed the pod on; null while it is Pending (or when no cluster is modelled). */
    node: string | null;
    /** The control tokens the supervisor has answered to (its own, then each holder's after a rebind). */
    tokens: Set<string>;
    /** Starts the supervisor: at creation without a cluster, once the pod is placed and up with one. */
    start: () => void;
    /** Resolves when the pod is gone (deleted, evicted, its node drained). */
    gone: Promise<void>;
    markGone: () => void;
}

export interface Row {
    id: string;
    /** A verdict's status as reported (or as staged by a driver lost after staging). */
    status: 'queued' | 'running' | 'succeeded' | 'failed' | 'dead';
    /** The verdict's exit code; null until one is in. */
    exitCode: number | null;
    claimSeq: number;
    leaseToken: string | null;
    leaseExpiresAt: number;
    /** `at` is when the board recorded it; `since` is the start of the silence it answers (the lease's last renewal); both in the board's time (`Sim.now`). */
    interruptions: { claimSeq: number; reason: string; at: number; since: number }[];
    staged: { lease: string; result: unknown } | null;
    checkpoints: { runClaimSeq: number; phase: string; tree: string | null; result: unknown }[];
    /** The agent's questions, each bound to the lease that last asked it (`job-store-questions.ts`). */
    questions: { id: string; lease: string; asks: number; answers: Record<string, string> | null }[];
    output: string;
}

export class Driver {
    dead = false;
    /** Settles when the driver is killed: what waited on its calls (a handover) has nothing left to settle on. */
    markKilled: () => void = () => {};
    readonly killed = new Promise<void>((resolve) => {
        this.markKilled = resolve;
    });
    /** A driver pod gone from its node (a kill, a drain) keeps nothing: calls made after it never come back. */
    loop!: Loop;
    server?: ReturnType<typeof createGateServer>;
    constructor(
        readonly name: string,
        readonly steps = createStepBroker()
    ) {}
}

/** The job's declaration when `closingGate`: one gate the driver runs once the agent has exited. */
const CLOSING_GATE: Pick<BoardJob, 'repo' | 'gates'> = {
    repo: 'Bellows-AI/bellows',
    gates: { image: 'node:24', gates: [{ name: 'verify', command: 'verify-it' }] },
};

/** The job's declaration when `gated`: one gate only the agent asks for, so no end-of-run pass runs it. */
const ON_DEMAND_GATE: Pick<BoardJob, 'repo' | 'gates'> = {
    repo: 'Bellows-AI/bellows',
    gates: { image: 'node:24', gates: [{ name: 'verify', command: 'verify-it', onDemand: true }] },
};

export class Sim {
    readonly dirs: string[] = [];
    readonly logs: string[] = [];
    readonly groups = new Map<string, Group>();
    readonly row: Row;
    readonly config;
    readonly drivers: Driver[] = [];
    /** Binding refreshes not yet delivered; the teardown cancels them before it removes the mounts. */
    private readonly refreshes = new Set<NodeJS.Timeout>();
    /** What the publish step of a group waits on: a file the test touches. */
    readonly latch: string;
    /** Held until the test opens it: the attempt has a group but no `go` yet (the setup is running). */
    goGate: Promise<void> = Promise.resolve();
    sweptAt: { exit: number | null }[] = [];
    spawned = 0;
    agentRuns = 0;
    publishes = 0;
    /** The claim of every publish step that returned (the latch was open). */
    readonly published: number[] = [];
    /** Every claim sequence the board handed out, in order. */
    readonly claimSeqs: number[] = [];
    /** Every lease the board handed out, in order: the pairs the task held. */
    readonly heldLeases: string[] = [];
    /** Kubernetes: false holds every binding Secret refresh back from the mount (the kubelet never delivers it). */
    deliverBindings = true;
    /** What the driver itself ended (`Runner.kill`), with whether its claim still held and was unexpired. */
    readonly driverKills: { claimSeq: number; held: boolean; unexpired: boolean }[] = [];
    /** A cluster model: places a new group's pod (a node, or null for Pending) and starts it later. */
    place?: (group: Group) => string | null;
    /** A fault on one board call: the ms it takes to fail (0: at once), as a request timeout would; undefined: none. */
    boardFault?: ((op: string) => number | undefined) | undefined;
    /** The drivers whose credential the operator revoked: the process runs on, and the board answers it 401. */
    readonly revoked = new Set<Driver>();

    /** Whether the job declares one on-demand gate, run by whichever driver holds the claim (`gateRuns`). */
    readonly gated: boolean;
    /**
     * How a run this process abandoned answers its caller: kubernetes ends its poll as a killed run
     * (`killedOutcome`), docker's followed log errors and the run rejects.
     */
    readonly executor: 'kubernetes' | 'docker';
    /** Every group a driver ended (`Runner.finish`), with whether its agent was still running then. */
    readonly finished: { claimSeq: number; agentRunning: boolean }[] = [];
    /**
     * Whether the job declares one gate the driver runs after the agent, as a step the real supervisor hands to the
     * group's gate container. The container's loop is played (`playGates`): `gate-loop.sh` kills every process of its uid.
     */
    readonly closingGate: boolean;
    /** Every gate request a group's gate container took, by the claim whose group it is. */
    readonly gateStarts: { claimSeq: number }[] = [];
    /** What a played gate waits on: it answers `passed` once this is set. */
    gateOpen = false;
    private readonly gateLoop: NodeJS.Timeout | undefined;
    /** Every gate run a driver's gate manager executed, with the driver that ran it. */
    readonly gateRuns: { driver: string; command: string }[] = [];
    /** The env file the docker writer renders for each agent run a driver started (what the agent's process would hold). */
    readonly runnerEnvs: { driver: string; body: string }[] = [];

    /** The loop's stalls: they are the host's, so the board's clock leaves them out unless `wallClock` keeps them in. */
    readonly host = new StallWatch();
    /**
     * The board's time. Default: loop time, which a host stall does not advance, because a stall freezes the board,
     * the drivers and the supervisors alike; a lease is judged against time something could have run in. The gremlin
     * passes `wallClock` to let a stall cost the lease, as it does a driver whose board is a separate process.
     */
    readonly now: () => number;

    constructor(
        readonly t: Timing,
        opts: { wallClock?: boolean; gated?: boolean; closingGate?: boolean; executor?: 'kubernetes' | 'docker' } = {}
    ) {
        this.gated = Boolean(opts.gated);
        this.closingGate = Boolean(opts.closingGate);
        if (this.closingGate) this.gateLoop = setInterval(() => this.playGates(), 20);
        this.executor = opts.executor ?? 'kubernetes';
        this.now = opts.wallClock ? Date.now : this.host.loopNow;
        this.config = {
            ...baseConfig(),
            leaseSeconds: t.leaseSeconds,
            rebindGraceMs: t.rebindGraceMs,
            pollMs: t.pollMs,
            ...(t.stepWaitMs === undefined ? {} : { stepWaitMs: t.stepWaitMs }),
        };
        const dir = mkdtempSync(join(tmpdir(), 'takeover-sim-'));
        this.dirs.push(dir);
        this.latch = join(dir, 'publish.go');
        this.row = {
            id: baseJob(1).id,
            status: 'queued',
            exitCode: null,
            claimSeq: 0,
            leaseToken: null,
            leaseExpiresAt: 0,
            interruptions: [],
            staged: null,
            checkpoints: [],
            questions: [],
            output: '',
        };
    }

    log = (who: string) => (m: string) => this.logs.push(`[${who}] ${m}`);
    text = () => this.logs.join('\n');

    /** `expire_claim_one`: the live lease of the current claim is expired at once. */
    expireLease = () => {
        this.renewed = this.now();
        this.row.leaseExpiresAt = this.now() - 1000;
    };
    /** Claims answer nothing: a replacement is absent, and the old driver's own claim poll cannot beat its heartbeat. */
    claimsOff = false;
    release = () => writeFileSync(this.latch, 'go');
    pubRuns = () => (existsSync(`${this.latch}.runs`) ? readFileSync(`${this.latch}.runs`, 'utf8').length / 2 : 0);
    brief = () => `${this.row.status}|${this.row.interruptions.length}|${this.row.interruptions[0]?.claimSeq ?? ''}`;

    // ---- the board ----

    private take(): BoardJob {
        const r = this.row;
        r.claimSeq += 1;
        this.claimSeqs.push(r.claimSeq);
        r.status = 'running';
        r.leaseToken = randomUUID();
        this.heldLeases.push(r.leaseToken);
        r.leaseExpiresAt = this.now() + this.t.leaseSeconds * 1000;
        this.renewed = this.now();
        const continues = r.interruptions.at(-1)?.claimSeq === r.claimSeq - 1;
        return {
            ...baseJob(1),
            ...(this.gated ? ON_DEMAND_GATE : {}),
            ...(this.closingGate ? CLOSING_GATE : {}),
            id: r.id,
            claimSeq: r.claimSeq,
            leaseToken: r.leaseToken,
            leaseExpiresAt: new Date(r.leaseExpiresAt).toISOString(),
            continuesInterrupted: continues,
        };
    }

    /** When the live lease was last renewed (a claim or a heartbeat), whatever `expireLease` did to its expiry since. */
    private renewed = 0;
    private readonly silence = () => ({ at: this.now(), since: this.renewed });

    readonly holds = (claimed: BoardJob) => this.row.status === 'running' && this.row.leaseToken === claimed.leaseToken;

    /** The verdict lands as reported: its status and exit code, never a success the driver did not report. */
    private settle(result: unknown) {
        const { status, exitCode } = result as { status?: string; exitCode?: number | null };
        this.row.status = status === 'succeeded' ? 'succeeded' : 'failed';
        this.row.exitCode = exitCode ?? null;
    }

    /** The board's calls with no driver in between: a scenario that needs one call at one instant. */
    readonly directBoard = () => this.boardImpl();

    private boardImpl(): Partial<Board> {
        const r = this.row;
        const hold = (claimed: BoardJob) => (this.holds(claimed) ? ('held' as const) : ('lost' as const));
        return {
            claim: async () => {
                if (this.claimsOff) return null;
                if (r.status === 'queued') return this.take();
                if (r.status !== 'running' || r.leaseExpiresAt > this.now()) return null;
                if (r.staged && r.staged.lease === r.leaseToken) {
                    r.interruptions.push({
                        claimSeq: r.claimSeq,
                        reason: 'the driver was lost after staging',
                        ...this.silence(),
                    });
                    this.settle(r.staged.result);
                    return null;
                }
                r.interruptions.push({ claimSeq: r.claimSeq, reason: 'lease expired', ...this.silence() });
                return this.take();
            },
            heartbeat: async (claimed) => {
                if (!this.holds(claimed)) return 'lost';
                r.leaseExpiresAt = this.now() + this.t.leaseSeconds * 1000;
                this.renewed = this.now();
                const answeredQuestions = r.questions.flatMap((q) =>
                    q.lease === r.leaseToken && q.answers ? [{ questionId: q.id, answers: q.answers }] : []
                );
                return { result: 'held', cancelRequested: false, answeredQuestions };
            },
            question: async (claimed, id) => {
                if (!this.holds(claimed)) return 'lost';
                // The stored question asked again under the claim that took over is bound to that claim.
                const known = r.questions.find((q) => q.id === id);
                if (known) {
                    known.asks += 1;
                    if (!known.answers) known.lease = claimed.leaseToken;
                } else r.questions.push({ id, lease: claimed.leaseToken, asks: 1, answers: null });
                return 'held';
            },
            progress: async (claimed) => hold(claimed),
            session: async (claimed) => hold(claimed),
            gates: async (claimed) => hold(claimed),
            interrupt: async (claimed, interruption) => {
                if (!this.holds(claimed)) return 'lost';
                // An adopted earlier attempt is recorded once (the claim that superseded it already did).
                const seq = interruption.claimSeq ?? claimed.claimSeq;
                if (!r.interruptions.some((i) => i.claimSeq === seq))
                    r.interruptions.push({
                        claimSeq: seq,
                        reason: interruption.reason,
                        at: this.now(),
                        since: this.renewed,
                    });
                if (interruption.release) r.status = 'queued';
                return 'held';
            },
            stageConclusion: async (claimed, result) => {
                if (!this.holds(claimed)) return 'lost';
                r.staged = { lease: claimed.leaseToken, result };
                return 'held';
            },
            complete: async (claimed, result) => {
                if (!this.holds(claimed)) return { state: 'lost', reclaimId: null };
                this.settle(result);
                r.output = String((result as { output?: string }).output ?? '');
                return { state: 'held', reclaimId: null };
            },
            phaseCheckpoint: async (claimed, checkpoint) => {
                if (!this.holds(claimed)) return 'lost';
                r.checkpoints.push(structuredClone(checkpoint) as Row['checkpoints'][number]);
                return 'ok';
            },
            phaseCheckpoints: async (_claimed, runClaimSeq) =>
                r.checkpoints.filter((c) => c.runClaimSeq === runClaimSeq) as never,
        };
    }

    /** One driver's view of the board: a dead driver's calls never come back. */
    private boardFor(d: Driver): Board {
        const base = stubBoard([]).board;
        const impl = { ...base, ...this.boardImpl() } as unknown as Record<string, unknown>;
        return new Proxy(impl, {
            get: (target, key: string) => {
                const v = target[key];
                if (typeof v !== 'function') return v;
                return (...a: unknown[]) => {
                    if (d.dead) return never;
                    // The board's answer to a revoked driver credential, on every worker route alike.
                    if (this.revoked.has(d)) {
                        return Promise.reject(
                            new BoardHttpError(401, `board ${key} answered 401: Invalid worker token`)
                        );
                    }
                    const fault = this.boardFault?.(key);
                    if (fault !== undefined)
                        return nap(fault).then(() => Promise.reject(new Error(`board ${key}: injected fault`)));
                    const out = (v as (...x: unknown[]) => unknown)(...a);
                    Promise.resolve(out).then(
                        (r) => this.logs.push(`<${d.name} board.${key} ${JSON.stringify(r)?.slice(0, 80)}>`),
                        () => undefined
                    );
                    return out;
                };
            },
        }) as unknown as Board;
    }

    // ---- the cluster ----

    groupOf(job: BoardJob): Group | undefined {
        return this.groups.get(ownGroup(job).leaseToken);
    }

    ensureGroup(job: BoardJob): Group {
        const have = this.groupOf(job);
        if (have) return have;
        const root = mkdtempSync(join(tmpdir(), 'takeover-group-'));
        this.dirs.push(root);
        for (const box of Object.values(MAILBOXES))
            mkdirSync(join(root, box.path.split('/').pop()!), { recursive: true });
        const file = join(root, 'binding.json');
        const logs: string[] = [];
        const env: Record<string, string> = {
            FACTORY_CTL_ROOT: root,
            SUPERVISOR_TICK_MS: String(this.t.tickMs ?? 20),
            SUPERVISOR_AGENT_START_MS: '3600000',
            SUPERVISOR_AGENT_LOST_MS: '3600000',
            ...Object.fromEntries(supervisorLiterals(this.config, job, { exporting: false, gated: this.closingGate })),
            SUPERVISOR_BINDING_FILE: file,
            SUPERVISOR_ORPHAN_MS: String(this.t.orphanMs),
            SUPERVISOR_CONTROL_MS: String(this.t.controlMs),
            ...(job.supervisorEnv ?? {}),
        };
        const group: Group = {
            lease: job.leaseToken,
            claimSeq: job.claimSeq,
            root,
            file,
            logs,
            exit: null,
            done: never,
            secretWrites: 0,
            node: null,
            tokens: new Set([job.supervisorEnv?.[SUPERVISOR_ENV.controlToken] ?? '']),
            start: () => undefined,
            gone: never,
            markGone: () => undefined,
        };
        group.gone = new Promise<void>((resolve) => (group.markGone = resolve));
        let started = false;
        group.start = () => {
            if (started || this.groups.get(job.leaseToken) !== group) return;
            started = true;
            group.done = superviseTracked(supervisor, env, (line) => logs.push(line), { scope: this }).then(
                (code) => (group.exit = code)
            );
        };
        this.groups.set(job.leaseToken, group);
        this.spawned += 1;
        // Without a cluster model the pod is up at once; with one it starts when it is placed and up.
        if (!this.place) group.start();
        else group.node = this.place(group);
        return group;
    }

    /**
     * Kubernetes: `kubectl patch secret`, visible in the mounted file after the kubelet's refresh. Docker: the binding
     * written into the group at once (`rebindGroup`'s `docker exec`).
     */
    rebind(lease: string, body: string) {
        const group = this.groups.get(lease);
        if (!group) return;
        group.secretWrites += 1;
        group.tokens.add((JSON.parse(body) as { token: string }).token);
        if (this.executor === 'docker') {
            writeFileSync(group.file, body);
            return;
        }
        if (!this.deliverBindings) return;
        // A pod deleted meanwhile has no mount for the refresh to reach.
        const refresh = setTimeout(() => {
            this.refreshes.delete(refresh);
            if (this.groups.get(lease) === group) writeFileSync(group.file, body);
        }, this.t.refreshMs);
        this.refreshes.add(refresh);
    }

    /** The agent container ends on its own. */
    agentExits(group: Group, code = 0) {
        writeFileSync(join(group.root, 'out', AGENT_MAILBOX_DIR, MAILBOX_FILES.agentExit), `${code}\n`);
    }

    /** One turn of every live group's gate container over the gate mailbox (`scripts/gate-loop.sh`): one request at a time. */
    private playGates() {
        for (const group of this.groups.values()) {
            const at = (...parts: string[]) => join(group.root, 'gate', ...parts);
            for (const dir of [GATE_FILES.requests, GATE_FILES.running, GATE_FILES.done])
                mkdirSync(at(dir), { recursive: true });
            writeFileSync(at(GATE_FILES.alive), '');
            let [id] = readdirSync(at(GATE_FILES.running));
            if (!id) {
                [id] = readdirSync(at(GATE_FILES.requests));
                if (!id) continue;
                renameSync(at(GATE_FILES.requests, id), at(GATE_FILES.running, id));
                this.gateStarts.push({ claimSeq: group.claimSeq });
            }
            const cancelled = existsSync(at(GATE_FILES.running, id, GATE_FILES.cancel));
            if (!this.gateOpen && !cancelled) continue;
            writeFileSync(at(GATE_FILES.running, id, GATE_FILES.output), cancelled ? 'killed' : 'ok');
            writeFileSync(at(GATE_FILES.running, id, GATE_FILES.exit), `${cancelled ? 137 : 0}\n`);
            renameSync(at(GATE_FILES.running, id), at(GATE_FILES.done, id));
        }
    }

    /** The agent asks through its mailbox, as the AskUserQuestion bridge does. */
    agentAsks(group: Group, questionId: string, questions: AskedQuestion[]) {
        const file = join(group.root, 'out', AGENT_MAILBOX_DIR, MAILBOX_FILES.questions, `${questionId}.json`);
        writeFileSync(`${file}.tmp`, JSON.stringify({ questionId, questions }));
        renameSync(`${file}.tmp`, file);
    }

    /** What the agent reads of its question: the supervisor's answer file, or null while there is none. */
    agentReads(group: Group, questionId: string): unknown {
        const file = join(group.root, 'in', AGENT_MAILBOX_DIR, MAILBOX_FILES.answers, `${questionId}.json`);
        return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    }

    /** A member's answer: taken only while the question is bound to the live claim (a dead lease's reads closed). */
    answer(questionId: string, answers: Record<string, string>): boolean {
        const q = this.row.questions.find((x) => x.id === questionId);
        if (!q || q.answers || q.lease !== this.row.leaseToken) return false;
        q.answers = answers;
        return true;
    }

    released = (g: Group) => g.logs.includes(SUPERVISOR_RELEASED_LINE);
    served = (g: Group) => g.logs.includes(SUPERVISOR_SERVED_LINE);

    /** The pod is gone: the supervisor stops answering anything. */
    deleteGroup(g: Group) {
        g.logs.push('POD DELETED');
        // The supervisor runs in this process and has no process to kill, so it is cut off from every holder instead: a
        // binding naming a newer one nobody answers for. A pod that is gone follows no later rebind and serves no one.
        writeFileSync(g.file, GONE_BINDING);
        this.groups.delete(g.lease);
        this.deleted.push(g);
        // The supervisor is gone with its pod: whatever waits on it, the report or a step, is released at once.
        for (const d of this.drivers) for (const token of g.tokens) d.steps.release(token);
        g.markGone();
    }
    readonly deleted: Group[] = [];

    // ---- a driver ----

    runnerFor(d: Driver): Runner {
        const host = stepHostOf({ config: this.config, steps: d.steps });
        const sim = this;
        const base = stubRunner(async () => ok());
        const groupJob = (j: BoardJob) => ownGroup(j);
        // The executors' own ledger (`createKillLedger`): what this process abandoned, as the runner keys it.
        const ledger = createKillLedger({ write: async () => {} });
        return Object.assign(base, {
            async runGate(job: BoardJob, gate: GateStepRequest, signal?: AbortSignal): Promise<StepResult> {
                sim.gateRuns.push({ driver: d.name, command: gate.command });
                if (sim.closingGate) return runGateStep(host, job, gate, signal);
                return { exitCode: 0, stdout: `ran on driver ${d.name}`, stderr: '', timedOut: false };
            },
            async syncCheckout(job: BoardJob) {
                const created = !sim.groupOf(job);
                const group = sim.ensureGroup(job);
                const token = job.supervisorEnv?.[SUPERVISOR_ENV.controlToken] ?? '';
                if (created) d.steps.attach(token);
                // `awaitSupervisor` (driver/src/k8s/k8s-group.ts): a new pod is waited on until its supervisor first pulls; a
                // pod gone before that is an infrastructure loss at once, not a wait for the bound (k8s-group.test.ts).
                if (created) {
                    const gone = group.gone.then(() => true);
                    while (!d.dead && !d.steps.contacted(token)) {
                        if (await Promise.race([gone, nap(20).then(() => false)]))
                            throw new StartupRefused(
                                'the runner pod was deleted before its supervisor came up (EvictionByEvictionAPI: Eviction API: evicting)',
                                'transient'
                            );
                    }
                }
                return { ok: true, reason: null };
            },
            async run(job: BoardJob) {
                const resumed = Boolean(job.groupLease);
                // A run taken over from a pod that is gone has nothing to follow: the Job vanished under it.
                if (resumed && !sim.groupOf(job))
                    return ok({
                        exitCode: 1,
                        output: '',
                        infraLoss:
                            'the runner pod was deleted before it exited (EvictionByEvictionAPI: Eviction API: evicting)',
                    });
                const group = sim.ensureGroup(job);
                const token = job.supervisorEnv?.[SUPERVISOR_ENV.controlToken] ?? '';
                sim.runnerEnvs.push({ driver: d.name, body: envFileBody(job) });
                if (!resumed) {
                    await sim.goGate;
                    sim.agentRuns += 1;
                    await orderGo(host, job);
                }
                const reported = d.steps.awaitReport(token);
                reported.catch(() => undefined);
                // The executor's poll (k8s) or followed log (docker) ends when this process abandons the attempt.
                const left = ledger.abandoned(ownGroup(job));
                const abandoned = new Promise<'abandoned'>((resolve) => {
                    if (left.aborted) resolve('abandoned');
                    else left.addEventListener('abort', () => resolve('abandoned'), { once: true });
                });
                const outcome = await Promise.race([reported, group.gone.then(() => null), abandoned]);
                if (outcome === 'abandoned') {
                    if (sim.executor === 'kubernetes') return killedOutcome();
                    throw new Error(`following the log of claim ${group.claimSeq} ended with a signal`);
                }
                if (outcome === null) {
                    // The pod went away under a live driver: the platform's words, as the k8s poll reads them.
                    return ok({
                        exitCode: 1,
                        output: '',
                        infraLoss:
                            'the runner pod was deleted before it exited (EvictionByEvictionAPI: Eviction API: evicting)',
                    });
                }
                return {
                    exitCode: outcome.agentExit ?? 1,
                    output: `agent of claim ${group.claimSeq}`,
                    timedOut: false,
                    started: true,
                };
            },
            async publishGit(job: BoardJob) {
                sim.publishes += 1;
                const own = sim.groupOf(job);
                // A group that is over serves nothing: the publish of an adopted run is a fresh group's, not played here.
                const result = {
                    ok: true,
                    published: true,
                    branch: 'b',
                    prUrl: 'https://example.test/pull/1',
                    reason: null,
                };
                // The publish is a step of the task pod: a pod that is gone serves none, and the loop reads that as a loss.
                // A pod this claim had and lost serves none; an adopted run never had one, and the runner makes a fresh group.
                if (!own) {
                    if (sim.deleted.some((g) => g.lease === ownGroup(job).leaseToken))
                        throw new StepChannelClosed('the publish');
                    return result;
                }
                if (own.exit !== null) return result;
                const wait = `echo x >> ${sim.latch}.runs; while [ ! -e ${sim.latch} ]; do sleep 0.05; done`;
                await submitStep(
                    host,
                    job,
                    stepRequest(job, 'publish', { id: 'pr', argv: ['sh', '-c', wait], timeoutMs: 120_000 })
                );
                sim.published.push(job.claimSeq);
                return result;
            },
            async adopt(job: BoardJob): Promise<AdoptedRun | LiveRun | null> {
                // The k8s `admitted`: the newest earlier group; a released group whose agent runs, or whose
                // supervisor still serves after the agent ended, is taken over; one waiting to end is waited out.
                const earlier = [...sim.groups.values()]
                    .filter((g) => g.claimSeq < job.claimSeq)
                    .sort((a, b) => b.claimSeq - a.claimSeq)[0];
                if (!earlier) return null;
                const prior: BoardJob = { ...job, claimSeq: earlier.claimSeq, leaseToken: earlier.lease };
                const live = (): LiveRun => ({
                    live: true,
                    prior,
                    claimSeq: earlier.claimSeq,
                    session: null,
                    startedAt: 'then',
                    forget: () => undefined,
                });
                const serving = earlier.exit === null && sim.released(earlier) && !sim.served(earlier);
                if (serving) return live();
                if (earlier.exit === null && !sim.released(earlier)) {
                    // Not released: skipped, and the fence sweeps it - the pod is deleted whatever its supervisor was doing.
                    sim.sweptAt.push({ exit: earlier.exit });
                    sim.deleteGroup(earlier);
                    return null;
                }
                if (earlier.exit === null) {
                    // `awaitFinalized`: bounded by `finalizeWaitMs` (lease + grace); a runner still up at the bound is swept.
                    await Promise.race([earlier.done, nap(sim.config.leaseSeconds * 1000 + sim.config.rebindGraceMs)]);
                    if (earlier.exit === null) {
                        sim.sweptAt.push({ exit: earlier.exit });
                        sim.deleteGroup(earlier);
                        return null;
                    }
                }
                const report = finalReportOf(earlier.logs.join('\n'));
                // An unlaunched or lost report finalized nothing: an infrastructure loss, given back to be redone.
                if (!report || !reportFinalized(report)) return null;
                return {
                    outcome: ok({ exitCode: report.agentExit ?? 1, output: 'adopted' }),
                    claimSeq: earlier.claimSeq,
                };
            },
            async supervisorServing(group: BoardJob): Promise<Read<boolean>> {
                const g = sim.groups.get(groupJob(group).leaseToken);
                if (!g) return { kind: 'absent' };
                return { kind: 'value', value: g.exit === null && !sim.served(g) };
            },
            async rebind(group: BoardJob, binding: Parameters<Runner['rebind']>[1]) {
                sim.rebind(groupJob(group).leaseToken, bindingBody(binding));
            },
            async finish(job: BoardJob) {
                const g = sim.groupOf(job);
                sim.finished.push({
                    claimSeq: job.claimSeq,
                    agentRunning:
                        g !== undefined && !existsSync(join(g.root, 'out', AGENT_MAILBOX_DIR, MAILBOX_FILES.agentExit)),
                });
                await orderFinish(host, job).catch(() => undefined);
                // `finishGroup`: the group's runner is deleted once its supervisor was told to finish.
                if (g && sim.groupOf(job) === g) sim.deleteGroup(g);
            },
            async kill(job: BoardJob) {
                sim.driverKills.push({
                    claimSeq: job.claimSeq,
                    held: sim.holds(job),
                    unexpired: sim.row.leaseExpiresAt > sim.now(),
                });
                const g = sim.groupOf(job);
                if (g) sim.deleteGroup(g);
            },
            abandon(job: BoardJob) {
                ledger.abandon(ownGroup(job));
            },
        }) as unknown as Runner;
    }

    async start(name: string): Promise<Driver> {
        const d = new Driver(name);
        const runner = this.runnerFor(d);
        const manager = createSupervisedGateManager({ config: this.config, runner });
        const server = createGateServer({ host: '127.0.0.1', manager, steps: d.steps });
        const gates = { manager, server, advertiseUrl: (port: number) => `http://127.0.0.1:${port}` };
        const log = this.log(name);
        d.loop = createLoop({ board: this.boardFor(d), runner, config: this.config, gates, log });
        this.drivers.push(d);
        d.server = server;
        void d.loop.start();
        return d;
    }

    /** The driver pod deleted with no drain: nothing answers, nothing is closed in order. */
    async kill(d: Driver, afterMs = 0) {
        // `afterMs` > 0: the pod object is gone but its process runs on until the kubelet kills it.
        if (afterMs > 0) await nap(afterMs);
        d.dead = true;
        d.markKilled();
        await d.server?.close().catch(() => undefined);
    }

    async teardown() {
        this.host.stop();
        clearInterval(this.gateLoop);
        for (const refresh of this.refreshes) clearTimeout(refresh);
        this.refreshes.clear();
        for (const d of this.drivers) {
            d.dead = true;
            d.loop.stop();
            await d.server?.close().catch(() => undefined);
        }
        await stopSupervisorsOf(this);
        for (const dir of this.dirs) rmSync(dir, { recursive: true, force: true });
    }
}

export async function until(
    what: string,
    sim: Sim,
    ready: () => boolean,
    ms = 15_000 + takeoverBoundMs(sim.config)
): Promise<void> {
    const end = sim.host.loopNow() + ms;
    while (!ready()) {
        if (sim.host.loopNow() > end) throw new Error(`timed out waiting for ${what}\n${sim.brief()}\n${sim.text()}`);
        await nap(20);
    }
}
