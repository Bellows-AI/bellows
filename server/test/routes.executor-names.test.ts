import { describe, expect, it } from 'vitest';
import { registerWorkspaceArea } from '../src/areas/executors.js';
import type { ProviderConnectionStore } from '../src/db/provider-connection-store.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { memoryEnvVarStore } from './helpers-env-var-store.js';
import { signedIn } from './helpers-identity.js';
import { staticRegistry } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';
import { memoryUserExecutorStore } from './helpers-user-executor-store.js';
import { forAreas } from './helpers-harness-area.js';
import { HTTP_BAD_REQUEST, HTTP_OK, trackApps } from './helpers-http.js';

const { buildApp } = forAreas([registerWorkspaceArea]);

/**
 * Offline: `POST /api/workspace/executors/names`, the editor's "names used" read. It answers each name an executor config
 * references and where it resolves for the caller, names only; the SQL under the env read is covered by
 * server/test-db/env-var-store.names-by-scope.test.ts.
 */

const track = trackApps();
const HTTP_UNAVAILABLE = 503;
const URL = '/api/workspace/executors/names';
const SECRET_VALUE = 'never-in-the-answer';

const CONFIG = {
    env: {
        A: '{env:WORKSPACE_VAR}',
        B: '{env:ORG_VAR}',
        C: '{env:NOWHERE}',
        D: '{provider:Mine}',
        E: '{provider:Team}',
        F: '{env:REPO_VAR}',
        G: '{env:BOTH_VAR}',
    },
};

interface Meta {
    name: string;
    scope: 'org' | 'personal';
    ownerId: string | null;
}

async function boot(options: { withoutEnv?: boolean } = {}) {
    const auth = memoryAuthStore();
    const member = auth.seedMember('test-org', 'octocat');
    const other = auth.seedMember('test-org', 'hubot');
    const envVars = memoryEnvVarStore();
    await envVars.replaceOrg('admin', [
        { name: 'ORG_VAR', value: SECRET_VALUE, isSecret: true },
        { name: 'BOTH_VAR', value: SECRET_VALUE, isSecret: true },
    ]);
    await envVars.replaceWorkspace(member.user.id, [
        { name: 'WORKSPACE_VAR', value: SECRET_VALUE, isSecret: true },
        { name: 'BOTH_VAR', value: SECRET_VALUE, isSecret: true },
    ]);
    await envVars.replaceRepo('admin', 'acme', 'web', [{ name: 'REPO_VAR', value: SECRET_VALUE, isSecret: false }]);
    const all: Meta[] = [
        { name: 'Mine', scope: 'personal', ownerId: member.user.id },
        { name: 'Theirs', scope: 'personal', ownerId: other.user.id },
        { name: 'Team', scope: 'org', ownerId: null },
    ];
    // Like the real store: a member sees their own connections and the organization's, never another member's.
    const providerConnections = {
        listFor: async (userId: string) => all.filter((meta) => meta.ownerId === null || meta.ownerId === userId),
    } as unknown as ProviderConnectionStore;
    const config = testConfig({ auth: githubAuth() });
    const instance = await buildApp({
        config,
        orgs: staticRegistry({
            config,
            userExecutors: memoryUserExecutorStore(),
            ...(options.withoutEnv ? {} : { envVars }),
            providerConnections,
            telemetry: stubTelemetryClient(),
        }),
        auth,
    });
    track(instance);
    const post = async (payload: Record<string, unknown>, who: typeof member = member) =>
        instance.inject({ method: 'POST', url: URL, headers: { cookie: await signedIn(auth, who) }, payload });
    return { post, envVars, other, member };
}

