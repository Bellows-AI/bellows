import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { loadDriverConfig } from '../src/config.js';
import { replayDiffScript } from '../src/container-scripts.js';
import { supervisorLiterals } from '../src/supervisor/supervisor-plan.js';
import {
    SUPERVISOR_CHECKPOINT_MS,
    SUPERVISOR_DRAIN_MS,
    SUPERVISOR_ENV,
    SUPERVISOR_FINALIZE_MS,
    SUPERVISOR_REPLAY_DIFF_MS,
    SUPERVISOR_RESULT_BUNDLE_MS,
    SUPERVISOR_REPORT_MS,
    SUPERVISOR_WINDDOWN_MS,
} from '../src/supervisor-contract.js';
import { boardJob } from './fixtures/board-job.js';

/**
 * The environment the supervisor's replay-diff stage is configured by: one function both executors build their
 * supervisor container from, so the stage cannot exist on one and not the other.
 */
const ROOT = '55555555-5555-4555-8555-555555555555';
const START = '1111111111111111111111111111111111111111';
const config = loadDriverConfig({} as NodeJS.ProcessEnv);
const withControl = (over: Partial<BoardJob>): BoardJob =>
    ({
        ...boardJob(),
        id: ROOT,
        repo: 'acme/widgets',
        supervisorEnv: { [SUPERVISOR_ENV.controlUrl]: 'http://driver', [SUPERVISOR_ENV.controlToken]: 't' },
        ...over,
    }) as BoardJob;
const group = { exporting: true };
const envOf = (job: BoardJob, g: Parameters<typeof supervisorLiterals>[2] = group) =>
    Object.fromEntries(supervisorLiterals(config, job, g));
const replayDiffNames = (env: Record<string, string>) =>
    Object.keys(env).filter((name) => name.startsWith('SUPERVISOR_REPLAY_DIFF_'));

describe('the supervisor’s replay-diff environment', () => {
    it('names the script, tree, start commit, directory and bound for a replay claim', () => {
        const env = envOf(withControl({ replayStartRevision: START }));

        expect(env[SUPERVISOR_ENV.replayDiffScript]).toBe(replayDiffScript);
        expect(env[SUPERVISOR_ENV.replayDiffCheckout]).toBe('/task/widgets');
        expect(env[SUPERVISOR_ENV.replayDiffStart]).toBe(START);
        expect(env[SUPERVISOR_ENV.replayDiffDir]).toBe('/task/.factory/checkpoint');
        expect(env[SUPERVISOR_ENV.replayDiffMs]).toBe('30000');
    });

    it('configures nothing for a non-replay, treeless, endpoint-less, non-root or agentless claim', () => {
        const cases: [BoardJob, Parameters<typeof supervisorLiterals>[2]][] = [
            [withControl({}), group],
            [withControl({ replayStartRevision: START, repo: null }), group],
            [{ ...withControl({ replayStartRevision: START }), supervisorEnv: {} }, group],
            [withControl({ replayStartRevision: START, rootJobId: '66666666-6666-4666-8666-666666666666' }), group],
            [withControl({ replayStartRevision: START }), { exporting: true, agentless: true }],
        ];
        for (const [job, g] of cases) expect(replayDiffNames(envOf(job, g))).toEqual([]);
    });

    it('counts the replay-diff bound in the wind-down and in both executors group-end waits', () => {
        expect(SUPERVISOR_REPLAY_DIFF_MS).toBe(30_000);
        expect(SUPERVISOR_FINALIZE_MS).toBe(
            SUPERVISOR_CHECKPOINT_MS + SUPERVISOR_RESULT_BUNDLE_MS + SUPERVISOR_REPLAY_DIFF_MS
        );
        expect(SUPERVISOR_WINDDOWN_MS).toBe(SUPERVISOR_DRAIN_MS + SUPERVISOR_REPORT_MS + SUPERVISOR_FINALIZE_MS);
        for (const file of ['docker/docker-runner.ts', 'k8s/k8s-group.ts']) {
            const source = readFileSync(join(import.meta.dirname, '..', 'src', file), 'utf8');
            expect(source).toContain('SUPERVISOR_FINALIZE_MS');
            expect(source).not.toContain('SUPERVISOR_CHECKPOINT_MS');
        }
    });
});
