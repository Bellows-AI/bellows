import { ERROR_CODES, subscriptionTokenAllowed } from '@factory-ai/core/contract';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { createUserResolver, resolveBearer } from '../auth/plugin.js';
import { apiResourceOf } from '../route-class.js';
import { boundCallerOf } from '../bridge-binding.js';
import type { GitHubIdentity, GitHubIdentityClient } from '../auth/github.js';
import { createGitHubAppClient, type InstallationRepo } from '../github/app-client.js';
import { installationTokenProvider } from '../github/app-token.js';
import { isInviteToken } from '../auth/invite-store.js';
import {
    INVITE_COOKIE,
    OAUTH_COOKIE,
    OAUTH_TTL_SECONDS,
    PENDING_COOKIE,
    SESSION_COOKIE,
    decodeState,
    encodeState,
    hashToken,
    oauthCookieOptions,
    pendingCookieOptions,
    PATH_CHECK_ORIGIN,
    safeReturnPath,
    sessionCookieOptions,
    sign,
    statesMatch,
    unsign,
} from '../auth/session.js';
import type { OAuthStore } from '../auth/oauth-store.js';
import type { AuthStore, Caller, InstallationRef } from '../auth/store.js';
import type { AppConfig } from '../config.js';
import type { OrgRegistry } from '../orgs.js';
import { registerOnboardingRoutes } from './auth-onboarding.js';
import { onboardingSetupRoutes } from './onboarding-setup.js';
import {
    HTTP_BAD_REQUEST,
    HTTP_FORBIDDEN,
    HTTP_FOUND,
    HTTP_NO_CONTENT,
    HTTP_OK,
    HTTP_UNAUTHORIZED,
    HTTP_UNAVAILABLE,
    INSTALLATION_ID,
    type ListInstallationRepos,
    MS_PER_SECOND,
    type SessionDeps,
    startSession,
} from './auth-shared.js';

/** `/api/auth/org`'s body is one id string; no payload needs more than a control route's headroom. */
const ORG_SWITCH_BODY_LIMIT = 4096;

export interface AuthRouteDeps {
    config: AppConfig;
    store: AuthStore;
    /**
     * The per-org runtimes, for one job: invalidating an org's cached repo source when its
     * tracked-repo allowlist is rewritten, so a reselect is served on the next read
     * instead of when the ten-minute TTL happens to run out.
     */
    orgs?: OrgRegistry | undefined;
    /** Absent under AUTH_MODE=none, where there is no exchange to make. */
    identity?: GitHubIdentityClient | undefined;
    /**
     * The App slug, for building the install-page redirect when an account can see no
     * installations. Absent offline — the code-only no-fetch arm cannot ask GitHub, so the
     * 0-installation path reports `install` instead.
     */
    appSlug?: (() => Promise<string>) | undefined;
    /**
     * Repos one installation can see, for the onboarding screen. Absent means the screen
     * reports repo tracking as unavailable — the offline shape, where there is no App client to
     * ask. Built from the config when not injected: one transient per-installation client per
     * call, exactly the shape the org registry builds for a materialized org — the difference is
     * that onboarding lists repos for an installation that has no org row yet.
     */
    installationListing?: ((installationId: string) => Promise<InstallationRepo[] | null>) | undefined;
    /** Resolves an API-audience `mat_` for `/me`, as the auth hook does; absent, no `mat_` resolves. */
    oauth?: Pick<OAuthStore, 'findAccessToken'> | undefined;
}

/**
 * Why the callback redirects on failure instead of returning JSON.
 *
 * It is reached by a top-level browser navigation from github.com. A `403 {"error":…}` body is a
 * dead end for the human sitting in front of it — there is no page, no way back, and nothing that
 * says what to do. A redirect carrying a reason lands them on the app, which can explain.
 */
