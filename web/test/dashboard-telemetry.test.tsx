import type { OrganizationMeta, TaskUsageStats, TelemetryStats } from '@factory-ai/core/contract';
import { emptyBlock } from '@factory-ai/core/usage';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { DashboardPage } from '../src/pages/DashboardPage.js';
import { DEFAULT_RANGE, DEFAULT_SCOPE } from '../src/components/RangeSelector.js';
import type { RangeSelection, ScopeSelection } from '../src/components/RangeSelector.js';
import type { FetchState, StatsPayload } from '../src/api/useStats.js';
import type { Session } from '../src/api/useSession.js';
import { idleTasks } from './fixtures.js';

/**
 * The page-level contract: the toolbar and its labeled groups, the rendered-data summary that
 * speaks for the payload, the freshness cluster, and the shared state model decided once above
 * the panels. Static markup only — the pure helpers behind the copy have their own suites.
 */

const CONFIG: OrganizationMeta = {
    mode: 'config',
    current: { id: 'bellows', name: 'Bellows AI' },
    available: [{ id: 'bellows', name: 'Bellows AI' }],
};

const META: StatsPayload['meta'] = {
    fetchedAt: '2026-08-21T12:00:00.000Z',
    ageSeconds: 0,
    stale: false,
    organization: CONFIG,
    repos: [{ owner: 'Bellows-AI', name: 'bellows.ai' }],
    range: { preset: 'custom', from: '2026-08-14T12:00:00.000Z', to: '2026-08-21T12:00:00.000Z' },
    scope: 'org',
    scopeLogin: null,
    telemetry: {
        status: 'ok',
        reason: null,
        source: 'postgres',
        fetchedAt: '2026-08-21T12:00:00.000Z',
        ageSeconds: 0,
        stale: false,
        repoFilter: ['Bellows-AI/bellows.ai'],
        otherRepoSessions: 1,
        sessionsWithoutHook: 1,
    },
} as StatsPayload['meta'];

/** A minimal "ready" telemetry: two measured sessions with real totals for the summary panel. */
const ACCEPTED_EDITS = 2;
const TOTAL_EDIT_DECISIONS = 3;
const READY_TELEMETRY = {
    totals: {
        sessions: 2,
        activeHours: 1.5,
        linesAdded: 5,
        linesRemoved: 2,
        editAcceptance: {
            accepted: ACCEPTED_EDITS,
            rejected: 1,
            decisions: TOTAL_EDIT_DECISIONS,
            ratio: ACCEPTED_EDITS / TOTAL_EDIT_DECISIONS,
        },
    },
    otherRepoSessions: 1,
    sessionsWithoutHook: 1,
    byUser: [],
    series: { granularity: 'day', points: [] },
    coverage: { from: null, to: null },
    usage: {
        totals: {
            ...emptyBlock('measured'),
            tokens: { input: 1200, output: 300, cacheRead: 4000, cacheCreation: 100 },
        },
        series: { granularity: 'day', points: [] },
        byUser: [],
        diagnostics: {
            unresolvedOwnership: { sessions: 0, tokens: emptyBlock('unmeasured').tokens },
            excludedRepo: { sessions: 0, tokens: emptyBlock('unmeasured').tokens },
        },
    },
} as unknown as TelemetryStats;

const NO_TELEMETRY = {
    totals: { sessions: 0 },
    otherRepoSessions: 0,
    sessionsWithoutHook: 0,
    byUser: [],
    series: { granularity: 'day', points: [] },
    coverage: { from: null, to: null },
    usage: {
        totals: emptyBlock('unmeasured'),
        series: { granularity: 'day', points: [] },
        byUser: [],
        diagnostics: {
            unresolvedOwnership: { sessions: 0, tokens: emptyBlock('unmeasured').tokens },
            excludedRepo: { sessions: 0, tokens: emptyBlock('unmeasured').tokens },
        },
    },
} as unknown as TelemetryStats;

