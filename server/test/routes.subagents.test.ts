import { randomUUID } from 'node:crypto';
import { READ_FORBIDDEN } from '@factory-ai/core/pr';
import { describe, expect, it } from 'vitest';
import type { OrgSubagentRecord, OrgSubagentStore } from '../src/db/org-subagent-store.js';
import { GitHubReadError } from '../src/github/pr-read.js';
import { createRepoSource } from '../src/github/repo-source.js';
import type { RepoSubagentReader } from '../src/subagents.js';
import { buildSkillsApp } from './harness-settings.js';
import { listingClient } from './helpers-app-client.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { trackApps } from './helpers-http.js';
import { signedIn } from './helpers-identity.js';
import { staticRegistry } from './helpers-registry.js';

const track = trackApps();
const REVIEWER = {
    name: 'reviewer',
    description: 'Reviews',
    model: 'acme/large',
    permissions: 'edit: deny',
    prompt: 'Look.',
    path: '.opencode/agents/reviewer.md',
};
const READ = { revision: 'c1', subagents: [REVIEWER], unreadable: [], complete: true };

const ofOrg = (name: string, over: Partial<OrgSubagentRecord> = {}): OrgSubagentRecord => ({
    id: name,
    name,
    enabled: true,
    version: 3,
    content: `---\nname: ${name}\n---\nAs ${name}.\n`,
    updatedAt: '2026-01-02T00:00:00.000Z',
    updatedBy: null,
    ...over,
});

async function boot(repoSubagents?: RepoSubagentReader, records: () => OrgSubagentRecord[] = () => []) {
    const config = testConfig();
    const client = listingClient(async () => ({
        repos: [{ owner: 'acme', name: 'web', private: true, defaultBranch: 'main', pushedAt: null }],
        installation: { id: '1', account: 'acme', repositorySelection: 'selected' },
    }));
    // Only `list` is read here.
    const orgSubagents = { list: async () => records() } as unknown as OrgSubagentStore;
    const orgs = staticRegistry({ config, repos: createRepoSource({ client }), repoSubagents, orgSubagents });
    const app = track(await buildSkillsApp({ config, orgs }));
    return (query: string) => app.inject({ method: 'GET', url: `/api/subagents${query}` });
}

describe('GET /api/subagents', () => {
    it('lists the subagents of a repository, and one with its prompt', async () => {
        const reads: unknown[] = [];
        const get = await boot(async (repo, branch) => {
            reads.push([repo, branch]);
            return READ;
        });
        const { prompt, ...listed } = { ...REVIEWER, source: 'repo', revision: 'c1' };
        const all = await get('?repo=acme/web&branch=dev');
        expect(all.statusCode).toBe(200);
        expect(all.json()).toEqual({
            repo: 'acme/web',
            branch: 'dev',
            revision: 'c1',
            unreadable: [],
            complete: true,
            subagents: [listed],
        });
        const one = await get('?repo=acme/web&branch=dev&name=reviewer');
        expect(one.json().subagents).toEqual([{ ...listed, prompt }]);
        expect(reads).toEqual([
            ['acme/web', 'dev'],
            ['acme/web', 'dev'],
        ]);
    });

    it('refuses a subagent request it cannot answer, with a code', async () => {
        const get = await boot(async () => READ);
        for (const [query, status, code] of [
            ['?name=ghost', 404, 'UNKNOWN_SUBAGENT'],
            ['?repo=acme', 400, 'BAD_REPO'],
            ['?repo=acme/unknown', 400, 'UNKNOWN_REPO'],
            ['?repo=acme/web&branch=bad..name', 400, 'BAD_BASE_BRANCH'],
            ['?repo=acme/web&name=no%20such', 400, 'BAD_SUBAGENT'],
            ['?repo=acme/web&name=ghost', 404, 'UNKNOWN_SUBAGENT'],
        ] as const) {
            const response = await get(query);
            expect(response.statusCode, query).toBe(status);
            expect(response.json(), query).toMatchObject({ code });
        }
    });

    it('answers 503 when the subagents could not be confirmed', async () => {
        const failing = await boot(async () => {
            throw new GitHubReadError('forbidden', READ_FORBIDDEN);
        });
        const unread = await boot(async () => ({ ...READ, unreadable: ['.opencode/agents/x.md'], complete: false }));
        for (const response of [
            await failing('?repo=acme/web'),
            await (await boot())('?repo=acme/web'),
            await unread('?repo=acme/web&name=ghost'),
        ]) {
            expect(response.statusCode).toBe(503);
            expect(response.json()).toMatchObject({ code: 'UNAVAILABLE' });
        }
        expect((await unread('?repo=acme/web&name=reviewer')).statusCode).toBe(200);
    });

    it('adds the organization’s subagents, where the repository’s wins a shared name', async () => {
        const records = () => [ofOrg('off', { enabled: false }), ofOrg('planner'), ofOrg('reviewer')];
        const get = await boot(async () => READ, records);
        const both = (await get('?repo=acme/web')).json();
        expect(both.subagents.map((entry: { name: string; source: string }) => [entry.name, entry.source])).toEqual([
            ['reviewer', 'repo'],
            ['planner', 'org'],
        ]);
        const alone = (await get('')).json();
        expect(alone).toMatchObject({ repo: null, branch: null, revision: null, complete: true });
        expect(alone.subagents.map((entry: { name: string }) => entry.name)).toEqual(['planner', 'reviewer']);
        const [planner] = (await get('?name=planner')).json().subagents;
        expect(planner).toMatchObject({ source: 'org', path: null, revision: 'v3', prompt: 'As planner.' });
    });

    it('does not vouch for one of the organization’s when either read is not whole', async () => {
        const cut = await boot(
            async () => ({ ...READ, complete: false }),
            () => [ofOrg('planner')]
        );
        expect((await cut('?repo=acme/web&name=planner')).statusCode).toBe(503);
        const failed = await boot(
            async () => READ,
            () => {
                throw new Error('down');
            }
        );
        expect((await failed('?repo=acme/web')).statusCode).toBe(503);
    });
});