const failure = (returnTo: string, reason: string): string => {
    // Built with URL so a destination that already carries a query keeps it.
    const url = new URL(safeReturnPath(returnTo, PATH_CHECK_ORIGIN), PATH_CHECK_ORIGIN);
    url.searchParams.set('auth_error', reason);
    return `${url.pathname}${url.search}${url.hash}`;
};

type DecodedState = { returnTo: string; org: string | null; reselect: boolean; installRequested: boolean };

async function redirectToInstallPage(
    ctx: Pick<CallbackCtx, 'appSlug' | 'secret'>,
    request: FastifyRequest,
    reply: FastifyReply,
    dest: { returnTo: string; reselect?: boolean }
): Promise<void> {
    const { returnTo, reselect = false } = dest;
    // The ordinary first-run state, not a fault: the App exists but is installed nowhere this
    // account can see. GitHub's own install page is where that is fixed — and its setup URL
    // sends the browser back here once it is done.
    try {
        const slug = await ctx.appSlug?.();
        if (!slug) throw new Error('no slug provider');
        // GitHub hands `state` back to the setup URL, which is how the destination survives the
        // round trip through the install page.
        const state = encodeURIComponent(encodeState(returnTo, ctx.secret, undefined, { reselect }));
        reply.redirect(`https://github.com/apps/${slug}/installations/new?state=${state}`, HTTP_FOUND);
    } catch (e) {
        request.log.error({ err: e }, 'could not resolve the App slug for the install redirect');
        reply.redirect(failure(returnTo, 'install'), HTTP_FOUND);
    }
}

interface CallbackCtx {
    identity: GitHubIdentityClient;
    appSlug: (() => Promise<string>) | undefined;
    store: AuthStore;
    secret: string;
    cookieSecure: boolean;
    inviteOnly: boolean;
}

interface PendingParkInfo {
    who: GitHubIdentity;
    reported: InstallationRef[];
    returnTo: string;
    orgPreference: string | null;
    installRequested: boolean;
}

async function parkPendingSignIn(ctx: CallbackCtx, reply: FastifyReply, info: PendingParkInfo): Promise<void> {
    const token = await ctx.store.createPendingSignIn({
        identity: info.who,
        installations: info.reported,
        returnTo: info.returnTo,
        orgPreference: info.orgPreference,
        // The row and the pending cookie describe the same instant, for the same reason the
        // session cookie's Max-Age and its row's expires_at do.
        expiresAt: new Date(Date.now() + OAUTH_TTL_SECONDS * MS_PER_SECOND),
    });
    reply.setCookie(PENDING_COOKIE, sign(token, ctx.secret), pendingCookieOptions(ctx.cookieSecure));
    reply.redirect(info.installRequested ? '/onboarding?install=requested' : '/onboarding', HTTP_FOUND);
}

/*
 * The GitHub App setup URL lands here.
 *
 * The operator points the App's Setup URL at `<publicUrl>/api/auth/github/setup`; GitHub
 * redirects to it after the install page. `setup_action=install` with an installation id
 * means an installation now exists — (re)start the sign-in round trip, which is where the
 * real identity and the membership materialization happen. Arriving WITHOUT an
 * installation id means the person came back without installing, which the sign-in screen
 * reports as its own outcome rather than as a failure.
 * `setup_action=request` without an id is GitHub's request flow: the request went to the owners, so the selection screen reopens with a note instead.
 */
async function handleAppSetup(secret: string, request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const query = request.query as { installation_id?: string; setup_action?: string; state?: string };
    const returnTo = decodeState(query.state, secret)?.returnTo ?? '/';
    if (query.installation_id && INSTALLATION_ID.test(query.installation_id)) {
        // The org rides along as the sign-in's preference, and reselect makes an existing
        // account reopen the choice instead of silently reusing the membership set from
        // before this installation existed. Completion still decides what to materialize.
        const restart = new URLSearchParams({ org: query.installation_id, reselect: '1' });
        if (returnTo !== '/') restart.set('returnTo', returnTo);
        return reply.redirect(`/api/auth/github?${restart}`, HTTP_FOUND);
    }
    if (query.setup_action === 'request') {
        // GitHub's request flow: a member who cannot install asked the organization's owners to.
        // Nothing is installed yet, and nothing was cancelled — reopen the selection screen, which
        // says the request was sent.
        const restart = new URLSearchParams({ reselect: '1', install: 'requested' });
        if (returnTo !== '/') restart.set('returnTo', returnTo);
        return reply.redirect(`/api/auth/github?${restart}`, HTTP_FOUND);
    }
    return reply.redirect(failure(returnTo, 'install_cancelled'), HTTP_FOUND);
}

