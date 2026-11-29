import { describe, expect, it } from 'vitest';
import { EMPTY_TELEMETRY } from './helpers-config.js';
import { stubTelemetryClient } from './helpers-telemetry.js';
import { ERROR_CODES } from '@factory-ai/core/contract';
import { TelemetryError } from '../src/db/telemetry-errors.js';
import { storeOutage } from './helpers-outage.js';
import { HTTP_ACCEPTED, HTTP_OK, HTTP_SERVICE_UNAVAILABLE, trackApps } from './helpers-http.js';
import { registerStatsArea } from '../src/areas/stats.js';
import { forAreas } from './helpers-harness-area.js';

const { harness } = forAreas([registerStatsArea]);

const HTTP_INTERNAL_SERVER_ERROR = 500;
const track = trackApps();

describe('GET /api/stats: payload and attribution', () => {
    it('answers 202 while the cold read is running, then 200', async () => {
        let release: (() => void) | null = null;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const telemetry = stubTelemetryClient({
            rollups: async () => {
                await gate;
                return structuredClone(EMPTY_TELEMETRY);
            },
        });
        const h = await harness({ telemetry });
        const app = track(h.app);

        const cold = await app.inject({ method: 'GET', url: '/api/stats' });
        expect(cold.statusCode).toBe(HTTP_ACCEPTED);
        expect(cold.json().fetch.state).toBe('loading');

        (release as unknown as () => void)();
        await h.settle();

        const warm = await app.inject({ method: 'GET', url: '/api/stats' });
        expect(warm.statusCode).toBe(HTTP_OK);
        expect(warm.json().meta.stale).toBe(false);
    });

    it('serves telemetry with repo and freshness metadata, and no PR fields', async () => {
        const h = await harness();
        const app = track(h.app);
        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();

        const body = (await app.inject({ method: 'GET', url: '/api/stats' })).json();
        const EXPECTED_SESSIONS = 19;
        expect(body.telemetry.totals.sessions).toBe(EXPECTED_SESSIONS);
        // Tokens live only in the usage block: four separate types, never a collapsed total.
        expect(body.telemetry.totals.tokens).toBeUndefined();
        expect(body.telemetry.series.points[0].tokens).toBeUndefined();
        expect(body.telemetry.usage.totals.tokens.input).toBeGreaterThan(0);
        expect(Object.keys(body.telemetry.usage.totals.tokens).sort()).toEqual([
            'cacheCreation',
            'cacheRead',
            'input',
            'output',
        ]);
        expect(body.telemetry.usage.totals.counts.sessions).toBe(EXPECTED_SESSIONS);
        expect(body.meta.repos).toEqual([{ owner: 'Bellows-AI', name: 'bellows.ai' }]);
        // No auth hook in this harness, so the request carries no caller: the payload names the
        // local org, mode 'config' — the AUTH_MODE=none shape.
        expect(body.meta.organization).toEqual({
            mode: 'config',
            current: { id: 'default', name: 'default' },
            available: [{ id: 'default', name: 'default' }],
        });
        // The property the selector rests on: one element, equal to current, so the SPA needs no
        // second endpoint and no mode-specific branch in its markup.
        expect(body.meta.organization.available).toEqual([body.meta.organization.current]);
        expect(body.meta.ageSeconds).toBe(0);

        // The removal, pinned: the payload carries no PR stats and no PR metadata. A survivor of
        // the old envelope would silently render blank panels the type system cannot see.
        expect(body.stats).toBeUndefined();
        expect(body.meta.rateLimit).toBeUndefined();
        expect(body.meta.revert).toBeUndefined();
        expect(body.meta.baseBranch).toBeUndefined();
        expect(body.meta.persistence).toBeUndefined();
        expect(body.telemetry.prs).toBeUndefined();
        expect(body.telemetry.unmatched).toBeUndefined();
    });

    it('reports the two setup failures separately', async () => {
        const h = await harness();
        const app = track(h.app);
        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();

        const body = (await app.inject({ method: 'GET', url: '/api/stats' })).json();
        expect(body.meta.telemetry.otherRepoSessions).toBe(1);
        expect(body.meta.telemetry.sessionsWithoutHook).toBe(1);
    });

    it('counts a hook-less board session in sessionsWithoutHook AND in the totals', async () => {
        const h = await harness();
        const app = track(h.app);
        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();

        const body = (await app.inject({ method: 'GET', url: '/api/stats' })).json();
        // The fixture's one hook-less session owns 20000 uncached input tokens of the total.
        expect(body.meta.telemetry.sessionsWithoutHook).toBe(1);
        expect(body.telemetry.usage.totals.counts.sessions).toBe(body.telemetry.totals.sessions);
        expect(body.telemetry.usage.totals.tokens.input).toBe(518000);
    });

    it('names unresolved and other-repo usage in the diagnostics instead of hiding it', async () => {
        const h = await harness();
        const app = track(h.app);
        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();

        const { diagnostics } = (await app.inject({ method: 'GET', url: '/api/stats' })).json().telemetry.usage;
        expect(diagnostics.unresolvedOwnership).toMatchObject({ sessions: 1, tokens: { input: 6000 } });
        expect(diagnostics.excludedRepo).toMatchObject({ sessions: 1, tokens: { input: 90000 } });
    });
});

