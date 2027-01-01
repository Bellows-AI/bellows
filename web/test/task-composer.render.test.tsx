import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import type { UseRepos } from '../src/api/useRepos.js';
import type { UseWorkspace } from '../src/api/useWorkspace.js';
import { type ComposerDraftInput, ComposerDraftProvider } from '../src/composer-draft.js';
import { TaskComposerPage } from '../src/pages/TaskComposerPage.js';
import { TaskDetailPage } from '../src/pages/TaskDetailPage.js';
import { renderComposer } from './tasks-fixtures.js';
import { expectNoPlaceholder, idleTasks } from './fixtures.js';

describe('the tasks pages', () => {
    /**
     * Page-level renders through a real route tree: the pages read the tasks poll and the
     * workspace poll from the area's outlet context, both stubbed idle — effects never fire
     * under renderToStaticMarkup, so the loading posture is what a static render can see. The
     * point here is the page headings: one h1 per page, no competing inner title.
     */
    const fakeTasks = idleTasks();
    const idleWorkspace = {
        data: null,
        loading: true,
        error: null,
        saving: false,
        saveExecutors: async () => null,
        listExecutorConfigs: async () => null,
    } as unknown as UseWorkspace;
    const idleRepos = { data: null, loading: true, error: null, refresh: () => {} } as unknown as UseRepos;

    const renderPage = (path: string, sessionLoading = false) =>
        renderToStaticMarkup(
            <MemoryRouter initialEntries={[path]}>
                {/* The shell's draft store, as AppShell mounts it around the routed page. */}
                <ComposerDraftProvider session={null}>
                    <Routes>
                        <Route
                            element={
                                <Outlet
                                    context={{
                                        tasks: fakeTasks,
                                        workspace: idleWorkspace,
                                        repos: idleRepos,
                                        sessionLoading,
                                    }}
                                />
                            }
                        >
                            <Route path="tasks">
                                <Route index element={<TaskComposerPage />} />
                                <Route path=":id" element={<TaskDetailPage />} />
                            </Route>
                        </Route>
                    </Routes>
                </ComposerDraftProvider>
            </MemoryRouter>
        );

    it('holds the composer behind a skeleton until the session is known, so nothing restores early', () => {
        const html = renderPage('/tasks', true);
        expect(html).toContain('<h1>What should we work on?</h1>');
        expect(html).toContain('skeleton-card');
        expect(html).toContain('Loading your draft…');
        expect(html).not.toContain('<textarea');
        expect(html).not.toContain('Loading your workspace');
    });

    it('the composer page names itself "What should we work on?", once', () => {
        const html = renderPage('/tasks');
        expect(html.match(/<h1/g)?.length).toBe(1);
        expect(html).toContain('<h1>What should we work on?</h1>');
        expect(html).not.toContain('eyebrow');
        expect(html).not.toContain('<h2>Tasks</h2>');
        // No routine description repeating what the composer itself shows.
        expect(html).not.toContain('page-header-description');
    });

    it('the detail page keeps the plain Tasks heading until the thread lands', () => {
        const html = renderPage('/tasks/22222222-2222-4222-8222-222222222222');
        expect(html.match(/<h1/g)?.length).toBe(1);
        expect(html).toContain('<h1>Tasks</h1>');
    });
});