interface CallbackInput {
    decoded: DecodedState;
    returnTo: string;
    code: string;
    invite: string | undefined;
}

/**
 * Exchanges the OAuth code for the identity and its installation report, then decides between the
 * three outcomes the callback's block comment describes: the install page, the onboarding park, or
 * a straight sign-in. `kind: 'handled'` means the reply has already been sent (a redirect); the
 * caller only has to start the session on `kind: 'caller'`.
 */
async function resolveCallbackCaller(
    ctx: CallbackCtx,
    request: FastifyRequest,
    reply: FastifyReply,
    input: CallbackInput
): Promise<{ kind: 'caller'; caller: Caller } | { kind: 'handled' }> {
    const { decoded, returnTo, code, invite } = input;
    const accessToken = await ctx.identity.exchange(code);
    const who = await ctx.identity.identity(accessToken);
    // THE FULL REPORT, loudly complete. Since #125 this is no longer automatically the membership
    // set: it is what the selection is validated against, what the stored choice is pruned with,
    // and what signIn materializes from — signIn removes what this list does not name, so a
    // truncated one is as corrosive as ever (see github.ts's page cap).
    const stored = await ctx.store.storedSelection(who.githubUserId);
    const installations = await ctx.identity.installations(who, stored);
    // Before the install page: a stranger to an invite-only board is not asked to install anything.
    if (ctx.inviteOnly) {
        const installationIds = installations.map((install) => install.id);
        const admitted = await ctx.store.admitSignUp({ githubUserId: who.githubUserId, installationIds, invite });
        // Only now: a round trip that failed before this keeps the invite, so "try again" works.
        if (invite) reply.clearCookie(INVITE_COOKIE, oauthCookieOptions(ctx.cookieSecure));
        if (!admitted) {
            reply.redirect(failure(returnTo, 'invite'), HTTP_FOUND);
            return { kind: 'handled' };
        }
    }
    if (installations.length === 0) {
        // A request is waiting on an owner; the install page would only offer the same request again.
        if (decoded.installRequested) {
            reply.redirect(failure(returnTo, 'install_requested'), HTTP_FOUND);
            return { kind: 'handled' };
        }
        await redirectToInstallPage(ctx, request, reply, { returnTo });
        return { kind: 'handled' };
    }
    const reported = installations.map(({ id, account, ...kind }) => ({ id, name: account ?? id, ...kind }));
    // The account's stored choice, intersected with what GitHub still reports — the membership
    // rows ARE the stored selection, and the sweep has already kept it honest. Anything
    // GitHub stopped reporting drops out here.
    const remembered = stored.filter((id) => reported.some((install) => install.id === id));

    // THE SELECTION STEP. A first sign-in — no stored choice — with two or more installations
    // parks the round trip and asks what to track; so does an explicit `?reselect=1`, whatever the
    // report's size — for a single-installation account that link is the only lever on
    // `tracked_repo`, since completion is the only production writer of it. A first sign-in with
    // one installation has nothing to choose, whatever was asked.
    if ((remembered.length === 0 && reported.length >= 2) || decoded.reselect) {
        await parkPendingSignIn(ctx, reply, {
            who,
            reported,
            returnTo,
            orgPreference: decoded.org,
            installRequested: decoded.installRequested,
        });
        return { kind: 'handled' };
    }

    // Straight in: the remembered selection in report order, or the one installation when nothing
    // is stored. First reported installation, unless the sign-in was FOR another one this account
    // can actually see — a stale deep link is a preference, never an error page.
    const selection = remembered.length > 0 ? reported.filter((ref) => remembered.includes(ref.id)) : reported;
    const selected =
        decoded.org && selection.some((install) => install.id === decoded.org) ? decoded.org : selection[0]!.id;
    const caller = await ctx.store.signIn(who, selected, selection);
    return { kind: 'caller', caller };
}

