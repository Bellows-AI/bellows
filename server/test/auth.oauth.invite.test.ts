import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { mintInviteToken } from '../src/auth/invite-store.js';
import { INVITE_COOKIE, OAUTH_COOKIE, SESSION_COOKIE } from '../src/auth/session.js';
import { errorOf, ORG, setup, type SetupOptions, signIn } from './auth.oauth-fixtures.js';
import { registerAuthArea } from '../src/areas/auth.js';
import { registerOperatorArea } from '../src/areas/operator.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth } from './helpers-config.js';
import { forAreas } from './helpers-harness-area.js';
import { oneInstallation, stubIdentityClient } from './helpers-identity.js';

const { harness } = forAreas([registerAuthArea, registerOperatorArea]);

/** Invite-only sign-up (INVITE_REQUEST_URL): who the OAuth callback lets in on a board that is closed to strangers. */
const INVITE_REQUEST_URL = 'https://example.com/#invite';
const PUBLIC_ORIGIN = 'http://127.0.0.1:8080';
const DAY_MS = 86_400_000;
const inviteOnly = (options: SetupOptions = {}) =>
    setup({ ...options, config: { inviteRequestUrl: INVITE_REQUEST_URL } });

/** One browser's whole round trip: it carries back every cookie the start set, and answers where it landed. */
async function roundTrip(app: FastifyInstance, invite?: string) {
    const start = await app.inject({ method: 'GET', url: `/api/auth/github${invite ? `?invite=${invite}` : ''}` });
    const cookies = Object.fromEntries(start.cookies.map((c) => [c.name, c.value]));
    const state = encodeURIComponent(cookies[OAUTH_COOKIE]!);
    const response = await app.inject({
        method: 'GET',
        url: `/api/auth/github/callback?code=abc&state=${state}`,
        cookies,
    });
    return {
        start,
        response,
        location: response.headers.location as string,
        session: response.cookies.find((c) => c.name === SESSION_COOKIE)?.value,
    };
}

describe('invite-only sign-up', () => {
    it('refuses a new account without an invite, and records nothing', async () => {
        const { app, auth } = await inviteOnly();
        const { location, session } = await roundTrip(app);
        expect(errorOf(location)).toBe('invite');
        expect(session).toBeUndefined();
        expect(await auth.findOrg(ORG)).toBeNull();
    });

    it('signs a new account in with an invite, which never reaches GitHub and is dropped afterwards', async () => {
        const { app, auth } = await inviteOnly();
        const invite = mintInviteToken();
        await auth.createInvite(invite, 'operator', new Date(Date.now() + DAY_MS));
        const { start, response, session } = await roundTrip(app, invite);
        expect(session).toBeTruthy();
        expect(start.headers.location).not.toContain(invite);
        expect(response.cookies.find((c) => c.name === INVITE_COOKIE)?.value).toBe('');
    });

    it('works once: a second account with the same link is refused', async () => {
        const { app, auth, identity } = await inviteOnly({ installations: [] });
        const invite = mintInviteToken();
        await auth.createInvite(invite, 'operator', new Date(Date.now() + DAY_MS));
        expect((await roundTrip(app, invite)).location).toContain('/installations/new');
        const first = await stubIdentityClient().identity('t');
        identity.identity = async () => ({ ...first, githubUserId: first.githubUserId + 1, login: 'second' });
        expect(errorOf((await roundTrip(app, invite)).location)).toBe('invite');
    });

    it('asks an invited account to install the App, and lets it back in without the link', async () => {
        const { app, auth, identity } = await inviteOnly({ installations: [] });
        const invite = mintInviteToken();
        await auth.createInvite(invite, 'operator', new Date(Date.now() + DAY_MS));
        expect((await roundTrip(app, invite)).location).toContain('/installations/new');
        identity.installationsAnswer = [{ id: ORG, account: 'acme' }];
        expect((await roundTrip(app)).session).toBeTruthy();
    });

    it('does not send an uninvited account to the install page', async () => {
        const { app } = await inviteOnly({ installations: [] });
        expect(errorOf((await roundTrip(app)).location)).toBe('invite');
    });

    it('refuses an expired invite', async () => {
        const { app, auth } = await inviteOnly();
        const invite = mintInviteToken();
        await auth.createInvite(invite, 'operator', new Date(Date.now() - 1));
        expect(errorOf((await roundTrip(app, invite)).location)).toBe('invite');
    });

    it('keeps the invite when GitHub fails, so trying again works', async () => {
        const { app, auth, identity } = await inviteOnly();
        const invite = mintInviteToken();
        await auth.createInvite(invite, 'operator', new Date(Date.now() + DAY_MS));
        const exchange = identity.exchange;
        identity.exchange = async () => {
            throw new Error('GitHub is down');
        };
        const { response, location } = await roundTrip(app, invite);
        expect(errorOf(location)).toBe('github');
        expect(response.cookies.find((c) => c.name === INVITE_COOKIE)).toBeUndefined();
        identity.exchange = exchange;
        expect((await roundTrip(app, invite)).session).toBeTruthy();
    });

    it('lets only the operator mint a link, and the link admits', async () => {
        const { githubUserId } = await stubIdentityClient().identity('t');
        const mint = async (operatorGithubIds: number[]) => {
            const auth = memoryAuthStore();
            const identity = stubIdentityClient();
            identity.installationsAnswer = oneInstallation(ORG);
            const config = { auth: githubAuth(), deploymentMode: 'cloud' as const, operatorGithubIds };
            const { app } = await harness({ config, auth, identity });
            const cookies = { [SESSION_COOKIE]: await signIn(app) };
            const headers = { origin: PUBLIC_ORIGIN };
            return {
                auth,
                minted: await app.inject({ method: 'POST', url: '/api/operator/invites', cookies, headers }),
            };
        };
        expect((await mint([])).minted.statusCode).toBe(403);
        const { auth, minted } = await mint([githubUserId]);
        expect(minted.statusCode).toBe(201);
        const url = new URL(minted.json().url);
        expect(url.origin + url.pathname).toBe(`${PUBLIC_ORIGIN}/api/auth/github`);
        const invite = url.searchParams.get('invite')!;
        expect(await auth.admitSignUp({ githubUserId: githubUserId + 1, installationIds: [], invite })).toBe(true);
    });

    it('tells a signed-out browser where to ask, and says nothing on an open board', async () => {
        const closed = await inviteOnly();
        const open = await setup();
        const me = async (app: FastifyInstance) => (await app.inject({ method: 'GET', url: '/api/auth/me' })).json();
        expect(await me(closed.app)).toEqual({ authenticated: false, inviteRequestUrl: INVITE_REQUEST_URL });
        expect(await me(open.app)).toEqual({ authenticated: false });
        expect(await signIn(open.app)).toBeTruthy();
    });
});
