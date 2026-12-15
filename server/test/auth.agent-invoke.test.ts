import { describe, expect, it } from 'vitest';
import { registerAgentsArea } from '../src/areas/agents.js';
import { registerAuthArea } from '../src/areas/auth.js';
import { agentViewOf, stubInvokeAgents, stubInvokeJobs, stubInvokeReplies } from './helpers-agent-invoke.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth } from './helpers-config.js';
import { forAreas } from './helpers-harness-area.js';
import { HTTP_ACCEPTED, HTTP_FORBIDDEN, HTTP_NOT_FOUND, HTTP_OK, trackApps } from './helpers-http.js';

/** The real auth plugin and the real agents area over doubles: what an `agt_` token reaches. */

const ORG = 'test-org';
const FORBIDDEN = 'AGENT_TOKEN_FORBIDDEN';
const { buildWithAuth } = forAreas([registerAuthArea, registerAgentsArea]);
const track = trackApps();

async function boot() {
    const store = memoryAuthStore();
    const [agentA, agentB] = [agentViewOf({ slug: 'alpha' }), agentViewOf({ slug: 'beta' })];
    const jobs = stubInvokeJobs();
    const token = store.seedAgentToken(ORG, agentA.id);
    const app = track(
        await buildWithAuth(githubAuth(), store, {
            agents: stubInvokeAgents(agentA, agentB),
            jobs,
            agentReplies: stubInvokeReplies(),
            repos: staticRepoSource([{ owner: 'acme', name: 'web' }]),
        })
    );
    const call = (method: 'GET' | 'POST', url: string) =>
        app.inject({
            method,
            url,
            headers: { authorization: `Bearer ${token}` },
            ...(method === 'POST' ? { payload: { input: { issue: 'x' }, dedupe_key: 'k1' } } : {}),
        });
    return { agentA, agentB, jobs, call };
}

describe('agent token reach on the invoke routes', () => {
    it('lets a token invoke its agent and refuses another agent', async () => {
        const { agentA, agentB, jobs, call } = await boot();
        expect((await call('POST', `/api/agents/${agentA.id}/invoke`)).statusCode).toBe(HTTP_ACCEPTED);
        const other = await call('POST', `/api/agents/${agentB.id}/invoke`);
        expect([other.statusCode, other.json().code]).toEqual([HTTP_FORBIDDEN, FORBIDDEN]);
        expect(jobs.invoked.filter((i) => i.agentId === agentB.id)).toEqual([]);
    });

    it("hides another agent's invocations from a token", async () => {
        const { agentA, agentB, jobs, call } = await boot();
        const theirs = jobs.seed(agentB.id);
        const own = jobs.seed(agentA.id);
        for (const url of [
            `/api/agents/${agentB.id}/invocations/${theirs.id}`,
            `/api/agents/${agentB.id}/invocations`,
        ]) {
            const response = await call('GET', url);
            expect([response.statusCode, response.json().code], url).toEqual([HTTP_FORBIDDEN, FORBIDDEN]);
        }
        const crossed = await call('GET', `/api/agents/${agentA.id}/invocations/${theirs.id}`);
        expect([crossed.statusCode, crossed.json().code]).toEqual([HTTP_NOT_FOUND, 'UNKNOWN_INVOCATION']);
        expect((await call('GET', `/api/agents/${agentA.id}/invocations/${own.id}`)).statusCode).toBe(HTTP_OK);
    });

    it('refuses a slug path and the admin read for a token', async () => {
        const { agentA, call } = await boot();
        for (const [method, url] of [
            ['POST', `/api/agents/${agentA.slug}/invoke`],
            ['GET', `/api/agents/${agentA.id}`],
        ] as const) {
            const response = await call(method, url);
            expect([response.statusCode, response.json().code], url).toEqual([HTTP_FORBIDDEN, FORBIDDEN]);
        }
    });
});