const dist = (tasks: number) => ({ avg: null, p50: null, p95: null, tasks });
const tokenDists = (d: ReturnType<typeof dist>) => {
    const t = { ...d, partial: 0, tasksInScope: d.tasks };
    return { all: { input: t, cacheRead: t, cacheCreation: t, output: t }, byModel: [] };
};
const MEASURED_TASK_COUNT = 7;
const MEASURED_TASKS: TaskUsageStats = {
    tokens: tokenDists(dist(MEASURED_TASK_COUNT)),
    jobTurnsPerTask: dist(MEASURED_TASK_COUNT),
    agentTurnsPerTask: dist(MEASURED_TASK_COUNT),
    wallClockPerTask: dist(MEASURED_TASK_COUNT),
} as unknown as TaskUsageStats;
const UNMEASURED_TASKS: TaskUsageStats = {
    tokens: tokenDists(dist(0)),
    jobTurnsPerTask: dist(0),
    agentTurnsPerTask: dist(0),
    wallClockPerTask: dist(0),
} as unknown as TaskUsageStats;

const READY: StatsPayload = { telemetry: READY_TELEMETRY, tasks: MEASURED_TASKS, meta: META };
const EMPTY: StatsPayload = { telemetry: NO_TELEMETRY, tasks: UNMEASURED_TASKS, meta: META };
const PARTIAL: StatsPayload = { telemetry: NO_TELEMETRY, tasks: MEASURED_TASKS, meta: META };
const DISABLED: StatsPayload = { telemetry: null, tasks: null, meta: META };

const fakeTasks = idleTasks();

/** The selection META rendered, so nothing is pending. */
const SETTLED: RangeSelection = { preset: 'custom', from: '2026-08-14', to: '2026-08-21' };

const GITHUB_SESSION = { mode: 'github', user: { login: 'alice' } } as unknown as Session;
/** AUTH_MODE=none still answers /api/auth/me — with the local stand-in, whose mode is the tell. */
const LOCAL_SESSION = { mode: 'none', user: { login: '__local__' } } as unknown as Session;

interface RenderOpts {
    range?: RangeSelection;
    scope?: ScopeSelection;
    session?: Session | null;
    error?: string | null;
    progress?: FetchState | null;
    /** Whether the request for the requested selection is running; defaults to true. */
    reading?: boolean;
}

/** The shell context with the dashboard's range/scope wiring handed over. */
function ShellStub({ data, opts = {} }: { data: StatsPayload | null; opts?: RenderOpts }) {
    return (
        <Outlet
            context={{
                data,
                range: opts.range ?? DEFAULT_RANGE,
                setRange: () => {},
                scope: opts.scope ?? DEFAULT_SCOPE,
                setScope: () => {},
                session: opts.session ?? null,
                sessionLoading: false,
                sessionError: null,
                progress: opts.progress ?? null,
                error: opts.error ?? null,
                reading: opts.reading ?? true,
                tasks: fakeTasks,
            }}
        />
    );
}

const render = (data: StatsPayload | null, opts: RenderOpts = {}) =>
    renderToStaticMarkup(
        <MemoryRouter initialEntries={['/']}>
            <Routes>
                <Route element={<ShellStub data={data} opts={opts} />}>
                    <Route path="*" element={<DashboardPage />} />
                </Route>
            </Routes>
        </MemoryRouter>
    );

describe('page header', () => {
    it('renders exactly one h1 from the header primitive, with no subtitle: the repository count is said once, in the filter bar', () => {
        const html = render(READY);
        // The page's one h1 is the header's (issue 159); the freshness stamp moved into the toolbar.
        expect(html.match(/<h1/g)?.length).toBe(1);
        expect(html).toContain('<h1>Usage overview</h1>');
        expect(html).not.toContain('page-header-description');
        expect(html).not.toContain('page-header-meta');
        expect(html).not.toContain('page-header-actions');
        expect(html.slice(0, html.indexOf('</header>'))).not.toContain('bellows.ai');
        expect(html.match(/1 repository/g)).toHaveLength(1);
        expect(html).not.toContain('AI usage telemetry');
        expect(html).not.toContain('Refresh');
    });

    it('keeps the h1 and drops the loading text while the first read is cold', () => {
        const html = render(null);
        expect(html.match(/<h1/g)).toHaveLength(1);
        expect(html).not.toContain('AI usage telemetry');
        expect(html).not.toContain('loading…');
    });
});

