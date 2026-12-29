import type { Board, BoardJob } from '../../src/board/board.js';
import type { CheckpointRead } from '../../src/board/board-checkpoint.js';
import { loadDriverConfig } from '../../src/config.js';
import { createDockerRunner } from '../../src/docker/docker-runner.js';
import type { SyncResult } from '../../src/publish/publish.js';
import type { StepRequest, StepResult } from '../../src/supervisor-contract.js';
import { TASK_ROOT_LABEL, taskVolumeName } from '../../src/task-volume.js';
import { k8sSyncRun } from '../k8s-sync-step.js';
import { fakeSteps, job as dockerJob, ok, spawnChild } from './docker-suite.js';

/** Each executor's real `syncCheckout` of a read-only claim, over its fake daemon or API server. */
const ROOT = '55555555-5555-4555-8555-555555555555';
/** A claim of a read-only thread: a first one, with no recorded commit, unless named otherwise. */
export const readOnlyClaim = (over: Partial<BoardJob> = {}): BoardJob =>
    ({
        id: ROOT,
        rootJobId: ROOT,
        command: 'look',
        rootCommand: 'look',
        attempts: 1,
        maxAttempts: 3,
        lastAttempt: false,
        claimSeq: 1,
        leaseToken: '22222222-2222-4222-8222-222222222222',
        leaseExpiresAt: '2026-08-29T12:05:00.000Z',
        executorType: 'claude-code',
        executorRefusal: null,
        providerKeyFromConnection: false,
        planRefusal: null,
        skillRefusal: null,
        masterPrompt: 'Factory execution contract (factory-master-prompt/v1)',
        resumeSessionId: null,
        followUp: false,
        ownSession: false,
        continuesInterrupted: false,
        userId: '44444444-4444-4444-8444-444444444444',
        workspacePath: 'bellows/44444444-4444-4444-8444-444444444444',
        repo: 'acme/widgets',
        env: {},
        access: 'read',
        publish: false,
        ...over,
    }) as BoardJob;

export interface Run {
    value?: SyncResult;
    error?: unknown;
    /** The env of each submitted step, the restore's told apart by `RESTORE_FEED`. */
    steps: Record<string, string>[];
    created: string[];
    reads: number;
}
export type Read = CheckpointRead | (() => Promise<CheckpointRead>);
/** What the executor finds: the volumes it lists, the board's checkpoint read, and what each step answers. */
interface World {
    volumes?: readonly number[];
    read?: Read;
    answer?: (step: StepRequest) => string | StepResult;
}
const NONE: CheckpointRead = { state: 'none' };
const clean = () => '{"ok":true,"reason":null}';
const counted = (read: Read) => {
    const seen = { reads: 0 };
    const board: Pick<Board, 'checkpoint'> = {
        checkpoint: async () => {
            seen.reads += 1;
            return typeof read === 'function' ? read() : read;
        },
    };
    return { seen, board };
};

async function onKubernetes(
    claimed: BoardJob,
    { volumes = [], read = NONE, answer = clean }: World = {}
): Promise<Run> {
    const { seen, board } = counted(read);
    const run = await k8sSyncRun(claimed, {
        checkpoints: board,
        answer,
        volumes: volumes.map((generation) => ({
            metadata: { name: taskVolumeName(claimed, generation), labels: { [TASK_ROOT_LABEL]: ROOT } },
        })),
    });
    const created = run.calls
        .filter((call) => call.method === 'POST' && call.path.endsWith('/persistentvolumeclaims'))
        .map((call) => (call.body as { metadata: { name: string } }).metadata.name);
    return { ...run, steps: run.steps.map((step) => step.env), created, reads: seen.reads } as Run;
}

async function onDocker(job0: BoardJob, { volumes = [], read = NONE, answer = clean }: World = {}): Promise<Run> {
    // The control channel a loop opens before the first step.
    const claimed = { ...job0, supervisorEnv: { ...dockerJob.supervisorEnv } };
    const { seen, board } = counted(read);
    const steps = fakeSteps((step) => {
        const answered = answer(step);
        return typeof answered === 'string' ? ok(answered) : answered;
    });
    const calls: string[][] = [];
    const exec = (async (args: string[]) => {
        calls.push(args);
        if (args[0] === 'volume' && args[1] === 'ls' && args[3]?.startsWith(`label=${TASK_ROOT_LABEL}=`)) {
            return { stdout: volumes.map((generation) => `${taskVolumeName(claimed, generation)}\n`).join('') };
        }
        if (args[0] === 'volume' && args[1] === 'inspect') {
            return { stdout: JSON.stringify({ [TASK_ROOT_LABEL]: ROOT }) };
        }
        return { stdout: args[0] === 'wait' ? '0\n' : '' };
    }) as unknown as Parameters<typeof createDockerRunner>[2];
    const runner = createDockerRunner(loadDriverConfig({}), spawnChild('', '', 0), exec, {
        steps: steps.sink,
        sleep: async () => {},
        checkpoints: board,
    });
    const synced = await runner.syncCheckout(claimed, undefined, null).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
    );
    return {
        ...synced,
        steps: steps.submitted.map(({ step }) => step.env),
        created: calls
            .filter((args) => args[0] === 'volume' && args[1] === 'create')
            .flatMap((args) => args.filter((arg) => arg.startsWith('factory-task-'))),
        reads: seen.reads,
    };
}

export const EXECUTORS = [
    ['kubernetes', onKubernetes],
    ['docker', onDocker],
] as const;
