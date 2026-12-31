import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { OrgSubagentRecord, OrgSubagentStore } from '../src/db/org-subagent-store.js';
import { buildSkillsApp } from './harness-settings.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { trackApps } from './helpers-http.js';
import { signedIn } from './helpers-identity.js';
import { staticRegistry } from './helpers-registry.js';

const track = trackApps();
const ID = randomUUID();
const FILE = '---\nname: reviewer\ndescription: Reviews\nmodel: acme/large\npermission:\n  edit: deny\n---\nLook.\n';
const RECORD: OrgSubagentRecord = {
    id: ID,
    name: 'reviewer',
    enabled: true,
    version: 1,
    content: FILE,
    updatedAt: '2026-01-02T00:00:00.000Z',
    updatedBy: 'admin-cat',
};

/** A board whose store answers as `over` says; `calls` holds each write it was asked for. */
async function boot(over: Partial<OrgSubagentStore> = {}) {
    const calls: unknown[] = [];
    const store: OrgSubagentStore = {
        list: async () => [RECORD],
        versions: async (id, before) => {
            calls.push(['versions', before]);
            return id === ID
                ? [{ version: 1, content: FILE, createdAt: RECORD.updatedAt, createdBy: 'admin-cat' }]
                : null;
        },
        create: async (input) => {
            calls.push(['create', input.name, input.content]);
            return { id: ID };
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
        const { ask } = await boot();
        const { content: _content, ...row } = RECORD;
        const listed = await ask('member', 'GET');
        expect(listed.statusCode, listed.body).toBe(200);
        expect(listed.json()).toEqual({
            subagents: [{ ...row, description: 'Reviews', model: 'acme/large', permissions: 'edit: deny' }],
        });
        expect((await ask('member', 'GET', `/${ID}/versions`)).json().versions).toMatchObject([{ content: FILE }]);
        expect((await ask('member', 'GET', `/${randomUUID()}/versions`)).statusCode).toBe(404);
    });

    it('pages the versions: nextBefore, a before that reaches the store, and a 400 for a bad one', async () => {
        const many = Array.from({ length: 3 }, (_, n) => ({
            version: 7 - n,
            content: FILE,
            createdAt: RECORD.updatedAt,
            createdBy: null,
        }));
        const { ask, calls } = await boot({ versions: async () => many });
        const page = (await ask('member', 'GET', `/${ID}/versions?before=8`)).json();
        expect(page.versions.map((v: { version: number }) => v.version)).toEqual([7, 6, 5]);
        expect(page.nextBefore).toBe(5);
        const last = await boot();
        expect((await last.ask('member', 'GET', `/${ID}/versions`)).json()).toMatchObject({ nextBefore: null });
        expect(last.calls).toEqual([['versions', undefined]]);
        const seen = await boot();
        await seen.ask('member', 'GET', `/${ID}/versions?before=3`);
        expect(seen.calls).toEqual([['versions', 3]]);
        expect(calls).toEqual([]);
        for (const before of ['0', '-1', '1.5', 'x', '', '1&before=2']) {
            const refused = await seen.ask('member', 'GET', `/${ID}/versions?before=${before}`);
            expect(refused.statusCode, before).toBe(400);
            expect(refused.json()).toMatchObject({ code: 'BAD_QUERY' });
        }
    });

    it('creates a file whose every non-ASCII character is escaped in the JSON', async () => {
        const { ask, calls } = await boot();
        const file = `---\nname: wide\n---\n${'é'.repeat(30_000)}`;
        const escaped = JSON.stringify({ content: file }).replaceAll('é', '\\u00e9');
        expect(escaped.length).toBeGreaterThan(2 * 65_536 + 4096);
        const made = await ask('admin', 'POST', '', escaped);
        expect(made.statusCode, made.body).toBe(201);
        expect(calls).toEqual([['create', 'wide', file]]);
    });

    it('lets an admin create, save, switch off and delete one, and refuses a member', async () => {
        const { ask, calls } = await boot();
        const writes = [
            ['POST', '', { content: FILE }, 201],
            ['PUT', `/${ID}`, { content: FILE, baseVersion: 1 }, 204],
            ['PUT', `/${ID}/enabled`, { enabled: false }, 204],
            ['DELETE', `/${ID}`, undefined, 204],
        ] as const;
        for (const [method, path, payload] of writes) {
            expect((await ask('member', method, path, payload)).statusCode, `${method} ${path}`).toBe(403);
        }
        expect(calls).toEqual([]);
        for (const [method, path, payload, status] of writes) {
            expect((await ask('admin', method, path, payload)).statusCode, `${method} ${path}`).toBe(status);
        }
        expect(calls).toEqual([
            ['create', 'reviewer', FILE],
            ['save', ID, 'reviewer', 1],
            ['enabled', ID, false],
            ['remove', ID],
        ]);
    });

    it('refuses a file no task could be offered, a taken name, a full list, a new name and a stale save, with a code', async () => {
        const { ask, calls } = await boot();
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
            const refused = await (await boot({ create: async () => answer })).ask('admin', 'POST', '', {
                content: FILE,
            });
            expect(refused.statusCode).toBe(409);
            expect(refused.json()).toMatchObject({ code });
        }
        expect((await ask('admin', 'PUT', `/${ID}`, { content: FILE })).json()).toMatchObject({ code: 'BAD_BODY' });
        for (const [answer, status, code] of [
            ['renamed', 400, 'BAD_SUBAGENT'],
            ['stale', 409, 'SUBAGENT_VERSION_STALE'],
            ['missing', 404, 'UNKNOWN_SUBAGENT'],
        ] as const) {
            const board = await boot({ save: async () => answer });
            const refused = await board.ask('admin', 'PUT', `/${ID}`, { content: FILE, baseVersion: 1 });
            expect(refused.statusCode).toBe(status);
            expect(refused.json()).toMatchObject({ code });
        }
        const down = await boot({
            list: async () => {
                throw Object.assign(new Error('down'), { code: 'CONNECTION_CLOSED' });
            },
        });
        expect((await down.ask('member', 'GET')).statusCode).toBe(503);
    });
});