describe('TaskComposer', () => {
    it('waits for the workspace before offering any choice', () => {
        const html = renderComposer({ workspaceLoaded: false });
        expect(html).toMatch(/Loading your workspace/);
        expect(html).not.toContain('<textarea');
    });

    it('says so, with a way back in, when the workspace could not be loaded', () => {
        const html = renderComposer({ workspaceLoaded: false, workspaceError: 'Request failed (503)' });
        expect(html).toContain('Request failed (503)');
        expect(html).toContain('Retry');
    });

    // "Not known" and "confirmed empty" are different sentences: a repository read that is still
    // out, failed, or answered with a named error must never read as "no repositories are tracked".
    it('waits for the repositories read, without claiming none are tracked', () => {
        const html = renderComposer({ repos: null });
        expect(html).toMatch(/Loading repositories/);
        expect(html).not.toContain('<textarea');
        expect(html).not.toContain('No repositories tracked');
    });

    it('names a failed or errored repositories read, with a retry, and never calls it empty', () => {
        const html = renderComposer({ repos: null, reposError: 'GitHub is unreachable' });
        expect(html).toContain('GitHub is unreachable');
        expect(html).toContain('Retry');
        expect(html).not.toContain('No repositories tracked');
        expect(html).not.toContain('<textarea');
    });

    it('says no repositories are tracked only for a confirmed empty list', () => {
        const html = renderComposer({ repos: [], restored: restoredDraft({ draft: 'fix it' }) });
        expect(html).toContain('No repositories tracked');
        expect(html).not.toContain('Loading repositories');
    });

    it('offers one repository option per selection, first repository selected by default', () => {
        // The composer stamps the task with a repo. The default is the FIRST selected repository —
        // a member who picked repositories means their tasks to be stamped with one, not with
        // nothing; with none selected the trigger asks for a selection (issue 263), as the
        // executor select does for its own empty list.
        const html = renderComposer({
            repos: [
                { owner: 'acme', name: 'web' },
                { owner: 'acme', name: 'api' },
            ],
        });
        // The Listbox server-renders the trigger only — the options are client-side — so the
        // trigger's text is the selected repository, and the visible label names the control.
        const repoTrigger = html.slice(html.indexOf('Repository'), html.indexOf('Executor'));
        expect(repoTrigger).toContain('>web</span></button>');
        expect(repoTrigger).not.toContain('acme/api');
        const none = renderComposer({ repos: [] });
        const noneTrigger = none.slice(none.indexOf('Repository'), none.indexOf('Executor'));
        expect(noneTrigger).toContain('>Select a repository</span></button>');
    });

    // A task always runs through a configured profile. The first is selected initially; with no
    // profiles the composer names the missing requirement and cannot start.
    it('preselects the first configured executor and blocks when there is none', () => {
        const trigger = (html: string) => html.slice(html.indexOf('Executor'), html.indexOf('aria-label="Model'));

        const one = renderComposer({ repos: [], executors: [{ name: 'main', type: 'claude', scope: 'user' }] });
        expect(trigger(one)).toContain('>main</span></button>');

        const two = renderComposer({
            repos: [],
            executors: [
                { name: 'main', type: 'claude', scope: 'user' },
                { name: 'heavy', type: 'claude', scope: 'user' },
            ],
        });
        expect(trigger(two)).toContain('>main</span></button>');

        const empty = renderComposer({ repos: [], executors: [] });
        expect(trigger(empty)).toContain('>No executor configured</span></button>');
    });

    it('preselects the poll-resolved default over the first row (issue 215, the preference by 391)', () => {
        const trigger = (html: string) => html.slice(html.indexOf('Executor'), html.indexOf('aria-label="Model'));

        const html = renderComposer({
            repos: [],
            executors: [
                { name: 'main', type: 'claude', scope: 'user' },
                { name: 'heavy', type: 'claude', scope: 'user' },
            ],
            defaultExecutor: { name: 'heavy', scope: 'user' },
        });
        expect(trigger(html)).toContain('>heavy</span></button>');
    });

    it('keeps the composer reachable when no repository is tracked, and says where to fix that', () => {
        // The launch itself is blocked by the no-repos verdict, tested below; the banner under the
        // prompt points at Settings.
        const html = renderComposer({ repos: [], restored: restoredDraft({ draft: 'fix it' }) });
        expect(html).toContain('<textarea');
        expect(html).toContain('aria-label="Start task"');
        expect(html).toContain('href="/settings/repos?return=/tasks/new"');
        // aria-label, not aria-labelledby: the ListboxButton's label context overrides a
        // labelledby that points outside it, so each select carries its name directly (issue 190).
        // The chip shows only its value, so the name carries the field AND the visible value
        // (label in name): a speech-input member can say what they see.
        const chips = renderComposer({
            repos: [],
            executors: [{ name: 'main', type: 'claude', scope: 'user' }],
        });
        expect(chips).toContain('aria-label="Repository: Select a repository"');
        expect(chips).toContain('aria-label="Executor: main"');
    });
});

