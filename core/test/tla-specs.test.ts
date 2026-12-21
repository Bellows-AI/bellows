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
];

/** A full search of a safe config; the mutants stop at their first violation. */
const CHECK_TIMEOUT_MS = 60_000;

const run = (spec: Spec, cfg: string) =>
    check({
        source: read(`${spec.dir}/${spec.module}`),
        config: read(`${spec.dir}/${cfg}`),
        workers: 1,
        onPrint: () => {},
    });

describe('TLA+ specs', () => {
    it('lists every spec directory', () => {
        const dirs = readdirSync(new URL('specs/', ROOT), { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => `specs/${entry.name}`);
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

/** Reads `name = <value>` from a config. */
const constantOf = (cfg: string, name: string) => {
    const match = new RegExp(`^\\s*${name}\\s*=\\s*(\\d+)\\s*$`, 'm').exec(cfg);
    if (!match) throw new Error(`${name} missing`);
    return Number(match[1]);
};

/** Reads `const NAME = <n>;` from a source file. */
const sourceConstant = (source: string, name: string) => {
    const match = new RegExp(`const ${name} = (\\d+);`).exec(source);
    if (!match) throw new Error(`${name} missing`);
    return Number(match[1]);
};

describe('specs/lease matches loop-lease.ts', () => {
    const source = read('driver/src/loop/loop-lease.ts');
    const divisor = sourceConstant(source, 'STALL_DIVISOR');
    const beats = sourceConstant(source, 'STALL_BEATS');

    it.each(['Safe.cfg', 'ArmAtReceive.cfg', 'StallRearm.cfg'])('%s models the stall rule in whole ticks', (name) => {
        const cfg = read(`specs/lease/${name}`);
        const ttl = constantOf(cfg, 'TTL');
        // A timer later than leaseMs / STALL_DIVISOR is a stall: the first whole tick past that share.
        expect(constantOf(cfg, 'StallLate')).toBe(Math.floor(ttl / divisor) + 1);
        // A stall re-arms for leaseMs / STALL_BEATS: the whole ticks of that share, at least one.
        expect(constantOf(cfg, 'StallWindow')).toBe(Math.max(1, Math.floor(ttl / beats)));
    });

    it('the code still renews from a beat SEND time, the rule Safe.cfg checks', () => {
        expect(source).toMatch(/const sentAt = Date\.now\(\);[\s\S]*clock\.renewed\(sentAt\)/);
    });
});
