import { describe, expect, it } from 'vitest';
import { run } from '../src/run.js';
import { recordingBoard, json, routed } from './harness.js';

/** Answers each path from `routes`; a path not listed fails the test by answering 404. */
function harness(routes: Record<string, () => Response>) {
    const { out, err, sent: calls, io } = recordingBoard(routed(routes));
    return { out, err, calls, io };
}

const visible = (overrides: Record<string, unknown> = {}) => ({
    repos: [
        { owner: 'acme', name: 'api', private: true, defaultBranch: 'main', pushedAt: null },
        { owner: 'acme', name: 'web', private: false, defaultBranch: 'trunk', pushedAt: null },
    ],
    installation: { account: 'acme' },
    meta: { fetchedAt: '2026-10-01T00:00:00.000Z', error: null },
    cursor: null,
    total: 2,
    ...overrides,
});

const workspace = (overrides: Record<string, unknown> = {}) => ({
    executors: [{ id: 'e1', name: 'mine', type: 'claude', suspended: false }],
    orgExecutors: [{ name: 'team', type: 'claude', suspended: true }],
    defaultExecutor: { scope: 'user', name: 'mine' },
    ...overrides,
});

describe('bellows repo list', () => {
    it('lists the repositories the board tracks, and reads nothing else', async () => {
        const { out, calls, io } = harness({ '/api/repos': () => json(visible()) });

        const code = await run(['repo', 'list', '--json'], io);

        expect(code).toBe(0);
        const envelope = JSON.parse(out.join(''));
        expect(envelope.command).toBe('repo list');
        expect(envelope.data.repos).toEqual([
            { repo: 'acme/api', private: true, defaultBranch: 'main' },
            { repo: 'acme/web', private: false, defaultBranch: 'trunk' },
        ]);
        expect(Object.keys(envelope.data).sort()).toEqual(['error', 'fetchedAt', 'repos']);
        // Read-only, and the workspace read is not part of it: nothing here is synced.
        expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /api/repos']);
    });

    it('prints one line per repo for a person', async () => {
        const { out, io } = harness({ '/api/repos': () => json(visible()) });

        expect(await run(['repo', 'list'], io)).toBe(0);

        const text = out.join('');
        expect(text).toContain('acme/api  private  main');
        expect(text).toContain('acme/web  public  trunk');
        for (const gone of ['visible', 'synced', 'workspace root']) expect(text).not.toContain(gone);
    });

    it('says so for an empty list, and carries the board error with the last good list', async () => {
        const empty = harness({ '/api/repos': () => json(visible({ repos: [] })) });
        expect(await run(['repo', 'list'], empty.io)).toBe(0);
        expect(empty.out.join('')).toContain('no repositories tracked');

        const stale = harness({
            '/api/repos': () => json(visible({ meta: { fetchedAt: null, error: 'GitHub is unreachable' } })),
        });
        expect(await run(['repo', 'list', '--json'], stale.io)).toBe(0);
        expect(JSON.parse(stale.out.join('')).data.error).toBe('GitHub is unreachable');
    });

    it('follows the cursor to the last page', async () => {
        const [api, web] = visible().repos;
        const { out, calls, io } = harness({
            '/api/repos': () => json(visible({ repos: [api], cursor: 'c 1' })),
            '/api/repos?cursor=c%201': () => json(visible({ repos: [web], cursor: null })),
        });
        expect(await run(['repo', 'list', '--json'], io)).toBe(0);
        expect(JSON.parse(out.join('')).data.repos.map((r: { repo: string }) => r.repo)).toEqual([
            'acme/api',
            'acme/web',
        ]);
        expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
            'GET /api/repos',
            'GET /api/repos?cursor=c%201',
        ]);
    });

    it.each([
        ['a missing cursor', (page: Record<string, unknown>) => ({ ...page, cursor: undefined })],
        ['a missing repos list', (page: Record<string, unknown>) => ({ ...page, repos: undefined })],
        ['a repos list that is not an array', (page: Record<string, unknown>) => ({ ...page, repos: 'acme/api' })],
        ['a missing total', (page: Record<string, unknown>) => ({ ...page, total: undefined })],
    ])('fails on %s and prints no repository', async (_name, break_) => {
        const { out, err, io } = harness({ '/api/repos': () => json(break_(visible())) });
        expect(await run(['repo', 'list'], io)).not.toBe(0);
        expect(err.join('')).toContain('the board answered a malformed repository page');
        expect(out.join('')).not.toContain('acme/');
    });

    it('fails on a malformed later page', async () => {
        const { out, err, io } = harness({
            '/api/repos': () => json(visible({ cursor: 'c1' })),
            '/api/repos?cursor=c1': () => json({ ...visible(), cursor: undefined }),
        });
        expect(await run(['repo', 'list'], io)).not.toBe(0);
        expect(err.join('')).toContain('the board answered a malformed repository page');
        expect(out.join('')).not.toContain('acme/');
    });

    it('stops a board that never reaches the last page, by its own total', async () => {
        const pages = new Map<string, () => Response>([['/api/repos', () => json(visible({ cursor: 'n0' }))]]);
        for (let i = 0; i < 20; i += 1) {
            pages.set(`/api/repos?cursor=n${i}`, () => json(visible({ cursor: `n${i + 1}` })));
        }
        const { out, err, io } = harness(Object.fromEntries(pages));
        expect(await run(['repo', 'list'], io)).not.toBe(0);
        expect(err.join('')).toContain('the board kept answering repository pages past its own total');
        expect(out.join('')).not.toContain('acme/');
    });

    const row = (i: number) => ({ owner: 'acme', name: `r${i}`, private: false, defaultBranch: null, pushedAt: null });
    const rows = (from: number, count: number) => Array.from({ length: count }, (_, i) => row(from + i));

    it('keeps walking when a later page reports a larger total', async () => {
        // A refresh between pages grew the list: page 1 said 100 in 50-row pages, later pages say 300.
        const routes: Record<string, () => Response> = {
            '/api/repos': () => json(visible({ repos: rows(0, 50), cursor: 'p1', total: 100 })),
        };
        for (let page = 1; page <= 5; page += 1) {
            routes[`/api/repos?cursor=p${page}`] = () =>
                json(visible({ repos: rows(page * 50, 50), cursor: page === 5 ? null : `p${page + 1}`, total: 300 }));
        }
        const { out, io } = harness(routes);
        expect(await run(['repo', 'list', '--json'], io)).toBe(0);
        expect(JSON.parse(out.join('')).data.repos).toHaveLength(300);
    });

    it.each([
        ['a non-final page with no rows', { repos: [], cursor: 'c2' }],
        ['a total of Infinity', { total: Number.POSITIVE_INFINITY }],
        ['a negative total', { total: -1 }],
        ['a fractional total', { total: 1.5 }],
        ['an empty meta', { meta: {} }],
        ['a meta that is an array', { meta: [] }],
        ['a meta without a fetchedAt', { meta: { error: null } }],
        ['a meta whose error is not a string', { meta: { fetchedAt: null, error: 5 } }],
    ])('fails on %s, first page or later', async (_name, broken) => {
        for (const where of ['first', 'later']) {
            const routes =
                where === 'first'
                    ? { '/api/repos': () => json(visible({ cursor: 'c1', ...broken })) }
                    : {
                          '/api/repos': () => json(visible({ cursor: 'c1' })),
                          '/api/repos?cursor=c1': () => json(visible({ cursor: 'c2', ...broken })),
                      };
            const { out, err, io } = harness(routes);
            expect(await run(['repo', 'list'], io), where).not.toBe(0);
            expect(err.join(''), where).toContain('the board answered a malformed repository page');
            expect(out.join(''), where).not.toContain('acme/');
        }
    });

    it('fails on a total written as 1e309, which JSON parses to Infinity', async () => {
        const text = JSON.stringify(visible({ total: 7 })).replace('"total":7', '"total":1e309');
        const { out, err, io } = harness({
            '/api/repos': () => new Response(text, { headers: { 'content-type': 'application/json' } }),
        });
        expect(await run(['repo', 'list'], io)).not.toBe(0);
        expect(err.join('')).toContain('the board answered a malformed repository page');
        expect(out.join('')).not.toContain('acme/');
    });

    it('fails rather than list a partial set when a later page fails', async () => {
        const { out, io } = harness({
            '/api/repos': () => json(visible({ cursor: 'c1' })),
            '/api/repos?cursor=c1': () => json({ error: 'unavailable', code: 'UNAVAILABLE' }, 503),
        });
        expect(await run(['repo', 'list'], io)).not.toBe(0);
        expect(out.join('')).not.toContain('acme/api');
    });
});