/**
 * `resolveCallbackCaller`, with the "github sign-in failed" catch folded in — kept separate so the
 * route handler itself carries no try/catch (and the complexity that comes with one).
 */
async function resolveCallbackCallerSafely(
    ctx: CallbackCtx,
    request: FastifyRequest,
    reply: FastifyReply,
    input: CallbackInput
): Promise<{ kind: 'caller'; caller: Caller } | { kind: 'handled' }> {
    try {
        return await resolveCallbackCaller(ctx, request, reply, input);
    } catch (e) {
        request.log.error({ err: e }, 'github sign-in failed');
        reply.redirect(failure(input.returnTo, 'github'), HTTP_FOUND);
        return { kind: 'handled' };
    }
}

type SignInStartCtx = Pick<CallbackCtx, 'identity' | 'secret' | 'cookieSecure'> & { publicUrl: string };

/** Starts the round trip: the signed state in the cookie and in GitHub's URL, an invite in its own cookie only. */
function handleSignInStart(ctx: SignInStartCtx, request: FastifyRequest, reply: FastifyReply) {
    const { identity, secret, cookieSecure, publicUrl } = ctx;
    const query = request.query as {
        returnTo?: string;
        org?: string;
        reselect?: string;
        install?: string;
        invite?: string;
    };
    const returnTo = safeReturnPath(query.returnTo, publicUrl);
    // A deep link can ask to land in a specific organization. It rides the signed state —
    // one signature covers destination and org — and is only a preference: the callback
    // validates it against the installations GitHub reports, and falls back to the first.
    const org = query.org && INSTALLATION_ID.test(query.org) ? query.org : undefined;
    // `reselect=1` asks to re-open the selection screen even though the account already
    // has a stored choice — the only surface for changing it, because the GitHub
    // user token that enumerated the installations is discarded at sign-in and cannot be
    // re-asked outside an OAuth round trip.
    // `install=requested` marks a restart after GitHub's install-request flow: the selection
    // screen then says the request went to the organization's owners.
    const state = encodeState(returnTo, secret, org, {
        reselect: query.reselect === '1',
        installRequested: query.install === 'requested',
    });
    // The same signed value goes to GitHub and into the cookie; the callback requires both
    // and that they match. GitHub echoes the one it was given, so an attacker who starts a
    // flow in their own browser cannot make a victim's browser complete it — the victim's
    // cookie holds a different nonce.
    reply.setCookie(OAUTH_COOKIE, state, oauthCookieOptions(cookieSecure));
    if (isInviteToken(query.invite)) {
        reply.setCookie(INVITE_COOKIE, query.invite, oauthCookieOptions(cookieSecure));
    }
    return reply.redirect(identity.authorizeUrl(state), HTTP_FOUND);
}

interface CallbackDeps {
    ctx: CallbackCtx;
    sessionDeps: SessionDeps;
}