describe('GET /api/stats: range filtering and TTL', () => {
    const WITHIN_TTL_MS = 15_000;
    const PAST_TTL_MS = 31_000;

    it('filters sessions by overlap for a narrowed range', async () => {
        const h = await harness();
        const app = track(h.app);
        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();

        // The fixture's earliest session starts 2026-04-15 and the harness clock is pinned at
        // 2026-08-21, so a one-day lookback keeps only the two sessions inside it — but any
        // session straddling the lower bound must also survive.
        const EXPECTED_TOTAL_SESSIONS = 19;
        const body = (await app.inject({ method: 'GET', url: '/api/stats?range=day' })).json();
        expect(body.meta.range.preset).toBe('day');
        expect(body.telemetry.totals.sessions).toBeLessThan(EXPECTED_TOTAL_SESSIONS);
        expect(body.telemetry.coverage.from).toBe('2026-04-15T12:00:00Z');
    });

    it('re-reduces tokens per range and scope from the cached facts, with no second fetch', async () => {
        const telemetry = stubTelemetryClient();
        const h = await harness({ telemetry });
        const app = track(h.app);
        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();

        const all = (await app.inject({ method: 'GET', url: '/api/stats' })).json().telemetry.usage.totals;
        const day = (await app.inject({ method: 'GET', url: '/api/stats?range=day' })).json().telemetry.usage.totals;
        // Only the points of the last day count, however long the sessions that carry them ran.
        expect(day.tokens.input).toBeLessThan(all.tokens.input);
        expect(telemetry.rollupCalls).toBe(1);
    });

    it('does not refetch inside the TTL', async () => {
        const telemetry = stubTelemetryClient();
        const h = await harness({ telemetry });
        const app = track(h.app);
        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();
        expect(telemetry.rollupCalls).toBe(1);

        // Strictly inside the 30s TTL. Advancing to exactly the TTL is already stale.
        h.advance(WITHIN_TTL_MS);
        const RETRY_COUNT = 3;
        for (let i = 0; i < RETRY_COUNT; i += 1) await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();
        expect(telemetry.rollupCalls).toBe(1);
    });

    it('serves the stale entry and refetches exactly once past the TTL', async () => {
        const telemetry = stubTelemetryClient();
        const h = await harness({ telemetry });
        const app = track(h.app);
        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();

        h.advance(PAST_TTL_MS);
        const stale = await app.inject({ method: 'GET', url: '/api/stats' });
        expect(stale.statusCode).toBe(HTTP_OK);
        expect(stale.json().meta.stale).toBe(true);

        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();
        const EXPECTED_REFETCH_CALLS = 2;
        expect(telemetry.rollupCalls).toBe(EXPECTED_REFETCH_CALLS);
    });
});

