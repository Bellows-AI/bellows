import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { mintInviteToken } from '../src/auth/invite-store.js';
import { hashToken } from '../src/auth/session.js';
import { type AuthStore, createAuthStore } from '../src/auth/store.js';
import { createOrgRegistry } from '../src/orgs.js';
import { githubAuth, testConfig } from '../test/helpers-config.js';
import { testSecretStore } from './env-secrets-harness.js';
import { randomGithubId, testOrg } from './fixtures-accounts.js';
import { useTestDb } from './harness.js';

/** The one-time sign-up invites on the real table: who `admitSignUp` lets in, and who may mint a link. */
const enabled = Boolean(process.env.DATABASE_URL);
const db = useTestDb();
const DAY_MS = 86_400_000;

let auth: AuthStore;

async function member() {
    const orgId = testOrg();
    const githubUserId = randomGithubId();
    const login = `u-${githubUserId}`;
    const caller = await auth.signIn({ githubUserId, login, displayName: login, avatarUrl: null }, orgId, [
        { id: orgId, name: `acct-${orgId}` },
    ]);
    return { orgId, githubUserId, userId: caller.user.id };
}

async function invited(expiresAt = new Date(Date.now() + DAY_MS)): Promise<string> {
    const token = mintInviteToken();
    await auth.createInvite(token, (await member()).userId, expiresAt);
    return token;
}

const admit = (githubUserId: number, invite?: string, installationIds: string[] = [testOrg()]) =>
    auth.admitSignUp({ githubUserId, installationIds, invite });

describe.skipIf(!enabled)('sign-up invites', () => {
    beforeEach(() => {
        auth = createAuthStore({ sql: db.sql });
    });

    it('admits an existing account and a member of an organization already here, not a stranger', async () => {
        const { orgId, githubUserId } = await member();
        expect(await admit(githubUserId)).toBe(true);
        expect(await admit(randomGithubId(), undefined, [orgId])).toBe(true);
        expect(await admit(randomGithubId())).toBe(false);
        expect(await admit(randomGithubId(), undefined, [])).toBe(false);
    });

    it('binds an invite to the first account, which stays admitted', async () => {
        const invite = await invited();
        const first = randomGithubId();
        expect(await admit(first, invite)).toBe(true);
        expect(await admit(first)).toBe(true);
        expect(await admit(randomGithubId(), invite)).toBe(false);
    });

    it('admits exactly one of two accounts racing the same link', async () => {
        const invite = await invited();
        const answers = await Promise.all([admit(randomGithubId(), invite), admit(randomGithubId(), invite)]);
        expect(answers.filter(Boolean)).toHaveLength(1);
    });

    it('does not spend the invite of a stranger on an existing member', async () => {
        const invite = await invited();
        expect(await admit((await member()).githubUserId, invite)).toBe(true);
        expect(await admit(randomGithubId(), invite)).toBe(true);
    });

    it('refuses an expired or malformed invite', async () => {
        expect(await admit(randomGithubId(), await invited(new Date(Date.now() - 1000)))).toBe(false);
        expect(await admit(randomGithubId(), 'inv_nope')).toBe(false);
    });

    it('lets only the operator mint a link, and the link admits', async () => {
        const [operator, other] = [await member(), await member()];
        const ready = Promise.resolve();
        const config = testConfig({
            auth: githubAuth(),
            deploymentMode: 'cloud',
            operatorGithubIds: [operator.githubUserId],
        });
        const orgs = createOrgRegistry({
            sql: db.sql,
            ready,
            config,
            withStores: true,
            secrets: testSecretStore(db.sql),
            secretLog: () => {},
        });
        const app: FastifyInstance = await buildApp({ config, orgs, auth, ready, version: '0.0.0' });
        const mint = async (who: { orgId: string; userId: string }) => {
            const token = `fat_${mintInviteToken()}`;
            const { orgId, userId } = who;
            const tokenHash = hashToken(token);
            await auth.createAccessToken({ kind: 'personal', orgId, userId, createdBy: userId, label: 'x', tokenHash });
            const headers = { authorization: `Bearer ${token}` };
            return app.inject({ method: 'POST', url: '/api/operator/invites', headers });
        };
        expect((await mint(other)).statusCode).toBe(403);
        const minted = await mint(operator);
        expect(minted.statusCode).toBe(201);
        const url = new URL(minted.json().url);
        expect(url.pathname).toBe('/api/auth/github');
        expect(await admit(randomGithubId(), url.searchParams.get('invite')!)).toBe(true);
        await app.close();
    });
});