describe('POST /api/workspace/executors/names', () => {
    const resolved = (names: { name: string; resolvesIn: string }[]) =>
        Object.fromEntries(names.map((entry) => [entry.name, entry.resolvesIn]));

    it('a personal config resolves for the viewer: workspace over organization, connections they can see', async () => {
        const { post } = await boot();
        const res = await post({ scope: 'personal', config: CONFIG });
        expect(res.statusCode).toBe(HTTP_OK);
        expect(resolved(res.json().names)).toEqual({
            WORKSPACE_VAR: 'workspace',
            ORG_VAR: 'organization',
            NOWHERE: 'not set',
            Mine: 'provider',
            Team: 'provider',
            REPO_VAR: 'not set',
            BOTH_VAR: 'workspace',
        });
        expect(res.json().note).toBeUndefined();
        expect(res.body).not.toContain(SECRET_VALUE);
    });

    it('says whether a variable is a secret and which lower scope it shadows, never a value', async () => {
        const { post, envVars, member } = await boot();
        await envVars.replaceWorkspace(member.user.id, [
            { name: 'WORKSPACE_VAR', value: SECRET_VALUE, isSecret: false },
            { name: 'BOTH_VAR', value: SECRET_VALUE, isSecret: true },
        ]);
        const res = await post({ scope: 'personal', repo: 'acme/web', config: CONFIG });
        const by = Object.fromEntries(res.json().names.map((entry: { name: string }) => [entry.name, entry]));
        expect(by.WORKSPACE_VAR).toMatchObject({ resolvesIn: 'workspace', secret: false });
        expect(by.WORKSPACE_VAR.shadows).toBeUndefined();
        expect(by.BOTH_VAR).toMatchObject({ resolvesIn: 'workspace', secret: true, shadows: 'organization' });
        expect(by.ORG_VAR).toMatchObject({ resolvesIn: 'organization', secret: true });
        expect(by.REPO_VAR).toMatchObject({ resolvesIn: 'repository', secret: false });
        // A repository variable that hides a workspace one names the workspace, the next scope down.
        await envVars.replaceRepo('admin', 'acme', 'web', [{ name: 'BOTH_VAR', value: SECRET_VALUE, isSecret: false }]);
        const hidden = (await post({ scope: 'personal', repo: 'acme/web', config: CONFIG })).json().names;
        expect(hidden.find((entry: { name: string }) => entry.name === 'BOTH_VAR')).toMatchObject({
            resolvesIn: 'repository',
            secret: false,
            shadows: 'workspace',
        });
        expect(by.NOWHERE.secret).toBeUndefined();
        expect(res.body).not.toContain(SECRET_VALUE);
    });

    it('an organization config reads the viewer’s variables, as the claim does, with a note; connections: the organization’s only', async () => {
        const { post } = await boot();
        const res = await post({ scope: 'org', config: CONFIG });
        expect(resolved(res.json().names)).toEqual({
            WORKSPACE_VAR: 'workspace',
            ORG_VAR: 'organization',
            NOWHERE: 'not set',
            Mine: 'not set',
            Team: 'provider',
            REPO_VAR: 'not set',
            BOTH_VAR: 'workspace',
        });
        expect(res.json().note).toContain('whoever runs the task');
    });

    it('the repository scope the claim reads is named when the editor gives the repository', async () => {
        const { post } = await boot();
        const res = await post({ scope: 'personal', repo: 'acme/web', config: CONFIG });
        expect(resolved(res.json().names).REPO_VAR).toBe('repository');
        expect((await post({ scope: 'personal', repo: 5, config: CONFIG })).statusCode).toBe(HTTP_BAD_REQUEST);
    });

    it('one member never sees another member’s personal connection or workspace names', async () => {
        const { post, other } = await boot();
        const asOther = await post(
            {
                scope: 'personal',
                config: { env: { A: '{provider:Mine}', B: '{provider:Theirs}', C: '{env:WORKSPACE_VAR}' } },
            },
            other
        );
        expect(resolved(asOther.json().names)).toEqual({
            Mine: 'not set',
            Theirs: 'provider',
            WORKSPACE_VAR: 'not set',
        });
    });

    it('a value that opens a reference without being one is "not set", never a name that resolves', async () => {
        const { post } = await boot();
        const res = await post({ scope: 'personal', config: { env: { A: '{provider:a}b}' } } });
        expect(res.json().names).toEqual([{ name: '{provider:a}b}', kind: 'malformed', resolvesIn: 'not set' }]);
    });

    it('an unreadable store answers 503, never "not set"', async () => {
        const { post, envVars } = await boot();
        envVars.broken = true;
        const res = await post({ scope: 'personal', config: CONFIG });
        expect(res.statusCode).toBe(HTTP_UNAVAILABLE);
        expect(res.body).not.toContain('not set');
    });

    it('a store the board does not configure answers 503, not 500', async () => {
        const { post } = await boot({ withoutEnv: true });
        expect((await post({ scope: 'personal', config: CONFIG })).statusCode).toBe(HTTP_UNAVAILABLE);
        // A config with nothing to look up needs no store.
        expect((await post({ scope: 'personal', config: { model: 'x' } })).statusCode).toBe(HTTP_OK);
    });

    it('refuses a body without a scope or a config object, and a config nested past the bound with 400', async () => {
        const { post } = await boot();
        expect((await post({ config: CONFIG })).statusCode).toBe(HTTP_BAD_REQUEST);
        expect((await post({ scope: 'org', config: [] })).statusCode).toBe(HTTP_BAD_REQUEST);
        let deep: Record<string, unknown> = { v: '{env:X}' };
        for (let i = 0; i < 40; i += 1) deep = { next: deep };
        expect((await post({ scope: 'org', config: deep })).statusCode).toBe(HTTP_BAD_REQUEST);
    });
});