const ORG_ID = randomUUID();
const ORG_FILE =
    '---\nname: reviewer\ndescription: Reviews\nmodel: acme/large\npermission:\n  edit: deny\n---\nLook.\n';
const ORG_RECORD: OrgSubagentRecord = {
    id: ORG_ID,
    name: 'reviewer',
    enabled: true,
    version: 1,
    content: ORG_FILE,
    updatedAt: '2026-01-02T00:00:00.000Z',
    updatedBy: 'admin-cat',
};

/** A board whose store answers as `over` says; `calls` holds each write it was asked for. */
async function bootOrg(over: Partial<OrgSubagentStore> = {}) {
    const calls: unknown[] = [];
    const store: OrgSubagentStore = {
        list: async () => [ORG_RECORD],
        versions: async (id, before) => {
            calls.push(['versions', before]);
            return id === ORG_ID
                ? [{ version: 1, content: ORG_FILE, createdAt: ORG_RECORD.updatedAt, createdBy: 'admin-cat' }]
                : null;
        },
        create: async (input) => {
            calls.push(['create', input.name, input.content]);
            return { id: ORG_ID };
        },
        save: async (id, input) => {
            calls.push(['save', id, input.name, input.base]);
            return 'ok';
        },
        setEnabled: async (id, enabled) => {
            calls.push(['enabled', id, enabled]);
            return 'ok';
        },
        remove: async (id) => {
            calls.push(['remove', id]);
            return 'ok';
        },
        ...over,
    };
    const auth = memoryAuthStore();
    const cookies = {
        admin: await signedIn(auth, auth.seedMember('test-org', 'admin-cat', 'admin')),
        member: await signedIn(auth, auth.seedMember('test-org', 'octocat')),
    };
    const config = testConfig({ auth: githubAuth() });
    const app = track(await buildSkillsApp({ config, auth, orgs: staticRegistry({ config, orgSubagents: store }) }));
    const ask = (
        who: keyof typeof cookies,
        method: 'GET' | 'POST' | 'PUT' | 'DELETE',
        path = '',
        payload?: object | string
    ) =>
        app.inject({
            method,
            url: `/api/org/subagents${path}`,
            headers: { cookie: cookies[who] },
            ...(payload ? { payload } : {}),
            ...(typeof payload === 'string'
                ? { headers: { cookie: cookies[who], 'content-type': 'application/json' } }
                : {}),
        });
    return { ask, calls };
}

