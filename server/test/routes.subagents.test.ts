import { READ_FORBIDDEN } from '@factory-ai/core/pr';
import { describe, expect, it } from 'vitest';
import { GitHubReadError } from '../src/github/pr-read.js';
import { createRepoSource } from '../src/github/repo-source.js';
import type { RepoSubagentReader } from '../src/subagents.js';
import { buildSkillsApp } from './harness-settings.js';
import { listingClient } from './helpers-app-client.js';
import { testConfig } from './helpers-config.js';
import { trackApps } from './helpers-http.js';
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

async function boot(repoSubagents?: RepoSubagentReader) {
    const config = testConfig();
    const client = listingClient(async () => ({
        repos: [{ owner: 'acme', name: 'web', private: true, defaultBranch: 'main', pushedAt: null }],
        installation: { id: '1', account: 'acme', repositorySelection: 'selected' },
    }));
    const orgs = staticRegistry({ config, repos: createRepoSource({ client }), repoSubagents });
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
            ['', 400, 'BAD_REPO'],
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
});
