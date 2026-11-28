import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { ProviderConnectionStore } from '../src/db/provider-connection-store.js';
import {
    githubAuth,
    memoryAuthStore,
    memoryEnvVarStore,
    memoryUserExecutorStore,
    signedIn,
    staticRegistry,
    stubTelemetryClient,
    testConfig,
} from './helpers.js';
import { HTTP_BAD_REQUEST, HTTP_OK, trackApps } from './helpers-http.js';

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
    },
};

async function boot() {
    const auth = memoryAuthStore();
    const member = auth.seedMember('test-org', 'octocat');
    const other = auth.seedMember('test-org', 'hubot');
    const envVars = memoryEnvVarStore();
    await envVars.replaceOrg('admin', [{ name: 'ORG_VAR', value: SECRET_VALUE, isSecret: true }]);
    await envVars.replaceWorkspace(member.user.id, [{ name: 'WORKSPACE_VAR', value: SECRET_VALUE, isSecret: true }]);
    const connection = (name: string, scope: 'org' | 'personal') => ({ name, scope });
    const providerConnections = {
        // The member sees their own "Mine" and the organization's "Team"; the other member's would not show here.
        listFor: async () => [connection('Mine', 'personal'), connection('Team', 'org')],
    } as unknown as ProviderConnectionStore;
    const config = testConfig({ auth: githubAuth() });
    const instance = await buildApp({
        config,
        orgs: staticRegistry({
            config,
            userExecutors: memoryUserExecutorStore(),
            envVars,
            providerConnections,
            telemetry: stubTelemetryClient(),
        }),
        auth,
    });
    track(instance);
    const post = async (payload: Record<string, unknown>) =>
        instance.inject({ method: 'POST', url: URL, headers: { cookie: await signedIn(auth, member) }, payload });
    return { post, envVars, other };
}

describe('POST /api/workspace/executors/names', () => {
    it('a personal config resolves workspace, then organization, then the visible connections', async () => {
        const { post } = await boot();
        const res = await post({ scope: 'personal', config: CONFIG });
        expect(res.statusCode).toBe(HTTP_OK);
        expect(res.json().names).toEqual([
            { name: 'WORKSPACE_VAR', kind: 'env', resolvesIn: 'workspace' },
            { name: 'ORG_VAR', kind: 'env', resolvesIn: 'organization' },
            { name: 'NOWHERE', kind: 'env', resolvesIn: 'not set' },
            { name: 'Mine', kind: 'provider', resolvesIn: 'provider' },
            { name: 'Team', kind: 'provider', resolvesIn: 'provider' },
        ]);
        expect(res.body).not.toContain(SECRET_VALUE);
    });

    it('an organization config reads the organization’s variables and connections only', async () => {
        const { post } = await boot();
        const res = await post({ scope: 'org', config: CONFIG });
        expect(res.json().names).toEqual([
            { name: 'WORKSPACE_VAR', kind: 'env', resolvesIn: 'not set' },
            { name: 'ORG_VAR', kind: 'env', resolvesIn: 'organization' },
            { name: 'NOWHERE', kind: 'env', resolvesIn: 'not set' },
            { name: 'Mine', kind: 'provider', resolvesIn: 'not set' },
            { name: 'Team', kind: 'provider', resolvesIn: 'provider' },
        ]);
    });

    it('an unreadable store answers 503, never "not set"', async () => {
        const { post, envVars } = await boot();
        envVars.broken = true;
        const res = await post({ scope: 'personal', config: CONFIG });
        expect(res.statusCode).toBe(HTTP_UNAVAILABLE);
        expect(res.body).not.toContain('not set');
    });

    it('refuses a body without a scope or a config object', async () => {
        const { post } = await boot();
        expect((await post({ config: CONFIG })).statusCode).toBe(HTTP_BAD_REQUEST);
        expect((await post({ scope: 'org', config: [] })).statusCode).toBe(HTTP_BAD_REQUEST);
    });
});
