import { ADMIN_ROLE } from '@factory-ai/core/contract';
import { cleanup, configure, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router-dom';
import type { RouteObject } from 'react-router-dom';
import { afterEach, expect, vi } from 'vitest';
import { LOCAL_AUTHOR, loneTreeOf } from '../../e2e/fixtures/threads.js';
import type { Session } from '../src/api/useSession.js';
import { AppShell } from '../src/components/AppShell.js';
import { SetupRedirect } from '../src/onboarding/SetupRedirect.js';
import { SettingsLayout } from '../src/pages/SettingsLayout.js';
import { TasksLayout } from '../src/pages/TasksLayout.js';
import { forgetAll } from '../src/api/remembered.js';
import { ThemeProvider } from '../src/theme.js';

/**
 * The shared harness of the `*.dom.test.tsx` layer — files the `dom` project in vitest.config.ts
 * runs under jsdom, isolated, driving the real components with Testing Library. The
 * board is a stubbed `fetch`; the router is a memory data router over the route objects of the page
 * under test, inside the shell and layouts that page needs, so it owns the same polls, blockers and
 * links it owns in the browser. The whole app (`App.tsx`) is mounted only by `dom-app.tsx`, for the
 * suites that cover routing and the shell: importing it here would make every suite reach every page.
 */

// `find*`/`waitFor` give up after 1s by default, which a full run on a loaded machine outlasts —
// the same contention the 30s testTimeout in vitest.config.ts absorbs.
configure({ asyncUtilTimeout: 10_000 });

/** Addresses a page under test navigated to that the suite did not mount; see `Unmounted`. */
const unmounted: string[] = [];

afterEach(() => {
    const visited = unmounted.splice(0);
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    window.localStorage.clear();
    forgetAll();
    expect(visited, 'the test navigated to routes its suite did not mount').toEqual([]);
});

// jsdom lacks these; Headless UI and the theme controller reach for them on mount.
if (typeof window !== 'undefined') {
    window.matchMedia ??= (query: string) =>
        ({
            matches: false,
            media: query,
            onchange: null,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            addListener: () => undefined,
            removeListener: () => undefined,
            dispatchEvent: () => false,
        }) as MediaQueryList;
    globalThis.ResizeObserver ??= class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    Element.prototype.scrollIntoView ??= () => undefined;
}

export interface FetchCall {
    method: string;
    url: string;
    body: unknown;
    /** The request headers, lower-cased. */
    headers: Record<string, string>;
}

/** A route's answer: a JSON body (status 200), or an explicit status, or a held promise. */
export type FetchReply = unknown | { status: number; body?: unknown } | Promise<unknown>;

export type FetchHandler = (call: FetchCall) => FetchReply | undefined;

const statusReply = (reply: unknown): reply is { status: number; body?: unknown } =>
    typeof reply === 'object' && reply !== null && 'status' in reply && typeof reply.status === 'number';

function toResponse(reply: unknown): Response {
    if (statusReply(reply)) {
        return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
            status: reply.status,
            headers: { 'content-type': 'application/json' },
        });
    }
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
}

const TREE_READ = /^\/api\/jobs\/([^/?]+)\/tree$/;

/**
 * What a read the handler left unanswered gets instead of a 404: the tasks below a task, as a lone task, so a page that
 * reads them next to its own subject shows no error tile. A suite that is about the tree answers it itself.
 */
function defaultReply(call: FetchCall): unknown {
    const id = call.method === 'GET' ? TREE_READ.exec(call.url)?.[1] : undefined;
    return id === undefined ? undefined : loneTreeOf(id);
}

/**
 * Replaces `fetch` with `handler`, recording every call. A handler returning `undefined` answers
 * 404, so an unexpected request is visible in `calls` rather than hanging the page.
 */
export function stubFetch(handler: FetchHandler): FetchCall[] {
    const calls: FetchCall[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const raw = init.body;
        const call: FetchCall = {
            method: (init.method ?? 'GET').toUpperCase(),
            url,
            body: typeof raw === 'string' ? safeJson(raw) : raw,
            headers: Object.fromEntries(
                Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])
            ),
        };
        calls.push(call);
        const reply = (await handler(call)) ?? defaultReply(call);
        return reply === undefined ? new Response(null, { status: 404 }) : toResponse(reply);
    });
    return calls;
}

/** A controllable IntersectionObserver (jsdom has none): `reachEnd()` reports every observed node in view. */
export function stubIntersectionObserver(): { reachEnd: () => void } {
    const live = new Set<StubObserver>();
    class StubObserver {
        readonly nodes = new Set<Element>();
        readonly callback: IntersectionObserverCallback;
        constructor(callback: IntersectionObserverCallback) {
            this.callback = callback;
        }
        observe(node: Element) {
            this.nodes.add(node);
            live.add(this);
        }
        unobserve(node: Element) {
            this.nodes.delete(node);
        }
        disconnect() {
            this.nodes.clear();
            live.delete(this);
        }
        takeRecords() {
            return [];
        }
    }
    vi.stubGlobal('IntersectionObserver', StubObserver);
    return {
        reachEnd: () => {
            for (const observer of [...live]) {
                const entries = [...observer.nodes].map(
                    (target) => ({ isIntersecting: true, target }) as unknown as IntersectionObserverEntry
                );
                if (entries.length > 0) observer.callback(entries, observer as unknown as IntersectionObserver);
            }
        },
    };
}

