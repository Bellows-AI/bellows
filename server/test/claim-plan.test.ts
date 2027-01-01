import { describe, expect, it } from 'vitest';
import { resolveClaimGates } from '../src/db/jobs/job-store-claim.js';

const read = {
    claimGates: { image: 'node:24', gates: [{ name: 'test', command: 'npm test' }] },
    claimServices: [{ name: 'db', image: 'postgres:17', environment: [], ports: [5432] }],
    planRevision: 'rev-1',
    planRefusal: null,
};

describe('resolveClaimGates: the plan reader', () => {
    const ctx = { orgId: 'o', rootJobId: 'root' };
    const row = { run_as: null, repo: 'acme/web', base_branch: 'release' };

    it('asks the reader for the repo at the thread base branch and carries the revision', async () => {
        const asked: unknown[][] = [];
        const resolved = await resolveClaimGates(
            {
                readFor: async (...args) => {
                    asked.push(args);
                    return { config: read.claimGates, services: read.claimServices, revision: 'rev-9', error: null };
                },
            },
            ctx,
            row
        );
        expect(asked).toEqual([['acme/web', 'release']]);
        expect(resolved).toMatchObject({ planRevision: 'rev-9', planRefusal: null, claimServices: read.claimServices });
    });

    it('carries a refusal as a value and withholds the half-read plan', async () => {
        const resolved = await resolveClaimGates(
            {
                readFor: async () => ({
                    config: read.claimGates,
                    services: read.claimServices,
                    revision: 'rev-9',
                    error: 'services "a" and "b" both declare port 5432',
                }),
            },
            ctx,
            row
        );
        expect(resolved.planRefusal).toMatch(/port 5432/);
        expect(resolved.claimGates).toBeNull();
        expect(resolved.claimServices).toEqual([]);
    });

    it('lets a reader outage reject so the claim is retried', async () => {
        await expect(
            resolveClaimGates({ readFor: async () => Promise.reject(new Error('rate limited')) }, ctx, row)
        ).rejects.toThrow('rate limited');
    });

    it('carries no plan without a reader or a repo label', async () => {
        expect(await resolveClaimGates(undefined, ctx, row)).toMatchObject({ claimGates: null, planRevision: null });
        const reader = { readFor: async () => Promise.reject(new Error('must not be asked')) };
        expect(await resolveClaimGates(reader, ctx, { ...row, repo: null })).toMatchObject({ planRefusal: null });
    });
});
