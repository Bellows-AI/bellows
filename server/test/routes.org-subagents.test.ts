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
        versions: async (id) =>
            id === ID ? [{ version: 1, content: FILE, createdAt: RECORD.updatedAt, createdBy: 'admin-cat' }] : null,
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
    const ask = (who: keyof typeof cookies, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path = '', payload?: object) =>
        app.inject({
            method,
            url: `/api/org/subagents${path}`,
            headers: { cookie: cookies[who] },
            ...(payload ? { payload } : {}),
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