describe('/api/org/subagents', () => {
    it('shows a member what each subagent is for, and its versions with the file', async () => {
        const { ask } = await bootOrg();
        const { content: _content, ...row } = ORG_RECORD;
        const listed = await ask('member', 'GET');
        expect(listed.statusCode, listed.body).toBe(200);
        expect(listed.json()).toEqual({
            subagents: [{ ...row, description: 'Reviews', model: 'acme/large', permissions: 'edit: deny' }],
        });
        expect((await ask('member', 'GET', `/${ORG_ID}/versions`)).json().versions).toMatchObject([
            { content: ORG_FILE },
        ]);
        expect((await ask('member', 'GET', `/${randomUUID()}/versions`)).statusCode).toBe(404);
    });

    it('pages the versions: nextBefore, a before that reaches the store, and a 400 for a bad one', async () => {
        const many = Array.from({ length: 3 }, (_, n) => ({
            version: 7 - n,
            content: ORG_FILE,
            createdAt: ORG_RECORD.updatedAt,
            createdBy: null,
        }));
        const { ask, calls } = await bootOrg({ versions: async () => many });
        const page = (await ask('member', 'GET', `/${ORG_ID}/versions?before=8`)).json();
        expect(page.versions.map((v: { version: number }) => v.version)).toEqual([7, 6, 5]);
        expect(page.nextBefore).toBe(5);
        const last = await bootOrg();
        expect((await last.ask('member', 'GET', `/${ORG_ID}/versions`)).json()).toMatchObject({ nextBefore: null });
        expect(last.calls).toEqual([['versions', undefined]]);
        const seen = await bootOrg();
        await seen.ask('member', 'GET', `/${ORG_ID}/versions?before=3`);
        expect(seen.calls).toEqual([['versions', 3]]);
        expect(calls).toEqual([]);
        for (const before of ['0', '-1', '1.5', 'x', '', '1&before=2']) {
            const refused = await seen.ask('member', 'GET', `/${ORG_ID}/versions?before=${before}`);
            expect(refused.statusCode, before).toBe(400);
            expect(refused.json()).toMatchObject({ code: 'BAD_QUERY' });
        }
    });

    it('creates a file whose every non-ASCII character is escaped in the JSON', async () => {
        const { ask, calls } = await bootOrg();
        const file = `---\nname: wide\n---\n${'é'.repeat(30_000)}`;
        const escaped = JSON.stringify({ content: file }).replaceAll('é', '\\u00e9');
        expect(escaped.length).toBeGreaterThan(2 * 65_536 + 4096);
        const made = await ask('admin', 'POST', '', escaped);
        expect(made.statusCode, made.body).toBe(201);
        expect(calls).toEqual([['create', 'wide', file]]);
    });

    it('lets an admin create, save, switch off and delete one, and refuses a member', async () => {
        const { ask, calls } = await bootOrg();
        const writes = [
            ['POST', '', { content: ORG_FILE }, 201],
            ['PUT', `/${ORG_ID}`, { content: ORG_FILE, baseVersion: 1 }, 204],
            ['PUT', `/${ORG_ID}/enabled`, { enabled: false }, 204],
            ['DELETE', `/${ORG_ID}`, undefined, 204],
        ] as const;
        for (const [method, path, payload] of writes) {
            expect((await ask('member', method, path, payload)).statusCode, `${method} ${path}`).toBe(403);
        }
        expect(calls).toEqual([]);
        for (const [method, path, payload, status] of writes) {
            expect((await ask('admin', method, path, payload)).statusCode, `${method} ${path}`).toBe(status);
        }
        expect(calls).toEqual([
            ['create', 'reviewer', ORG_FILE],
            ['save', ORG_ID, 'reviewer', 1],
            ['enabled', ORG_ID, false],
            ['remove', ORG_ID],
        ]);
    });

    it('refuses a file no task could be offered, a taken name, a full list, a new name and a stale save, with a code', async () => {
        const { ask, calls } = await bootOrg();
        for (const content of [
            undefined,
            'Look.',
            '---\ndescription: no name\n---\nLook.',
            '---\nname: a\nmode: primary\n---\nLook.',
            `---\nname: a\n---\n${'x'.repeat(65_536)}`,
        ]) {
            const refused = await ask('admin', 'POST', '', { content });
            expect(refused.statusCode).toBe(400);
            expect(refused.json()).toMatchObject({ code: 'BAD_SUBAGENT' });
        }
        expect(calls).toEqual([]);
        for (const [answer, code] of [
            ['exists', 'SUBAGENT_EXISTS'],
            ['full', 'SUBAGENT_LIMIT'],
        ] as const) {
            const refused = await (await bootOrg({ create: async () => answer })).ask('admin', 'POST', '', {
                content: ORG_FILE,
            });
            expect(refused.statusCode).toBe(409);
            expect(refused.json()).toMatchObject({ code });
        }
        expect((await ask('admin', 'PUT', `/${ORG_ID}`, { content: ORG_FILE })).json()).toMatchObject({
            code: 'BAD_BODY',
        });
        for (const [answer, status, code] of [
            ['renamed', 400, 'BAD_SUBAGENT'],
            ['stale', 409, 'SUBAGENT_VERSION_STALE'],
            ['missing', 404, 'UNKNOWN_SUBAGENT'],
        ] as const) {
            const board = await bootOrg({ save: async () => answer });
            const refused = await board.ask('admin', 'PUT', `/${ORG_ID}`, { content: ORG_FILE, baseVersion: 1 });
            expect(refused.statusCode).toBe(status);
            expect(refused.json()).toMatchObject({ code });
        }
        const down = await bootOrg({
            list: async () => {
                throw Object.assign(new Error('down'), { code: 'CONNECTION_CLOSED' });
            },
        });
        expect((await down.ask('member', 'GET')).statusCode).toBe(503);
    });
});
