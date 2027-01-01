/**
 * The TLA+ specs under `specs/`, model checked in-process by `tla` (no Java). Every spec has a `Safe.cfg`
 * that must pass and mutant configs that switch one known-bad code path on and must break a named
 * invariant: a mutant that stops failing means the spec lost its teeth. Each spec lists the code it
 * models by file name, so `npm run test:changed` selects this suite when that code moves.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { check } from 'tla';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), 'utf8');

interface Spec {
    dir: string;
    module: string;
    /** Mutant config -> the invariant it must violate. */
    mutants: Record<string, string>;
    /** Configs that must pass besides `Safe.cfg`: a temporal property under fairness. */
    passes?: string[];
    /** Mutant config -> the temporal property it must violate (a liveness violation, not an invariant one). */
    liveness?: Record<string, string>;
    /** The code the spec models, by repo path. */
    models: string[];
}

const SPECS: Spec[] = [
    {
        dir: 'specs/lease',
        module: 'Lease.tla',
        mutants: { 'ArmAtReceive.cfg': 'OneLiveHolder', 'StallRearm.cfg': 'OneLiveHolder' },
        models: [
            'driver/src/loop/loop-lease.ts',
            'driver/src/loop/loop-run.ts',
            'server/src/db/jobs/job-store-claim.ts',
            'server/src/db/jobs/job-store-worker.ts',
            'server/src/db/jobs/job-store-run-control.ts',
        ],
    },
    {
        dir: 'specs/task-volume',
        module: 'TaskVolume.tla',
        mutants: {
            'LateDelete.cfg': 'WorkKept',
            'LateDeleteAdopted.cfg': 'AdoptedKept',
            'StaleRestore.cfg': 'StartsOnNewest',
            'TtlIgnoresWhole.cfg': 'WorkKept',
            'AnyCheckpoint.cfg': 'WorkKept',
        },
        models: [
            'driver/src/reaper.ts',
            'driver/src/transcript/reaper-export.ts',
            'driver/src/task-restore.ts',
            'driver/src/k8s/k8s-reaper.ts',
            'driver/src/k8s/k8s-task-volume.ts',
            'server/src/db/jobs/job-store-reads.ts',
        ],
    },
    {
        dir: 'specs/grant-lineage',
        module: 'GrantLineage.tla',
        mutants: {
            'DropKeepsActive.cfg': 'NoReplay',
            'StaleRevoke.cfg': 'NoWrongRevoke',
            'AmbiguousRelease.cfg': 'NoReplay',
            'RetakeRefresh.cfg': 'NoReplay',
            'NoFence.cfg': 'StoreAgrees',
        },
        models: [
            'server/src/integrations/grant-lineage.ts',
            'server/src/integrations/lineage-claims.ts',
            'server/src/integrations/lineage-commit.ts',
            'server/src/integrations/lineage-recovery.ts',
            'server/src/integrations/lineage-destroy.ts',
            'server/src/integrations/operation-fence.ts',
            'server/src/db/connection-revocation.ts',
        ],
    },
    {
        dir: 'specs/publish',
        module: 'Publish.tla',
        mutants: { 'BareLease.cfg': 'NothingDiscarded', 'UnreadLands.cfg': 'RecordedLanded' },
        models: [
            'driver/src/publish/publish-pr.ts',
            'driver/src/publish/publish-stale.ts',
            'driver/src/publish/publish-reconcile.ts',
        ],
    },
    {
        dir: 'specs/takeover',
        module: 'Takeover.tla',
        mutants: {
            'ShortBound.cfg': 'WaitsForTakeover',
            'UnreadStarts.cfg': 'OneGroup',
            'EndsOnLoss.cfg': 'NothingWasted',
            'ReapSuperseded.cfg': 'NothingWasted',
            'KeepsPosted.cfg': 'QuestionReachesHolder',
        },
        models: [
            'driver/src/scripts/supervisor.cjs',
            'driver/src/supervisor/supervisor-plan.ts',
            'driver/src/loop/loop-adopt.ts',
            'driver/src/loop/loop-conclusion.ts',
            'driver/src/k8s/k8s-adopt.ts',
            'driver/src/k8s/k8s-reaper.ts',
            'driver/src/reaper.ts',
        ],
    },
    {
        dir: 'specs/durable-wait',
        module: 'DurableWait.tla',
        mutants: {
            'BlindCommit.cfg': 'OneContinuation',
            'CountsDeliveries.cfg': 'NoEarlyAll',
            'ClaimIgnoresStop.cfg': 'NoClaimAfterStop',
            'StaleConsumes.cfg': 'ConsumedByCurrent',
            'ConsumeIgnoresStop.cfg': 'NoConsumeAfterStop',
            'TimeoutOverwrites.cfg': 'SnapshotFixed',
            'DropsEarly.cfg': 'NotStuck',
        },
        passes: ['Fair.cfg'],
        liveness: { 'DropsEarlyFair.cfg': 'Eventually' },
        models: [
            'server/src/orchestration/wake-store.ts',
            'server/src/orchestration/wake-loop.ts',
            'server/src/orchestration/wait-pass.ts',
            'server/src/orchestration/continue-parent.ts',
            'server/src/db/task-wait-store.ts',
            'server/src/db/jobs/caller-claim.ts',
            'server/src/db/jobs/job-store-claim.ts',
            'server/src/db/jobs/job-store-run-control.ts',
        ],
    },
];