async function handleGithubCallback(deps: CallbackDeps, request: FastifyRequest, reply: FastifyReply) {
    const { ctx, sessionDeps } = deps;
    const query = request.query as { code?: string; state?: string; error?: string };
    const cookied = request.cookies[OAUTH_COOKIE];
    // Single-use: cleared whatever happens, so a replayed callback finds no cookie.
    reply.clearCookie(OAUTH_COOKIE, oauthCookieOptions(ctx.cookieSecure));

    const decoded = decodeState(cookied, ctx.secret);
    const returnTo = decoded?.returnTo ?? '/';

    // GitHub sends `error=access_denied` when somebody declines the consent screen. That is an
    // ordinary outcome, not a fault, and it must not read as one.
    if (query.error) return reply.redirect(failure(returnTo, 'denied'), HTTP_FOUND);
    if (!decoded || !statesMatch(query.state, cookied)) {
        return reply.redirect(failure(returnTo, 'state'), HTTP_FOUND);
    }
    if (!query.code) return reply.redirect(failure(returnTo, 'state'), HTTP_FOUND);

    const outcome = await resolveCallbackCallerSafely(ctx, request, reply, {
        decoded,
        returnTo,
        code: query.code,
        invite: request.cookies[INVITE_COOKIE],
    });
    if (outcome.kind === 'handled') return reply;

    await startSession(sessionDeps, reply, outcome.caller);
    return reply.redirect(returnTo, HTTP_FOUND);
}

function isMemberOf(memberships: readonly { id: string }[], orgId: string): boolean {
    return memberships.some((membership) => membership.id === orgId);
}

/**
 * The caller behind a request, or a refusal already sent.
 *
 * `resolveUser` answers null for "no credential, or one that does not resolve" and THROWS when the
 * session store could not be reached. The `.catch(() => null)` this replaces collapsed the two, so
 * a database outage was reported to every signed-in browser as "you are not signed in" — with
 * nothing in the logs to say otherwise. A store failure is now a logged 503; an absent or invalid
 * credential still gets each route's own answer, which is not the same answer in both.
 *
 * The exception stays in the log and never reaches the requester: a store error message carries
 * connection strings, hostnames and query text, and these two routes answer anyone who can reach
 * the port. The caller is told the session store is unavailable, which is all it can act on.
 */
async function resolvedCaller(
    resolveUser: (request: FastifyRequest) => Promise<Caller | null>,
    request: FastifyRequest,
    reply: FastifyReply
): Promise<{ ok: true; caller: Caller | null } | { ok: false }> {
    try {
        return { ok: true, caller: await resolveUser(request) };
    } catch (err) {
        request.log.error({ err }, 'session resolve failed');
        await reply
            .code(HTTP_UNAVAILABLE)
            .send({ error: 'The session store is unavailable', code: ERROR_CODES.UNAVAILABLE });
        return { ok: false };
    }
}

interface SwitchOrgCtx {
    store: AuthStore;
    secret: string;
    resolveUser: (request: FastifyRequest) => Promise<Caller | null>;
}

/**
 * Switching organizations (the selector's write). Membership is verified here — a session cannot
 * be moved to an org its user cannot see — and the session row is what changes, so every
 * subsequent request resolves the caller through the new org while the credential itself stays
 * the same.
 */
async function handleSwitchOrg(ctx: SwitchOrgCtx, request: FastifyRequest, reply: FastifyReply) {
    const { store, secret, resolveUser } = ctx;
    const resolved = await resolvedCaller(resolveUser, request, reply);
    if (!resolved.ok) return reply;
    const caller = resolved.caller;
    if (!caller)
        return reply.code(HTTP_UNAUTHORIZED).send({ error: 'Sign in required', code: ERROR_CODES.UNAUTHENTICATED });

    const body = request.body as { orgId?: unknown } | undefined;
    const orgId = typeof body?.orgId === 'string' ? body.orgId.trim() : '';
    if (!orgId) return reply.code(HTTP_BAD_REQUEST).send({ error: 'orgId is required', code: ERROR_CODES.BAD_ORG });

    const org = await store.findOrg(orgId);
    if (!org) {
        return reply
            .code(HTTP_BAD_REQUEST)
            .send({ error: `Unknown organization "${orgId}"`, code: ERROR_CODES.UNKNOWN_ORG });
    }

    const memberships = await store.membershipsOf(caller.user.id);
    if (!isMemberOf(memberships, orgId)) {
        return reply
            .code(HTTP_FORBIDDEN)
            .send({ error: 'You are not a member of this organization', code: ERROR_CODES.FORBIDDEN });
    }

    const token = unsign(request.cookies[SESSION_COOKIE], secret);
    if (!token) {
        // Registered in github mode only, so this is a caller with no session cookie at all — the
        // same 401 class the hook answers for every other route.
        return reply.code(HTTP_BAD_REQUEST).send({ error: 'No session to switch', code: ERROR_CODES.NO_SESSION });
    }
    const moved = await store.updateSessionOrg(hashToken(token), orgId);
    // The membership check above passed, so false means it vanished concurrently — same answer
    // either way.
    if (!moved) {
        return reply
            .code(HTTP_FORBIDDEN)
            .send({ error: 'You are not a member of this organization', code: ERROR_CODES.FORBIDDEN });
    }
    return reply.code(HTTP_OK).send({ organization: org });
}

