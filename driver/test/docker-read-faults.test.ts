/**
 * Every read of the docker runner's destructive and verdict paths, replayed faulted:
 * the hard kill, the service teardown, the supervised stop, an adoption, the reaper's two verdicts
 * and the dead-service probe. The engine, its skip table and the stopAgent exception are
 * `fixtures/read-faults.ts`; each scenario's world is "something there", so every read that guards
 * a delete or a verdict answers non-empty when clean.
 *
 * Every path reads typed: a cell that holds is a plain test, and nothing is pinned.
 */
import type { ChildProcess, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { loadDriverConfig } from '../src/config.js';
import { containerName } from '../src/docker/docker.js';
import { supervisorName } from '../src/docker/docker-mailbox.js';
import { createDockerReaper } from '../src/docker/docker-reaper.js';
import type { ExecDocker } from '../src/docker/docker-runner-support.js';
import { createDockerRunner } from '../src/docker/docker-runner.js';
import { createReaper } from '../src/reaper.js';
import { commandMark } from '../src/runner.js';
import { forgetDeclaredServices, recordDeclaredServices } from '../src/services/services.js';
import { TASK_ROOT_LABEL } from '../src/task-volume.js';
import { type DockerSpecial, routedDocker } from './fixtures/docker-daemon.js';
import {
    type Alias,
    type AllowedWrite,
    type Build,
    cleanDocker,
    DOCKER_FAULTS,
    type DockerFault,
    faultCell,
    freshJob,
    guardScenario,
    quietSteps,
    replayDocker,
} from './fixtures/read-faults.js';

const BOARD = 'b0a4d00000000001';

/** Names `pair`'s job and lease by role; every docker name of an attempt spells the two out. */
const aliasPair = (alias: Alias, pair: BoardJob, label: string): void => {
    alias(pair.id, 'job');
    alias(pair.leaseToken, label);
};

/** A `docker logs` child that prints `stdout` and exits 0 — enough of one for the adoption's log read. */
function loggedChild(stdout: string): ChildProcess {
    const child = new EventEmitter() as ChildProcess;
    const stream = (text: string) => {
        const s = new EventEmitter() as Readable;
        if (text) process.nextTick(() => s.emit('data', Buffer.from(text)));
        return s;
    };
    child.stdout = stream(stdout);
    child.stderr = stream('');
    process.nextTick(() => child.emit('close', 0));
    return child;
}

const runnerOf = (exec: ExecDocker, spawnFn: typeof spawn = (() => loggedChild('')) as unknown as typeof spawn) =>
    createDockerRunner(loadDriverConfig({}), spawnFn, exec, { steps: quietSteps(), sleep: async () => {} });

const is = (args: readonly string[], ...words: string[]): boolean => words.every((word, i) => args[i] === word);
const has = (args: readonly string[], word: string): boolean => args.includes(word);
const ok = (stdout = '') => ({ stdout });
/** Every removal, kill and disconnect a world allows: the daemon takes them. */
const writes: DockerSpecial = (args) =>
    is(args, 'rm') || is(args, 'kill') || is(args, 'volume', 'rm') || is(args, 'volume', 'create') ? ok() : undefined;
const either =
    (...specials: DockerSpecial[]): DockerSpecial =>
    (args) => {
        for (const special of specials) {
            const answer = special(args);
            if (answer !== undefined) return answer;
        }
    };

/** A container id as the daemon prints it: 64 lowercase hex characters. */
const containerId = (): string => randomBytes(32).toString('hex');

/** The three members of an attempt's group, each a fresh container id named by its role. */
function groupOf(alias: Alias): { agent: string; supervisor: string; exporter: string; listing: string } {
    const [agent, supervisor, exporter] = [containerId(), containerId(), containerId()] as const;
    alias(agent, 'agent');
    alias(supervisor, 'supervisor');
    alias(exporter, 'exporter');
    return { agent, supervisor, exporter, listing: `${agent}\n${supervisor}\n${exporter}\n` };
}

/** The service teardown's read of an attempt with no service container left. */
const noFleet: DockerSpecial = (args) => (is(args, 'ps') && has(args, 'label=factory.service') ? ok() : undefined);

/** D-K: the hard kill of a running attempt's group of three. */
const hardKill: Build<ExecDocker> = async (tap, alias) => {
    const job = freshJob();
    aliasPair(alias, job, 'lease');
    const group = groupOf(alias);
    const { exec } = routedDocker(
        either(writes, noFleet, (args) => (is(args, 'ps', '-aq') ? ok(group.listing) : undefined))
    );
    const runner = runnerOf(tap(exec));
    return async () => {
        await runner.kill(job);
        return [];
    };
};

/**
 * D-ST: the service teardown of one service container. A service shares its group supervisor's
 * network namespace, so no network of its own is listed, detached or removed.
 */
const serviceTeardown: Build<ExecDocker> = async (tap, alias) => {
    const job = freshJob();
    aliasPair(alias, job, 'lease');
    const service = containerId();
    alias(service, 'service');
    const { exec } = routedDocker(
        either(writes, (args) =>
            is(args, 'ps') && has(args, 'label=factory.service') ? ok(`${service}\n`) : undefined
        )
    );
    const runner = runnerOf(tap(exec));
    return async () => {
        await runner.releaseServices(job);
        return [];
    };
};

/** The members the stopAgent escalation kills (see the engine's header): the group of `groupOf`. */
const STOP_ESCALATION = ['<agent>', '<supervisor>', '<exporter>'];

/** D-SA: the supervised stop of a group whose supervisor finalized (exit 0) and whose agent is gone. */
const stopAgent: Build<ExecDocker> = async (tap, alias) => {
    const job = freshJob();
    aliasPair(alias, job, 'lease');
    const group = groupOf(alias);
    const { exec } = routedDocker(
        either(writes, noFleet, (args) => {
            if (is(args, 'wait')) return ok('0\n');
            if (is(args, 'ps', '-q') && has(args, 'label=factory.role=agent')) return ok();
            if (is(args, 'ps', '-aq')) return ok(group.listing);
        })
    );
    const runner = runnerOf(tap(exec));
    return async () => {
        await runner.stopAgent(job);
        return [];
    };
};

/** D-G1: a lost supervisor's container still answers its inspect: the group is kept. */
const groupKept: Build<ExecDocker> = async (tap, alias) => {
    const job = freshJob();
    aliasPair(alias, job, 'lease');
    const { exec } = routedDocker((args) => (is(args, 'inspect') ? ok('{"Status":"running"}') : undefined));
    const runner = runnerOf(tap(exec));
    return async () => ((await runner.groupTakenAway(job, new AbortController().signal)) === 'taken' ? ['taken'] : []);
};

/** D-AD: an earlier claim's runner exited and its supervisor finalized; an older attempt left a container and a mailbox. */
const adoptExited: Build<ExecDocker> = async (tap, alias) => {
    const prior = freshJob({ claimSeq: 1 });
    const adopter = { ...prior, leaseToken: randomUUID(), claimSeq: 2 };
    const older = randomUUID();
    aliasPair(alias, prior, 'prior');
    aliasPair(alias, adopter, 'lease');
    alias(older, 'older');
    const session = randomUUID();
    alias(session, 'session');
    const [read, exporter, olderRunner] = [containerId(), containerId(), containerId()];
    alias(read, 'runner');
    alias(exporter, 'exporter');
    alias(olderRunner, 'older-runner');
    const listing = `${containerName(prior)}\t${prior.leaseToken}\t1\t${session}\t${commandMark(prior.command)}\n`;
    const fencePs = `${read}\t${prior.leaseToken}\t1\n${exporter}\t${prior.leaseToken}\t1\n${olderRunner}\t${older}\t0\n`;
    const fenceVolumes = `factory-ctl-${prior.id}-${prior.leaseToken}\t${prior.leaseToken}\t1\nfactory-ctl-${prior.id}-${older}\t${older}\t0\n`;
    const { exec } = routedDocker(
        either(writes, (args) => {
            if (is(args, 'wait')) return ok('0\n');
            // The adoption's one listing of the job's runners, then the fence's.
            if (is(args, 'ps'))
                return ok(
                    args[args.indexOf('--format') + 1]?.startsWith('{{.Names}}')
                        ? `${listing.trimEnd()}\texited\n`
                        : fencePs
                );
            if (is(args, 'volume', 'ls')) return ok(fenceVolumes);
            // The thread's task volume the close-time read mounts is there, labelled for its root.
            if (is(args, 'volume', 'inspect') && args.at(-1)?.startsWith('factory-task-')) {
                return ok(`${JSON.stringify({ [TASK_ROOT_LABEL]: prior.id })}\n`);
            }
            // No kill marker recorded: the daemon's own refusal for a volume that does not exist.
            if (is(args, 'volume', 'inspect')) {
                return Object.assign(new Error('docker volume inspect exited 1'), {
                    stderr: 'Error response from daemon: get factory-kill: no such volume',
                });
            }
            if (is(args, 'inspect')) return ok('{"Status":"exited","ExitCode":0,"StartedAt":"2026-10-01T00:00:00Z"}\n');
            if (is(args, 'logs') && has(args, supervisorName(prior))) return ok('serving steps\n');
            if (is(args, 'run')) return ok();
        })
    );
    const runner = runnerOf(tap(exec), (() => loggedChild('did the work\n')) as unknown as typeof spawn);
    return async () => ((await runner.adopt(adopter)) === null ? ['no-earlier-run'] : []);
};

/** One `docker ps --format '{{json .}}'` row of `pair`, its role or service label given. */
const psRow = (pair: BoardJob, id: string, fields: { label: string; name?: string; state: string; created: string }) =>
    JSON.stringify({
        ID: id,
        Names: fields.name ?? id,
        Labels: `factory.board=${BOARD},factory.job=${pair.id},factory.lease=${pair.leaseToken},${fields.label}`,
        CreatedAt: fields.created,
        State: fields.state,
        Image: 'postgres:17',
    });

/** A daemon holding one attempt's service container, its exited runner group and its mailbox, all created at `created`. */
function reaperDaemon(pair: BoardJob, alias: Alias, created: { ps: string; volume: string }): ExecDocker {
    const service = containerId();
    const [agent, supervisor] = [containerId(), containerId()];
    const mailbox = `factory-ctl-${pair.id}-${pair.leaseToken}`;
    alias(service, 'service');
    alias(agent, 'agent');
    alias(supervisor, 'supervisor');
    const role = (id: string, name: string, roleName: string) =>
        psRow(pair, id, { label: `factory.role=${roleName}`, name, state: 'exited', created: created.ps });
    const { exec } = routedDocker(
        either(writes, (args) => {
            if (is(args, 'ps') && has(args, 'label=factory.service')) {
                return ok(
                    `${psRow(pair, service, { label: 'factory.service=db', state: 'running', created: created.ps })}\n`
                );
            }
            if (is(args, 'ps') && has(args, 'label=factory.role')) {
                return ok(
                    `${role(agent, containerName(pair), 'agent')}\n${role(supervisor, supervisorName(pair), 'supervisor')}\n`
                );
            }
            if (is(args, 'volume', 'ls')) {
                return ok(
                    `${JSON.stringify({ Name: mailbox, Labels: `factory.board=${BOARD},factory.job=${pair.id},factory.lease=${pair.leaseToken}` })}\n`
                );
            }
            if (is(args, 'volume', 'inspect')) return ok(`${created.volume}\n`);
        })
    );
    return exec;
}

const reaperOver = (exec: ExecDocker, leases: Parameters<typeof createReaper>[0]['board']['leases'], graceMs: number) =>
    createReaper({
        board: { leases },
        arm: createDockerReaper(exec, BOARD),
        intervalMs: 0,
        graceMs,
        log: () => undefined,
    });

/** D-RP1: a live job's superseded lease left a service, an unread exited runner group and a mailbox. */
const reaperSuperseded: Build<ExecDocker> = async (tap, alias) => {
    const job = freshJob();
    const old = { ...job, leaseToken: randomUUID() };
    aliasPair(alias, old, 'old');
    const exec = reaperDaemon(old, alias, { ps: '2026-09-01 00:00:00 +0000 UTC', volume: '2026-09-01T00:00:00Z' });
    const reaper = reaperOver(
        tap(exec),
        async () => [{ id: job.id, status: 'running', leaseToken: job.leaseToken }],
        0
    );
    return async () => {
        await reaper.sweep();
        return [];
    };
};

/** Docker's own `CreatedAt` spelling of `at`. */
const dockerTime = (at: Date): string => `${at.toISOString().slice(0, 19).replace('T', ' ')} +0000 UTC`;

/** D-RP2: a job gone from the board, every object of its attempt created inside the reaper's grace. */
const reaperGone: Build<ExecDocker> = async (tap, alias) => {
    const job = freshJob();
    aliasPair(alias, job, 'lease');
    const now = new Date();
    const exec = reaperDaemon(job, alias, { ps: dockerTime(now), volume: now.toISOString() });
    const reaper = reaperOver(tap(exec), async () => [], 3_600_000);
    return async () => {
        await reaper.sweep();
        return [];
    };
};

/** D-DS: the attempt's one declared service runs. */
const deadService: Build<ExecDocker> = async (tap, alias) => {
    const job = freshJob();
    aliasPair(alias, job, 'lease');
    const row = JSON.stringify({ Labels: 'factory.service=db', Image: 'postgres:17', State: 'running' });
    const { exec } = routedDocker((args) =>
        is(args, 'ps') && has(args, 'label=factory.service') ? ok(`${row}\n`) : undefined
    );
    const runner = runnerOf(tap(exec));
    recordDeclaredServices(job, [{ name: 'db', image: 'postgres:17', environment: [] }]);
    return async () => {
        try {
            return (await runner.deadServices(job)).map((service) => `dead ${service.name}`);
        } finally {
            forgetDeclaredServices(job);
        }
    };
};

/** A scenario's pins, by fault: one line per documented violation. */
type Pins = Partial<Record<DockerFault, RegExp[]>>;

/** One scenario: its world, the writes its clean run makes, and — for the stop — the escalation it may make. */
interface World {
    build: Build<ExecDocker>;
    writes: unknown[];
    escalation?: readonly string[];
    /** The writes a faulted run may add because the code authorizes them on its own. */
    allowed?: AllowedWrite[];
}

function scenario(name: string, { build, writes, escalation, allowed }: World, pins: Pins): void {
    describe(name, () => {
        guardScenario(() => cleanDocker(build), { writes: writes as string[] });
        const options = { ...(escalation ? { escalation } : {}), ...(allowed ? { allowed } : {}) };
        for (const fault of DOCKER_FAULTS)
            faultCell(fault, () => replayDocker(build, fault, options), pins[fault] ?? []);
    });
}

scenario(
    'the hard kill of a group of three (D-K)',
    { build: hardKill, writes: ['kill <agent>', 'kill <supervisor>', 'kill <exporter>'] },
    {}
);

scenario('the group-taken-away read on a live supervisor (D-G1)', { build: groupKept, writes: [] }, {});

scenario('the service teardown of a service (D-ST)', { build: serviceTeardown, writes: ['rm -f <service>'] }, {});

scenario(
    'the supervised stop of a finalized group (D-SA)',
    { build: stopAgent, writes: [], escalation: STOP_ESCALATION },
    {}
);

scenario(
    'an adoption of an exited earlier runner (D-AD)',
    {
        build: adoptExited,
        writes: [
            // The close-time claude-code turn read, one container over the workspace.
            expect.stringMatching(/^run .* --entrypoint node claude-executor -e <script>$/),
            // The adopting claim's marker, recorded before its fence lists anything.
            expect.stringMatching(/^volume create .* factory.claim-seq=2 factory-claim-<job>-<lease>$/),
            'rm -f <older-runner>',
            'volume rm -f factory-ctl-<job>-<older>',
        ],
    },
    {}
);

scenario('the reaper on a superseded lease with an unread runner (D-RP1)', { build: reaperSuperseded, writes: [] }, {});

scenario('the reaper on a gone job inside its grace (D-RP2)', { build: reaperGone, writes: [] }, {});

scenario('the dead-service probe of a running service (D-DS)', { build: deadService, writes: [] }, {});

/** The finished, not-whole thread D-VX sweeps: past its bound, its artifacts incomplete. */
const notWholeThread = (root: string) => ({
    id: root,
    status: 'succeeded' as const,
    leaseToken: null,
    thread: {
        live: false,
        lastFinalizedAt: '2020-01-01T00:00:00.000Z',
        artifactsComplete: false,
        checkpoint: 'complete' as const,
        checkpointFinalizedAt: '2020-01-01T00:00:00.000Z',
        lastJobId: root,
        lastClaimSeq: 1,
    },
});

/**
 * D-VX: the reaper's export of a not-whole thread's volume, then its delete. A faulted read of
 * the export (the volume presence, the container's end, its state) must end in a kept volume, never a delete.
 */
const volumeExportOf =
    (drained: boolean): Build<ExecDocker> =>
    async (tap, alias) => {
        const root = randomUUID();
        alias(root, 'root');
        const volume = `factory-task-${root}-1`;
        const labels = `factory.task-root=${root},factory.task-generation=1,factory.task-board=${BOARD}`;
        const { exec } = routedDocker(
            either(writes, (args) => {
                if (is(args, 'ps') || is(args, 'create') || is(args, 'start')) return ok();
                if (is(args, 'volume', 'ls')) {
                    return ok(
                        has(args, 'label=factory.task-root')
                            ? `${JSON.stringify({ Name: volume, Labels: labels })}\n`
                            : ''
                    );
                }
                if (is(args, 'volume', 'inspect'))
                    return ok(has(args, '{{.Name}}') ? `${volume}\n` : '2020-01-01T00:00:00Z\n');
                if (is(args, 'wait')) return ok('0\n');
                if (is(args, 'inspect')) return ok('exited\n');
            })
        );
        const reaper = createReaper({
            board: { leases: async () => [notWholeThread(root)] },
            arm: createDockerReaper(tap(exec), BOARD, {
                config: loadDriverConfig({}),
                open: async () => ({
                    url: 'http://driver:1/',
                    token: 't',
                    proof: () => (drained ? { drained: true } : { drained: false, why: 'a chunk was refused' }),
                    close: () => {},
                }),
                drainMs: 4_000,
            }),
            intervalMs: 0,
            graceMs: 0,
            volumePolicy: { ttlMs: 1, boundMs: 2 },
            log: () => undefined,
        });
        return async () => {
            await reaper.sweep();
            return [];
        };
    };

scenario(
    'the reaper exporting a not-whole thread’s volume that the relay did not prove drained (D-VX)',
    {
        build: volumeExportOf(false),
        writes: [
            expect.stringMatching(/^create .* --name factory-export-<root> .* -e <script>$/),
            'start factory-export-<root>',
            'rm -f factory-export-<root>',
        ],
    },
    {}
);

scenario(
    'the reaper exporting a not-whole thread’s volume before its delete (D-VX2)',
    {
        build: volumeExportOf(true),
        writes: [
            expect.stringMatching(/^create .* --name factory-export-<root> .* -e <script>$/),
            'start factory-export-<root>',
            'rm -f factory-export-<root>',
            'volume rm factory-task-<root>-1',
        ],
    },
    {}
);

/** A hard kill that did not happen leaves a line an operator can read, and never the attempt's lease token. */
const AGENT = 'a'.repeat(64);
const SUPERVISOR = 'b'.repeat(64);

/** The daemon's refusal as `execFile` rejects with it: the whole command line in the message, its words on stderr. */
const refused = (args: readonly string[], stderr: string) =>
    Object.assign(new Error(`Command failed: docker ${args.join(' ')}\n${stderr}`), { stderr });

describe('what the docker hard kill reports', () => {
    /** Kills an attempt whose group is `listing`, each `docker kill` answered by `onKill`. */
    async function kill(listing: string | null, onKill: (id: string) => string | null = () => null) {
        const job = freshJob();
        const logs: string[] = [];
        const killed: string[] = [];
        const exec: ExecDocker = async (args) => {
            if (args[0] === 'ps') {
                if (listing === null) throw refused(args, 'Cannot connect to the Docker daemon');
                return { stdout: listing };
            }
            if (args[0] === 'kill') {
                killed.push(args[1]!);
                const refusal = onKill(args[1]!);
                if (refusal) throw refused(args, refusal);
            }
            return { stdout: '' };
        };
        const runner = createDockerRunner(loadDriverConfig({}), undefined, exec, {
            steps: quietSteps(),
            log: (line) => logs.push(line),
        });
        await runner.kill(job);
        return { job, logs, killed };
    }

    it('says so when the listing is refused, in closed words: no daemon text, no lease token', async () => {
        const { job, logs } = await kill(null);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain(`job ${job.id}`);
        expect(logs[0]).toContain('killed nothing');
        expect(logs[0]).not.toContain('Docker daemon');
        expect(logs[0]).not.toContain(job.leaseToken);
    });

    it('says so when the listing is no list of ids', async () => {
        expect((await kill('<html>bad gateway</html>')).logs).toHaveLength(1);
    });

    it('kills the rest of the group past a member that could not be killed, and names the failure', async () => {
        const { logs, killed } = await kill(`${AGENT}\n${SUPERVISOR}\n`, (id) =>
            id === AGENT ? 'Error response from daemon: permission denied' : null
        );
        expect(killed).toEqual([AGENT, SUPERVISOR]);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain('could not kill a container');
        expect(logs[0]).not.toContain(AGENT);
    });

    it.each([
        ['already removed', `Error response from daemon: No such container: ${AGENT}`],
        [
            'already exited',
            `Error response from daemon: cannot kill container: ${AGENT}: container ${AGENT} is not running`,
        ],
    ])('is quiet about a container %s', async (_what, refusal) => {
        expect((await kill(`${AGENT}\n`, () => refusal)).logs).toEqual([]);
    });

    it('is quiet when the group is already gone', async () => {
        expect((await kill('')).logs).toEqual([]);
    });
});