const START_RE = /<button type="button" class="primary chat-input-send"[^>]*aria-label="Start task"[^>]*>/;

describe('TaskComposer — the prompt and the launch', () => {
    it('asks what the agent should do, and shows the example without prefilling it', () => {
        const html = renderComposer({});
        expect(html).toContain('What should the agent do?');
        expect(html).not.toContain('What should we work on?');
        expect(html).not.toContain('Include the outcome, relevant files or issue, and checks to run.');
        expect(html).not.toContain('composer-helper');
        expect(html).toContain('placeholder="/factory-fix TICKET-XXX"');
        // The example is the placeholder, never the value: an empty textarea carries no text.
        expect(html).not.toContain('>/factory-fix TICKET-XXX');
    });

    it('starts against a selected, ready repository, saying nothing routine: the chips show what will run (#571)', () => {
        const html = renderComposer({ restored: restoredDraft({ draft: 'fix it' }) });
        expect(html).not.toContain('banner-bad');
        expect(html).not.toContain('banner-info');
        const start =
            html.match(
                /<button type="button" class="primary chat-input-send"[^>]*aria-label="Start task"[^>]*>/
            )?.[0] ?? '';
        expect(start).not.toContain('aria-describedby');
        expect(start).not.toContain('disabled');
    });

    it('labels the launch, and the in-flight state too', () => {
        const idle = renderComposer({});
        expect(idle).toMatch(START_RE);
        const busy = renderComposer({ sending: true });
        expect(busy.match(START_RE)?.[0]).toContain('aria-busy="true"');
        expect(busy).toContain('Starting the task…');
    });

    it("shows the board's refusal in place, as an alert, with the draft intact", () => {
        const html = renderComposer({ actionError: 'Could not queue the task (503)' });
        expect(html).toContain('Could not queue the task (503)');
        expect(html).toContain('role="alert"');
        expect(html).toContain('<textarea');
    });

    it('never emits a placeholder value', () => {
        const html = renderComposer({
            repos: [{ owner: 'acme', name: 'web' }],
            executors: [{ name: 'main', type: 'claude', scope: 'user' }],
            actionError: null,
        });
        expectNoPlaceholder(html);
    });

    it('gathers repository, base branch, executor and model as one row of chips, with no section around them', () => {
        const html = renderComposer({
            repos: [{ owner: 'acme', name: 'web' }],
            executors: [{ name: 'main', type: 'claude', scope: 'user' }],
        });
        expect(html).toContain('class="composer-context"');
        expect(html.match(/class="composer-context-item"/g) ?? []).toHaveLength(4);
        // The full value stays reachable off the truncated trigger through the title attribute,
        // beside the listbox itself.
        expect(html).toContain('title="acme/web"');
        expect(html).toContain('title="main"');
    });
});