describe('GET /api/stats: failure handling', () => {
    const PAST_TTL_MS = 31_000;
    const JUST_PAST_TTL_MS = 30_001;

    it('keeps serving the last good payload when a later read fails', async () => {
        let calls = 0;
        const telemetry = stubTelemetryClient({
            rollups: async () => {
                calls += 1;
                if (calls > 1) throw storeOutage('connect ECONNREFUSED 10.0.0.7:5432 (password=hunter2)');
                return structuredClone(EMPTY_TELEMETRY);
            },
        });
        const h = await harness({ telemetry });
        const app = track(h.app);
        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();

        h.advance(PAST_TTL_MS);
        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();

        const body = (await app.inject({ method: 'GET', url: '/api/stats' })).json();
        expect(body.telemetry).not.toBeNull();
        expect(body.meta.telemetry.stale).toBe(true);
        expect(body.meta.telemetry.reason).toBe('Telemetry could not be read');
        expect(JSON.stringify(body)).not.toContain('hunter2');
        expect(JSON.stringify(body)).not.toContain('ECONNREFUSED');
    });

    it('answers a generic 503 when the first read fails cold on an outage, never echoing the database text', async () => {
        const raw = 'connect ECONNREFUSED 10.0.0.7:5432 (user=svc password=hunter2)';
        const telemetry = stubTelemetryClient({
            rollups: async () => {
                throw storeOutage(raw);
            },
        });
        const h = await harness({ telemetry });
        const app = track(h.app);

        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();

        const res = await app.inject({ method: 'GET', url: '/api/stats' });
        expect(res.statusCode).toBe(HTTP_SERVICE_UNAVAILABLE);
        expect(res.json().code).toBe(ERROR_CODES.UNAVAILABLE);
        expect(res.body).not.toContain('ECONNREFUSED');
        expect(res.body).not.toContain('hunter2');
    });

    it('answers a generic 500 with the request id when the first read fails cold on anything else', async () => {
        const raw = 'relation "usage_fact" does not exist';
        const telemetry = stubTelemetryClient({
            rollups: async () => {
                throw new TelemetryError(raw, 'QUERY');
            },
        });
        const h = await harness({ telemetry });
        const app = track(h.app);

        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();

        const res = await app.inject({ method: 'GET', url: '/api/stats' });
        expect(res.statusCode).toBe(HTTP_INTERNAL_SERVER_ERROR);
        expect(res.json().code).toBe(ERROR_CODES.INTERNAL);
        expect(res.json().requestId).toEqual(expect.any(String));
        expect(res.body).not.toContain('usage_fact');
    });

    it('classifies an outage wrapped by the telemetry client as a 503', async () => {
        const telemetry = stubTelemetryClient({
            rollups: async () => {
                throw new TelemetryError('wrapped driver text', 'QUERY', { cause: storeOutage() });
            },
        });
        const h = await harness({ telemetry });
        const app = track(h.app);

        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();

        const res = await app.inject({ method: 'GET', url: '/api/stats' });
        expect(res.statusCode).toBe(HTTP_SERVICE_UNAVAILABLE);
        expect(res.body).not.toContain('wrapped driver text');
    });

    it('does not retry on every request while the failure is fresh', async () => {
        const telemetry = stubTelemetryClient({
            rollups: async () => {
                throw new Error('connection refused');
            },
        });
        const h = await harness({ telemetry });
        const app = track(h.app);

        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();
        expect(telemetry.rollupCalls).toBe(1);

        const RETRY_COUNT = 5;
        for (let i = 0; i < RETRY_COUNT; i += 1) await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();
        expect(telemetry.rollupCalls).toBe(1);

        h.advance(JUST_PAST_TTL_MS);
        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();
        const EXPECTED_RETRY_CALLS = 2;
        expect(telemetry.rollupCalls).toBe(EXPECTED_RETRY_CALLS);
    });

    it('collapses concurrent cold requests into one read', async () => {
        const telemetry = stubTelemetryClient();
        const h = await harness({ telemetry });
        const app = track(h.app);

        const CONCURRENT_REQUESTS = 5;
        await Promise.all(
            Array.from({ length: CONCURRENT_REQUESTS }, () => app!.inject({ method: 'GET', url: '/api/stats' }))
        );
        await h.settle();
        expect(telemetry.rollupCalls).toBe(1);
    });
});

describe('GET /api/stats: an empty repo source is one scope on every side', () => {
    it('agrees on sessions, tokens and task counts: nothing is in scope', async () => {
        const h = await harness({ repos: [] });
        const app = track(h.app);
        await app.inject({ method: 'GET', url: '/api/stats' });
        await h.settle();

        const body = (await app.inject({ method: 'GET', url: '/api/stats' })).json();
        const { telemetry, tasks } = body;
        expect(telemetry.totals.sessions).toBe(0);
        expect(telemetry.usage.totals.counts.sessions).toBe(0);
        expect(telemetry.usage.totals.tokens).toEqual({
            input: null,
            output: null,
            cacheRead: null,
            cacheCreation: null,
        });
        expect(tasks.tokens.all.output.tasks).toBe(0);
        expect(tasks.jobTurnsPerTask.tasks).toBe(0);
    });
});