describe('bellows executor list', () => {
    it('lists personal then org profiles with their scope, suspension and the default', async () => {
        const { out, io } = harness({ '/api/workspace': () => json(workspace()) });

        expect(await run(['executor', 'list', '--json'], io)).toBe(0);

        expect(JSON.parse(out.join('')).data.executors).toEqual([
            {
                scope: 'user',
                name: 'mine',
                type: 'claude',
                model: null,
                runnerClass: null,
                suspended: false,
                default: true,
            },
            {
                scope: 'org',
                name: 'team',
                type: 'claude',
                model: null,
                runnerClass: null,
                suspended: true,
                default: false,
            },
        ]);
    });

    it('list shows the class an org profile runs on', async () => {
        const fixture = workspace({ orgExecutors: [{ name: 'team', type: 'claude', runnerClass: 'builds' }] });
        const json_ = harness({ '/api/workspace': () => json(fixture) });
        expect(await run(['executor', 'list', '--json'], json_.io)).toBe(0);
        expect(JSON.parse(json_.out.join('')).data.executors[1]).toMatchObject({ scope: 'org', runnerClass: 'builds' });

        const human = harness({ '/api/workspace': () => json(fixture) });
        expect(await run(['executor', 'list'], human.io)).toBe(0);
        expect(human.out.join('')).toBe(
            'user  mine  claude  active  default\norg  team  claude  class builds  active\n'
        );
    });

    it('shows each profile’s configured model, and nothing for one that names none', async () => {
        const fixture = workspace({ orgExecutors: [{ name: 'team', type: 'claude', model: 'claude-sonnet-5-5' }] });
        const human = harness({ '/api/workspace': () => json(fixture) });
        expect(await run(['executor', 'list'], human.io)).toBe(0);
        expect(human.out.join('')).toContain('org  team  claude  model claude-sonnet-5-5  active');
        expect(human.out.join('')).toContain('user  mine  claude  active');
    });

    it('shows why the provider migration suspended a row', async () => {
        const reason = 'No provider could be determined for this executor.';
        const fixture = workspace({
            orgExecutors: [{ name: 'team', type: 'claude', suspended: true, suspendedReason: reason }],
        });
        const human = harness({ '/api/workspace': () => json(fixture) });
        expect(await run(['executor', 'list'], human.io)).toBe(0);
        expect(human.out.join('')).toContain(`org  team  claude  suspended  reason: ${reason}`);
        const machine = harness({ '/api/workspace': () => json(fixture) });
        expect(await run(['executor', 'list', '--json'], machine.io)).toBe(0);
        expect(JSON.parse(machine.out.join('')).data.executors[1]).toMatchObject({ suspendedReason: reason });
    });

    it('renders the human form and an empty state', async () => {
        const some = harness({ '/api/workspace': () => json(workspace()) });
        expect(await run(['executor', 'list'], some.io)).toBe(0);
        expect(some.out.join('')).toBe('user  mine  claude  active  default\norg  team  claude  suspended\n');

        const none = harness({
            '/api/workspace': () => json(workspace({ executors: [], orgExecutors: [], defaultExecutor: null })),
        });
        expect(await run(['executor', 'list'], none.io)).toBe(0);
        expect(none.out.join('')).toBe('no executors\n');
    });

    it('shows the connection name, provider and scope, the id alone when the name is hidden, and a config override', async () => {
        const fixture = workspace({
            executors: [
                {
                    name: 'mine',
                    type: 'claude',
                    providerConnectionId: 'c1',
                    providerConnectionName: 'Team key',
                    providerConnectionProvider: 'anthropic',
                    providerConnectionScope: 'org',
                    configOverridesConnection: true,
                },
                { name: 'hidden', type: 'claude', providerConnectionId: 'c2' },
            ],
            orgExecutors: [{ name: 'team', type: 'claude', providerConnectionId: null }],
        });
        const json_ = harness({ '/api/workspace': () => json(fixture) });
        expect(await run(['executor', 'list', '--json'], json_.io)).toBe(0);
        const rows = JSON.parse(json_.out.join('')).data.executors;
        expect(rows[0]).toMatchObject({
            providerConnectionId: 'c1',
            providerConnectionName: 'Team key',
            providerConnectionProvider: 'anthropic',
            providerConnectionScope: 'org',
            configOverridesConnection: true,
        });
        expect(rows[2]).not.toHaveProperty('providerConnectionId');

        const human = harness({ '/api/workspace': () => json(fixture) });
        expect(await run(['executor', 'list'], human.io)).toBe(0);
        expect(human.out.join('')).toBe(
            [
                'user  mine  claude  connection Team key (anthropic, org)  config overrides connection  active  default',
                'user  hidden  claude  connection c2  active',
                'org  team  claude  active',
                '',
            ].join('\n')
        );
    });

    it('never carries a profile config through', async () => {
        const { out, io } = harness({
            '/api/workspace': () =>
                json(workspace({ executors: [{ name: 'mine', type: 'claude', config: { apiKey: 'sk-secret' } }] })),
        });

        await run(['executor', 'list', '--json'], io);

        expect(out.join('')).not.toContain('sk-secret');
    });
});