describe('analytics toolbar', () => {
    /** The toolbar panel's own markup, up to the rendered-data summary that follows it. */
    const toolbar = (html: string) =>
        html.slice(html.indexOf('class="analytics-toolbar"'), html.indexOf('class="analytics-summary '));

    it('labels Range and Scope and shows repository coverage as plain text with a dot', () => {
        const html = toolbar(render(READY, { session: GITHUB_SESSION }));
        expect(html).toContain('>Range<');
        expect(html).toContain('>Scope<');
        // Read-only coverage, exact count: one repo renders as the singular — text, not a selector.
        const coverage = html.slice(html.indexOf('class="toolbar-coverage"'));
        expect(coverage.slice(0, coverage.indexOf('</p>'))).toContain('1 repository');
        expect(coverage.slice(0, coverage.indexOf('</p>'))).not.toContain('<button');
        expect(html).toContain('toolbar-coverage-dot');
        expect(html).not.toContain('>Repositories</legend>');
    });

    it('shows no coverage dot while coverage is unknown', () => {
        const html = toolbar(render(null));
        expect(html).toContain('class="toolbar-coverage"');
        expect(html).toContain('—');
        expect(html).not.toContain('toolbar-coverage-dot');
    });

    it('carries the freshness stamp inside the toolbar panel, with a decorative refresh glyph', () => {
        const html = toolbar(render(READY));
        const stamp = html.slice(html.indexOf('class="updated-at"'));
        expect(stamp).toContain('dateTime="2026-08-21T12:00:00.000Z"');
        const beforeText = stamp.slice(0, stamp.indexOf('Updated'));
        expect(beforeText).toContain('<svg class="icon"');
        expect(beforeText).toContain('aria-hidden="true"');
        // A glyph for the automatic poll, never a Refresh control.
        expect(html).not.toContain('Refresh');
        expect(toolbar(render(null))).toContain('Not updated yet');
    });

    it('keeps the polite live region mounted after the toolbar panel, empty until a change is pending', () => {
        const html = render(READY, { range: SETTLED });
        // The panel closes before the live region opens, and a settled selection says nothing.
        expect(toolbar(html).endsWith('</div><p ')).toBe(true);
        expect(html).toContain('<p class="analytics-summary visually-hidden" aria-live="polite"></p>');
        expect(html).not.toContain('data-busy');
    });

    it('renders no Scope in open mode: one option is not a choice', () => {
        // No session (signed out) and the none-mode local stand-in both get the read-only value.
        for (const session of [null, LOCAL_SESSION]) {
            const html = render(READY, { session });
            expect(html).toContain('id="range-select"');
            expect(html).not.toContain('>Scope<');
            expect(html).not.toContain('toolbar-value');
            expect(html).not.toContain('role="tablist"');
        }
    });

    it('renders the Scope tabs when the session carries a personal scope', () => {
        const html = render(READY, { session: GITHUB_SESSION });
        expect(html).toMatch(
            /<div[^>]*role="radiogroup"[^>]*aria-label="Scope"|<div[^>]*aria-label="Scope"[^>]*role="radiogroup"/
        );
        expect(html).toMatch(/aria-checked="true"[^>]*>Organization<\/button>/);
    });
});

describe('pending-change announcement', () => {
    it('says nothing in the live region while the selection is settled', () => {
        const html = render(READY, { range: SETTLED });
        expect(html).not.toContain('Aug 14–21 · Organization · 1 repository');
        expect(html).not.toContain('Updating to');
    });

    it('names what it is updating to, in the polite live region, on a pending change', () => {
        // The requested range (30 days) differs from what rendered (Aug 14–21).
        const html = render(READY, { range: { preset: 'month', from: '', to: '' } });
        expect(html).toMatch(/<p class="analytics-summary visually-hidden" aria-live="polite">Updating to [^<]+<\/p>/);
        // Seen, not read: the refresh glyph turns in place, so nothing on the page moves.
        expect(html).toMatch(/class="updated-at" data-busy="true"/);
    });

    it('spins the glyph while the request runs, also when an older error is still held', () => {
        const range = { preset: 'month', from: '', to: '' } as const;
        expect(render(READY, { range, reading: true })).toMatch(/class="updated-at" data-busy="true"/);
        expect(render(READY, { range, reading: true, error: 'connection refused' })).toMatch(
            /class="updated-at" data-busy="true"/
        );
    });

    it('stops the glyph when no request runs after a failed change, and leaves the live region as it is', () => {
        const html = render(READY, {
            range: { preset: 'month', from: '', to: '' },
            error: 'connection refused',
            reading: false,
        });
        expect(html).not.toContain('data-busy');
        expect(html).toMatch(/<p class="analytics-summary visually-hidden" aria-live="polite">Updating to [^<]+<\/p>/);
    });
});