export const authRoutes =
    ({ config, store, orgs, identity, appSlug, installationListing, oauth }: AuthRouteDeps): FastifyPluginAsync =>
    async (app) => {
        const { auth } = config;
        const resolveUser = createUserResolver({ config, store });
        const bearerDeps = { store, oauth, apiResource: apiResourceOf(config) };
        // The member's setup progress, which `/me.setup` reports back (both auth modes, like `/me`).
        await app.register(onboardingSetupRoutes({ store }));

        // The onboarding screen's repo read. Not injected means built from the config —
        // the App arm — or absent, which the screen renders as "repo tracking unavailable".
        const appGithub = config.github;
        const defaultListing =
            appGithub.mode === 'app'
                ? (installationId: string) =>
                      createGitHubAppClient(appGithub, installationTokenProvider({ github: appGithub, installationId }))
                          .listRepositories()
                          .then((listing) => [...listing.repos])
                : undefined;
        const listInstallationRepos: ListInstallationRepos = installationListing ?? defaultListing;

        // A present bearer is the credential here as on every person route — the CLI's `auth status`
        // asks who its token acts as; a bad one is its 401 and an `oat_` its 403, never a fall-through.
        const resolveMe = (reply: FastifyReply) => async (request: FastifyRequest) => {
            // The MCP bridge's injected request carries its caller on the request class, never on a header.
            const bound = boundCallerOf(request.raw);
            if (bound) return bound;
            if (auth.mode !== 'none' && (await resolveBearer(request, reply, bearerDeps))) {
                return request.auth?.kind === 'user' ? request.auth.caller : null;
            }
            return resolveUser(request);
        };

        app.get('/api/auth/me', async (request, reply) => {
            const resolved = await resolvedCaller(resolveMe(reply), request, reply);
            if (!resolved.ok || reply.sent) return reply;
            const caller = resolved.caller;
            if (!caller) {
                // 200, not 401. This is the SPA's session probe, and the browser logs every 4xx as
                // a console error even when the client handles it — the login screen would open
                // with red rows in the devtools of everybody not signed in. `authenticated: false`
                // says the same thing without the noise; the data routes keep their real 401s.
                const { inviteRequestUrl } = config;
                return reply
                    .code(HTTP_OK)
                    .send({ authenticated: false, ...(inviteRequestUrl ? { inviteRequestUrl } : {}) });
            }
            return reply.code(HTTP_OK).send({
                authenticated: true,
                user: {
                    id: caller.user.id,
                    login: caller.user.login,
                    name: caller.user.displayName,
                    // The identity and the avatar, for the settings page's read-only identity
                    // section. Under AUTH_MODE=none these are 0 and null — facts, not display
                    // hints; the page decides what a stand-in account looks like.
                    githubUserId: caller.user.githubUserId,
                    avatarUrl: caller.user.avatarUrl,
                },
                role: caller.role,
                // What the credential may do: `'all'` for a session or a `fat_`, the granted scopes for the MCP bridge.
                scopes: caller.scopes,
                membership: { invitedAt: caller.membership.invitedAt, claimedAt: caller.membership.claimedAt },
                // Where the member stands in onboarding; the web sends an unfinished one there. AUTH_MODE=none has
                // no onboarding at all, so its stand-in account is always done.
                setup: {
                    completed: auth.mode === 'none' || caller.membership.setup.completedAt !== null,
                    done: caller.membership.setup.done,
                    skipped: caller.membership.setup.skipped,
                },
                account: {
                    createdAt: caller.user.createdAt,
                    lastLoginAt: caller.user.lastLoginAt,
                },
                // The org the session is bound to, and every org this account could switch to —
                // the selector renders both, and POST /api/auth/org moves between them.
                organization: caller.org,
                organizations: await store.membershipsOf(caller.user.id),
                // So the SPA knows whether to offer a sign-out at all: under AUTH_MODE=none there is
                // no session to end, and a button that cannot work is worse than no button.
                mode: auth.mode,
                // Whether this board serves MCP: the account page shows the connected apps only when it does.
                mcp: config.mcp.enabled,
                // Where this board runs: cloud settings explain why an OAuth token is refused.
                deploymentMode: config.deploymentMode,
                // Which GitHub credential this board runs on: the SPA flags a PAT board (docs/configuration.md).
                githubCredential: config.github.mode,
                // Whether this org may configure a Claude subscription token: a boolean for the session's
                // org only, never the operator's allowlist itself.
                subscriptionToken: subscriptionTokenAllowed(config, caller.org.id),
            });
        });

        if (auth.mode !== 'github' || !identity) return;
        const secret = auth.sessionSecret;
        const cookie = sessionCookieOptions(auth.cookieSecure, Math.floor(auth.sessionTtlMs / MS_PER_SECOND));
        const sessionDeps: SessionDeps = {
            sessionTtlMs: auth.sessionTtlMs,
            secret,
            cookie,
            store,
        };
        const callbackCtx: CallbackCtx = {
            identity,
            appSlug,
            store,
            secret,
            cookieSecure: auth.cookieSecure,
            inviteOnly: config.inviteRequestUrl !== null,
        };

        app.get('/api/auth/github', (request, reply) =>
            handleSignInStart({ ...callbackCtx, publicUrl: auth.publicUrl }, request, reply)
        );

        // The way to the App install page for an account that already has installations — the
        // callback only sends the zero-installation case there. The setup URL's return restarts the
        // sign-in with `reselect=1` and the new installation as the preference, so the selection
        // screen reopens listing the organization that was just added.
        app.get('/api/auth/github/install', (request, reply) => {
            const query = request.query as { returnTo?: string };
            const returnTo = safeReturnPath(query.returnTo, auth.publicUrl);
            return redirectToInstallPage(callbackCtx, request, reply, { returnTo, reselect: true });
        });

        app.get('/api/auth/github/callback', (request, reply) =>
            handleGithubCallback({ ctx: callbackCtx, sessionDeps }, request, reply)
        );

        registerOnboardingRoutes(app, {
            store,
            orgs,
            secret,
            cookieSecure: auth.cookieSecure,
            sessionDeps,
            listInstallationRepos,
        });

        app.get('/api/auth/github/setup', (request, reply) => handleAppSetup(secret, request, reply));

        app.post('/api/auth/org', { bodyLimit: ORG_SWITCH_BODY_LIMIT }, (request, reply) =>
            handleSwitchOrg({ store, secret, resolveUser }, request, reply)
        );

        // POST, not GET. A GET logout is CSRF-able by any third-party image tag, and link
        // prefetchers fire it just by hovering.
        app.post('/api/auth/logout', async (request, reply) => {
            const token = unsign(request.cookies[SESSION_COOKIE], secret);
            if (token) await store.deleteSession(hashToken(token));
            reply.clearCookie(SESSION_COOKIE, cookie);
            // 204 whether or not there was a session: "already signed out" is the desired end state,
            // so reporting it as a failure would give the client an error it cannot act on.
            return reply.code(HTTP_NO_CONTENT).send();
        });
    };