function safeJson(raw: string): unknown {
    try {
        return JSON.parse(raw);
    } catch {
        return raw;
    }
}

/** The open board's member (AUTH_MODE=none): the stand-in account every local action is attributed to. */
export const OPEN_BOARD_SESSION: Session = {
    authenticated: true,
    user: { ...LOCAL_AUTHOR, githubUserId: 0 },
    role: ADMIN_ROLE,
    membership: { invitedAt: null, claimedAt: null },
    setup: { completed: true, done: [], skipped: [] },
    account: { createdAt: null, lastLoginAt: null },
    organization: { id: 'local', name: 'Local' },
    organizations: [],
    mode: 'none',
    mcp: false,
    deploymentMode: 'self-hosted',
    subscriptionToken: true,
    githubCredential: 'none',
};

/**
 * A data-router navigation builds a Node `Request` around jsdom's AbortSignal, which Node refuses
 * as foreign; nothing under test aborts a load, so the signal is dropped. Unstubbed after each test.
 */
export function acceptJsdomSignals() {
    const NodeRequest = globalThis.Request;
    vi.stubGlobal(
        'Request',
        class extends NodeRequest {
            constructor(input: RequestInfo | URL, init: RequestInit = {}) {
                const { signal: _signal, ...rest } = init;
                super(input, rest);
            }
        }
    );
}

/**
 * The test shell's catch-all. An address the suite did not mount fails the test in `afterEach`,
 * instead of silently landing elsewhere. The loader records it at navigation time, before any
 * render, so a test that stops waiting at the new pathname still fails. The real app's own catch-all
 * is covered by the whole-app suites (`dom-app.tsx`).
 */
function Unmounted() {
    return <div data-testid="unmounted-route">{useLocation().pathname}</div>;
}
const UNMOUNTED: RouteObject = {
    path: '*',
    element: <Unmounted />,
    loader: ({ request }) => {
        const { pathname, search } = new URL(request.url);
        unmounted.push(`${pathname}${search}`);
        return null;
    },
};

/** Mounts `routes` at `path` under a memory data router. */
export function renderPage(path: string, routes: RouteObject[]) {
    acceptJsdomSignals();
    const router = createMemoryRouter([...routes, UNMOUNTED], { initialEntries: [path] });
    const view = render(
        <ThemeProvider>
            <RouterProvider router={router} />
        </ThemeProvider>
    );
    return { ...view, router };
}

/** The shell the app routes live in: the setup gate, the app bar and the polls above the outlet. */
export const inShell = (...children: RouteObject[]): RouteObject => ({
    element: (
        <SetupRedirect>
            <AppShell />
        </SetupRedirect>
    ),
    children: [...children, UNMOUNTED],
});

/** `/settings/*`: the area layout that owns the workspace and environment polls. */
export const inSettings = (...children: RouteObject[]): RouteObject => ({
    path: 'settings',
    element: <SettingsLayout />,
    children,
});

/** `/tasks/*`: the area layout that owns the workspace poll. */
export const inTasks = (...children: RouteObject[]): RouteObject => ({
    path: 'tasks',
    element: <TasksLayout />,
    children,
});

/** Mounts one element at `path` under a memory data router, for a component that needs router context. */
export function renderAt(element: ReactNode, path = '/') {
    acceptJsdomSignals();
    const router = createMemoryRouter([{ path: '*', element }], { initialEntries: [path] });
    return { ...render(<RouterProvider router={router} />), router };
}

/**
 * jsdom has no object URLs: installs counting stand-ins (`blob:<n>`) and returns what was minted
 * and revoked. Left installed for the file (each dom file has its own jsdom); a mounted tree torn
 * down by the harness's cleanup may still revoke.
 */
export function stubObjectUrls() {
    const created: string[] = [];
    const revoked: string[] = [];
    URL.createObjectURL = () => {
        const url = `blob:${created.length}`;
        created.push(url);
        return url;
    };
    URL.revokeObjectURL = (url: string) => {
        revoked.push(url);
    };
    return {
        created,
        revoked,
    };
}

const SENTENCE_END = /[.!?](\s|$)/g;

/**
 * The copy guard of a settings page: under the title at most one sentence, and no section description
 * (a paragraph right under a panel heading). Said in `site/` instead.
 */
export function expectQuietSettingsCopy(): void {
    const description = document.querySelector('.page-header-description');
    const sentences = (description?.textContent ?? '').match(SENTENCE_END)?.length ?? 0;
    expect(sentences).toBeLessThanOrEqual(1);
    expect(document.querySelector('.panel-head + p.muted:not([role])')).toBeNull();
}