describe('last updated', () => {
    it('renders relative copy with the precise stamp exposed through a time element', () => {
        const html = render(READY);
        expect(html).toContain('Updated');
        expect(html).toContain('dateTime="2026-08-21T12:00:00.000Z"');
        // The precise stamp is real text (focus-revealable), not a title-only secret.
        expect(html).toContain('updated-at-full');
    });

    it('says Not updated yet before any successful read', () => {
        expect(render(null)).toContain('Not updated yet');
    });
});

describe('the shared state model', () => {
    it('renders one status line and no metric shells on the initial load', () => {
        const html = render(null, { progress: { state: 'loading', startedAt: null, finishedAt: null, error: null } });
        expect(html).toContain('Preparing telemetry');
        expect(html).not.toContain('usage-summary');
        expect(html).not.toContain('class="card"');
    });

    it('renders one error region and no metric shells when a read fails with no data', () => {
        const html = render(null, { error: 'connection refused' });
        expect(html).toContain('connection refused');
        expect(html).toMatch(/role="alert"[^>]*>connection refused/);
        expect(html).not.toContain('usage-summary');
        expect(html).not.toContain('class="card"');
        // The Refresh control is gone; the error copy must not instruct the reader to use it.
        expect(html).not.toContain('Refresh');
    });

    it('keeps the last good data visible and names it when a later read fails', () => {
        const html = render(READY, { error: 'connection refused' });
        expect(html).toContain('showing the last successful');
        expect(html).toContain('Aug 14–21 · Organization · 1 repository');
        expect(html).toContain('usage-summary');
    });

    it('replaces every telemetry section with one coherent empty state', () => {
        const html = render(EMPTY);
        expect(html.match(/usage-empty/g)).toHaveLength(1);
        expect(html).not.toContain('Usage summary');
        expect(html).not.toContain('AI token usage');
        expect(html).not.toContain('Usage by user');
        expect(html).not.toContain('Per-task usage');
    });

    it('keeps Per-task usage beside the compact empty state when tasks were measured', () => {
        const html = render(PARTIAL);
        expect(html.match(/usage-empty/g)).toHaveLength(1);
        expect(html).toContain('Per-task usage');
        expect(html).not.toContain('AI token usage');
        expect(html).not.toContain('Usage by user');
    });

    it('omits telemetry analytics entirely when the feature is switched off', () => {
        const html = render(DISABLED);
        expect(html).not.toContain('usage-empty');
        expect(html).not.toContain('usage-summary');
        expect(html).not.toContain('Per-task usage');
    });

    it('renders the recent tasks outside the stats branch, in every state', () => {
        // Board data independence: completed jobs poll their own endpoint, so the recent-tasks
        // view renders even while the statistics read is cold or failing.
        expect(render(null)).toContain('Recent tasks');
        expect(render(READY)).toContain('Recent tasks');
        expect(render(EMPTY)).toContain('Recent tasks');
        expect(render(READY)).not.toContain('Task board');
    });

    it('puts Recent tasks last, on its own row, when ready', () => {
        const html = render(READY);
        expect(html).not.toContain('two-up');
        expect(html.indexOf('Per-task usage')).toBeLessThan(html.indexOf('Recent tasks'));
    });

    it('keeps Recent tasks in every state', () => {
        for (const data of [null, EMPTY, DISABLED]) {
            expect(render(data)).toContain('Recent tasks');
        }
    });

    it('renders the full telemetry page when the selection is ready', () => {
        const html = render(READY);
        expect(html).toContain('Usage summary');
        // The summary strip is self-evident; its heading only labels the region.
        expect(html).toMatch(/<h2 class="visually-hidden">Usage summary/);
        expect(html).toContain('AI token usage');
        expect(html).toContain('Per-task usage');
        // Usage is never broken down per person.
        expect(html).not.toContain('Usage by user');
        // The chart sits directly under the summary strip (By model, when there are model rows,
        // follows it — e2e/dashboard.spec.ts pins that order on the seeded data).
        expect(html.indexOf('Usage summary')).toBeLessThan(html.indexOf('AI token usage'));
        expect(html.indexOf('AI token usage')).toBeLessThan(html.indexOf('Per-task usage'));
    });
});