/** A full search of a safe config; the mutants stop at their first violation. */
const CHECK_TIMEOUT_MS = 60_000;

const run = (spec: Spec, cfg: string, edit = (config: string) => config) =>
    check({
        source: read(`${spec.dir}/${spec.module}`),
        config: edit(read(`${spec.dir}/${cfg}`)),
        workers: 1,
        onPrint: () => {},
    });

describe('TLA+ specs', () => {
    it('lists every spec directory but one that holds a requirements contract alone', () => {
        const dirs = readdirSync(new URL('specs/', ROOT), { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => `specs/${entry.name}`)
            .filter((dir) => readdirSync(new URL(dir, ROOT)).join() !== 'requirements.yaml');
        expect(dirs.sort()).toEqual(SPECS.map((spec) => spec.dir).sort());
    });

    for (const spec of SPECS) {
        it(`${spec.dir}: names code that exists`, () => {
            for (const path of spec.models) expect(() => read(path), path).not.toThrow();
        });

        it(
            `${spec.dir}: Safe.cfg holds every invariant`,
            async () => {
                const result = await run(spec, 'Safe.cfg');
                expect(result.violation?.name).toBeUndefined();
                expect(result.status).toBe('success');
            },
            CHECK_TIMEOUT_MS
        );

        for (const cfg of spec.passes ?? []) {
            it(
                `${spec.dir}: ${cfg} holds`,
                async () => {
                    const result = await run(spec, cfg);
                    expect(result.violation?.name).toBeUndefined();
                    expect(result.status).toBe('success');
                },
                CHECK_TIMEOUT_MS
            );
        }

        for (const [cfg, property] of Object.entries(spec.liveness ?? {})) {
            it(
                `${spec.dir}: ${cfg} violates ${property}`,
                async () => {
                    const result = await run(spec, cfg);
                    expect(result.status).toBe('liveness-violation');
                    expect(result.violation?.name).toBe(property);
                },
                CHECK_TIMEOUT_MS
            );
        }

        for (const [cfg, invariant] of Object.entries(spec.mutants)) {
            it(
                `${spec.dir}: ${cfg} violates ${invariant}`,
                async () => {
                    const result = await run(spec, cfg);
                    expect(result.status).toBe('invariant-violation');
                    expect(result.violation?.name).toBe(invariant);
                },
                CHECK_TIMEOUT_MS
            );
        }
    }
});

describe('specs/task-volume: the reaper against a claim that adopts', () => {
    const spec = SPECS.find(({ dir }) => dir === 'specs/task-volume') as Spec;
    /** The delete as it was before it named the resourceVersion, under the same bounds. */
    const original = (config: string) => config.replace('LateDelete = FALSE', 'LateDelete = TRUE');
    const actions = (trace: { action: string | undefined }[] = []) => trace.map((step) => step.action);

    it('replays the race: adopted after the last read, deleted under the uid that was listed', async () => {
        const { violation } = await run(spec, 'LateDeleteAdopted.cfg');
        expect(actions(violation?.trace).slice(-5)).toEqual(['Scan', 'Reread', 'FollowUp', 'Claim', 'Delete']);
    });

    it('still reaches a delete under the rule that refuses an adopted volume', async () => {
        const { status, violation } = await run(spec, 'DeleteReachable.cfg');
        expect([status, violation?.name]).toEqual(['invariant-violation', 'NothingDeletable']);
        expect(actions(violation?.trace).at(-1)).toBe('Reread');
    });

    for (const [protocol, edit] of Object.entries({ fixed: undefined, original }))
        it(
            `cleans an unused thread under the ${protocol} protocol when steps succeed at last`,
            async () => {
                const { status, distinctStates } = await run(spec, 'Cleanup.cfg', edit);
                expect(status).toBe('success');
                const row = read(`${spec.dir}/README.md`)
                    .split('\n')
                    .find((line) => line.toLowerCase().startsWith(`| ${protocol}: `));
                expect(row).toContain(`| ${distinctStates.toLocaleString('en-US')} |`);
            },
            CHECK_TIMEOUT_MS
        );

    it(
        'never cleans it when every delete may fail',
        async () => {
            const { status, violation } = await run(spec, 'DeleteOutage.cfg');
            expect([status, violation?.name]).toEqual(['liveness-violation', 'UnusedIsCleaned']);
            const loop = [...actions(violation?.trace).slice(violation?.loopStart), violation?.loopLabel].join();
            expect(loop).toContain('Reread');
            expect(loop).toContain('RoundFails');
            expect(loop).not.toContain('Delete');
        },
        CHECK_TIMEOUT_MS
    );
});

describe('specs/lease matches loop-lease.ts', () => {
    it('the code still renews from a beat SEND time, the rule Safe.cfg checks', () => {
        const source = read('driver/src/loop/loop-lease.ts');
        expect(source).toMatch(/const sentAt = Date\.now\(\);[\s\S]*clock\.renewed\(sentAt\)/);
    });
});