describe('the redesigned composer (#280)', () => {
    const START = /<button type="button" class="primary chat-input-send"[^>]*aria-label="Start task"[^>]*>/;
    const startButton = (html: string) => html.match(START)?.[0] ?? '';

    it('makes the prompt the one surface: no numbered steps, no secondary cards (#571)', () => {
        const html = renderComposer({});
        // The page's h1 carries the question; the composer adds no heading of its own.
        expect(html).not.toContain('<h2');
        expect(html).not.toContain('What should we work on?');
        expect(html).not.toContain('Readiness');
        expect(html.match(/class="panel /g) ?? []).toHaveLength(0);
        expect(html.match(/class="chat-input"/g) ?? []).toHaveLength(1);
        expect(html).toContain(
            '<label for="composer-prompt" class="composer-visually-hidden">What should the agent do?</label>'
        );
    });

    it('puts Start inside the field and the context chips in the row below it', () => {
        const html = renderComposer({ restored: restoredDraft({ draft: 'fix it' }) });
        const order = [
            'class="composer task-compose drop-zone"',
            'class="chat-input"',
            '<textarea',
            'aria-label="Start task"',
            'class="chat-input-bar"',
            'aria-label="Repository: acme/web"',
            'aria-label="Executor: main"',
        ].map((marker) => html.indexOf(marker));
        expect(order.every((at) => at >= 0)).toBe(true);
        expect(order).toEqual([...order].sort((a, b) => a - b));
        // The chips show their value, not a visible field label beside it.
        expect(html).not.toContain('class="composer-label"');
    });

    describe('the repository must be tracked and chosen', () => {
        const draft = (patch: Partial<ComposerDraftInput> = {}) => restoredDraft({ draft: 'fix it', ...patch });

        const NONE_TRACKED = [
            'No repositories tracked',
            'Track a repository in Settings to run a task.',
            'href="/settings/repos?return=/tasks/new"',
        ];

        type Row = {
            label: string;
            input: Parameters<typeof renderComposer>[0];
            /** Start is held (true) or clickable (false); absent = not asserted. */
            disabled?: boolean;
            has?: string[];
            lacks?: string[];
        };

        const rows: Row[] = [
            {
                label: 'holds Start when the tracked list is confirmed empty, and says why',
                input: { repos: [], restored: draft() },
                disabled: true,
                has: NONE_TRACKED,
            },
            {
                label: 'does not claim "no repositories tracked" while the read is out',
                input: { repos: null, restored: draft() },
                lacks: ['No repositories tracked', 'aria-label="Start task"'],
            },
            {
                label: 'does not claim "no repositories tracked" when the read failed',
                input: { repos: null, reposError: 'Request failed (503)', restored: draft() },
                has: ['Request failed (503)'],
                lacks: ['No repositories tracked', 'aria-label="Start task"'],
            },
            {
                label: 'requires a selection when repositories are tracked but none is chosen',
                input: {
                    repos: [{ owner: 'acme', name: 'web' }],
                    restored: draft({ repo: '', repoTouched: true }),
                },
                disabled: true,
                has: ['No repository selected'],
                lacks: ['No repositories tracked'],
            },
            {
                label: 'lets any tracked repository launch: there is no sync state to wait on',
                input: {
                    repos: [
                        { owner: 'acme', name: 'web' },
                        { owner: 'acme', name: 'api' },
                    ],
                    restored: draft({ repo: 'acme/api' }),
                },
                disabled: false,
                lacks: ['No repositories tracked', 'not synced', 'No repository selected'],
            },
        ];

        it.each(rows.map((row) => [row.label, row] as const))(
            '%s',
            (_label, { input, disabled, has = [], lacks = [] }) => {
                const html = renderComposer(input);
                if (disabled === true) expect(startButton(html)).toContain('disabled=""');
                if (disabled === false) expect(startButton(html)).not.toContain('disabled=""');
                for (const text of has) expect(html).toContain(text);
                for (const text of lacks) expect(html).not.toContain(text);
            }
        );
    });

    it('renders no About <field> help triggers; the chips keep their values', () => {
        const html = renderComposer({});
        expect(html).not.toContain('About Repository');
        expect(html).not.toContain('About Executor');
        expect(html).not.toContain('composer-help');
        expect(html).toContain('aria-label="Repository: acme/web"');
        expect(html).toContain('aria-label="Executor: main"');
    });

    it('the repository chip shows the short name and keeps the full owner/name in its name and title', () => {
        const html = renderComposer({});
        const chip = html.match(/<button[^>]*aria-label="Repository: acme\/web"[^>]*>.*?<\/button>/)?.[0] ?? '';
        expect(chip).toContain('title="acme/web"');
        expect(chip).toContain('>web</span>');
        expect(chip).not.toContain('>acme/web</span>');
    });

    it('Start is a circular arrow-up icon button that keeps its description', () => {
        const html = renderComposer({});
        const at = html.search(START_RE);
        const start = html.slice(at, html.indexOf('</button>', at));
        expect(start).toContain('aria-describedby="composer-blocker"');
        expect(start).toContain('<svg');
        expect(start).toContain('M12 19V5');
    });

    it('carries no keyboard hint, and keeps Start an arrow with no text', () => {
        const html = renderComposer({});
        expect(html).not.toContain('chat-input-hint');
        expect(html).not.toContain('new line');
        expect(html.match(START_RE)?.[0]).not.toContain('>Start task<');
        expect(html).not.toContain('>Start task</button>');
    });

    it('counts the request against the board limit, and blocks it red past the limit', () => {
        const fresh = renderComposer({});
        expect(fresh).not.toContain('composer-counter');
        expect(fresh).not.toContain('composer-prompt-count');

        const near = renderComposer({ restored: restoredDraft({ draft: 'x'.repeat(15_000) }) });
        expect(near).toContain('15,000 / 16,384');
        expect(near).toContain('aria-describedby="composer-prompt-count"');
        expect(near).not.toContain('composer-counter is-over');

        const over = renderComposer({ restored: restoredDraft({ draft: 'x'.repeat(16_385) }) });
        expect(over).toContain('16,385 / 16,384');
        expect(over).toContain('composer-counter is-over');
        expect(over).toContain('class="banner-bad"');
        expect(over).toContain('Request too long');
        expect(startButton(over)).toContain('disabled=""');
    });

    it('opens a fresh composer with Start disabled and no red banner: the empty prompt is quiet status text', () => {
        // The composer starts empty, which is exactly the state a fresh render has — and a dark
        // button with no reason on screen is a task that cannot start.
        const html = renderComposer({});
        const LOOKBEHIND_CHARS = 200;
        const start = html.slice(
            html.indexOf('aria-label="Start task"') - LOOKBEHIND_CHARS,
            html.indexOf('aria-label="Start task"')
        );
        expect(start).toContain('disabled');
        expect(html).not.toContain('banner-bad');
        expect(html).not.toContain('banner-info');
        expect(html).not.toContain('Describe the task to continue.');
        expect(startButton(html)).toContain('aria-describedby="composer-blocker"');
    });

    it('raises the missing executor as a red banner with the way to fix it, and points Start at it', () => {
        const html = renderComposer({ executors: [] });
        const banner = html.slice(html.indexOf('class="banner-bad"'));
        expect(banner).toContain('No executor configured');
        expect(banner).toContain('href="/settings/providers?return=/tasks/new"');
        expect(banner).toContain('Add an executor in Settings');
        expect(html).toContain('id="composer-readiness"');
        expect(startButton(html)).toContain('aria-describedby="composer-readiness"');
        expect(startButton(html)).toContain('disabled=""');
    });

    it('restores a held draft exactly: request, executor, repository and base branch', () => {
        const html = renderComposer({
            repos: [
                { owner: 'acme', name: 'web' },
                { owner: 'acme', name: 'api' },
            ],
            executors: [
                { name: 'main', type: 'claude-code', scope: 'user' },
                { name: 'heavy', type: 'claude-code', scope: 'user' },
            ],
            restored: restoredDraft({
                draft: 'fix the login crash',
                executor: 'heavy',
                repo: 'acme/api',
                repoTouched: true,
                baseBranch: '',
            }),
        });
        expect(html).toContain('>fix the login crash</textarea>');
        expect(html).toContain('title="heavy"');
        expect(html).toContain('title="acme/api"');
        expect(startButton(html)).not.toContain('disabled=""');
    });
});

/** A held draft for the default fixture lists (acme/web, main), with any field overridden. */
function restoredDraft(overrides: Partial<ComposerDraftInput>): ComposerDraftInput {
    return {
        draft: '',
        executor: 'main',
        executorScope: 'user',
        repo: 'acme/web',
        repoTouched: false,
        baseBranch: '',
        model: '',
        ...overrides,
    };
}