describe('bellows skill list', () => {
    const skills = [
        {
            name: 'jira',
            description: 'Work Jira items',
            requires: { tools: ['curl'], connections: [{ name: 'jira', env: [], selectedBy: 'connections' }] },
        },
    ];

    it('lists skills with their requirements', async () => {
        const { out, io } = harness({ '/api/skills': () => json({ skills }) });

        expect(await run(['skill', 'list'], io)).toBe(0);

        expect(out.join('')).toBe(
            'jira  Work Jira items  [requires tool:curl, connection:jira (select connections)]\n'
        );
    });

    it('prints the skills in the envelope, and says so when none are installed', async () => {
        const some = harness({ '/api/skills': () => json({ skills }) });
        await run(['skill', 'list', '--json'], some.io);
        expect(JSON.parse(some.out.join('')).data.skills).toEqual(skills);

        const none = harness({ '/api/skills': () => json({ skills: [] }) });
        await run(['skill', 'list'], none.io);
        expect(none.out.join('')).toBe('no skills installed\n');
    });
});

describe('bellows connection list', () => {
    const connection = {
        id: '3f2b6c1e-0000-4000-8000-000000000001',
        provider: 'jira',
        credential: 'oauth_grant',
        ownership: 'personal',
        principal: 'self',
        site: 'acme.atlassian.net',
        account: 'a@acme.test',
        access: 'read',
        status: 'active',
        createdAt: '2026-10-01T00:00:00.000Z',
    };

    it('lists the OAuth connections the caller may select, with no legacy label and no token', async () => {
        const { out, io } = harness({
            '/api/connections': () => json({ connections: [connection, { ...connection, id: 'u' }] }),
        });

        expect(await run(['connection', 'list'], io)).toBe(0);

        const text = out.join('');
        expect(text).toContain(`${connection.id}  jira  personal  oauth  read  acme.atlassian.net  a@acme.test`);
        expect(text).toContain('u  jira  personal  oauth');
        expect(text).not.toMatch(/legacy|token/i);
    });

    it('is empty without error when the caller has none', async () => {
        const { out, io } = harness({ '/api/connections': () => json({ connections: [] }) });
        expect(await run(['connection', 'list'], io)).toBe(0);
        expect(out.join('')).toBe('no connections available\n');
    });
});

describe('bellows job create --connection', () => {
    const ID = '3f2b6c1e-0000-4000-8000-000000000001';
    const OTHER = '3f2b6c1e-0000-4000-8000-000000000002';

    it('sends the selected connection ids in the create body, and nothing when absent', async () => {
        const { calls, io } = harness({ '/api/jobs': () => json({ id: 'job-1', status: 'queued' }, 201) });

        expect(await run(['job', 'create', '--connection', ID, '--connection', OTHER, '--', 'npm test'], io)).toBe(0);
        expect(await run(['job', 'create', '--', 'npm test'], io)).toBe(0);

        expect(calls[0]!.body).toEqual({ command: 'npm test', connections: [ID, OTHER] });
        expect(calls[1]!.body).toEqual({ command: 'npm test' });
    });

    it('has no --jira-connection flag', async () => {
        const { calls, io } = harness({ '/api/jobs': () => json({ id: 'job-1', status: 'queued' }, 201) });

        expect(await run(['job', 'create', '--jira-connection', ID, '--', 'npm test'], io)).not.toBe(0);
        expect(calls).toEqual([]);
    });
});
