import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Session } from '../src/api/useSession.js';
import type { AccessTokenView } from '../src/api/useAccessTokens.js';
import { AccessTokensPanel } from '../src/panels/AccessTokensPanel.js';
import { IdentityPanel } from '../src/panels/IdentityPanel.js';
import { TrackedOrgsPanel } from '../src/panels/TrackedOrgsPanel.js';
import { AccountSections } from '../src/pages/AccountPage.js';
import { expectNoPlaceholder, memberSession } from './fixtures.js';

const session = memberSession({
    user: { avatarUrl: 'https://avatars.githubusercontent.com/u/4242.png' },
    role: 'admin',
    membership: { invitedAt: '2026-01-15T09:30:00.000Z', claimedAt: '2026-01-16T10:00:00.000Z' },
    account: { createdAt: '2026-01-15T09:30:00.000Z', lastLoginAt: '2026-08-21T12:00:00.000Z' },
    organizations: [
        { id: 'bellows', name: 'Bellows AI' },
        { id: '888888', name: 'other-org' },
    ],
});

/** The stand-in account AUTH_MODE=none attributes everything to. */
const local: Session = {
    ...session,
    user: {
        ...session.user,
        login: '__local__',
        name: null,
        githubUserId: 0,
        avatarUrl: null,
    },
    role: 'admin',
    membership: { invitedAt: null, claimedAt: null },
    account: { createdAt: null, lastLoginAt: null },
    mode: 'none',
    mcp: false,
};

describe('IdentityPanel', () => {
    it('shows the identity facts, linking the login to GitHub', () => {
        const html = renderToStaticMarkup(<IdentityPanel session={session} />);
        expect(html).toContain('href="https://github.com/octocat"');
        expect(html).toContain('The Octocat');
        expect(html).toContain('4242');
        expect(html).toContain('Administrator of this organization');
        expect(html).toContain('2026-01-16 10:00');
        // The session carries no checkout path: the board has no filesystem workspace to name.
        expect(html).not.toContain('<dt>Workspace</dt>');
        expect(html).not.toContain('/workspaces/');
    });

    it('leads with avatar, display name and the GitHub login link; the metadata is one sans kv list', () => {
        const html = renderToStaticMarkup(<IdentityPanel session={session} />);
        const head = html.slice(html.indexOf('identity-head'), html.indexOf('<dl'));
        expect(head).toContain('avatar');
        expect(head).toContain('The Octocat');
        expect(head).toContain('href="https://github.com/octocat"');
        expect(html.match(/<dl /g)?.length).toBe(1);
        expect(html).toContain('<dt>Member since</dt>');
        expect(html).not.toContain('<dt>Role</dt>');
        for (const gone of ['GitHub id', 'First seen', 'Account created', 'Last sign-in']) {
            expect(html).not.toContain(gone);
        }
        // Dates and roles are prose, not identifiers, and the numeric id is not shown at all.
        expect(html).not.toContain('class="mono"');
    });

    it('never emits a placeholder value for an absent field', () => {
        const html = renderToStaticMarkup(<IdentityPanel session={local} />);
        expectNoPlaceholder(html);
    });

    it('renders the stand-in account as a local stand-in, not as a GitHub identity', () => {
        // Its login is unrepresentable as a real GitHub login and its numeric id is 0 — a value
        // GitHub never issues. Neither may render as if it were GitHub data.
        const html = renderToStaticMarkup(<IdentityPanel session={local} />);
        expect(html).toContain('authentication off');
        expect(html).not.toContain('github.com');
        expect(html).not.toContain('>0<');
    });
});

const noopMint = async () => ({ ok: false, error: 'unused' }) as const;
const noopRevoke = async () => null;

const tokenRows: AccessTokenView[] = [
    {
        id: '10000000-0000-4000-8000-000000000001',
        label: 'ci',
        createdAt: '2026-08-01T09:00:00.000Z',
        lastUsedAt: '2026-09-01T10:00:00.000Z',
        revokedAt: null,
    },
    {
        id: '10000000-0000-4000-8000-000000000002',
        label: 'old laptop',
        createdAt: '2026-07-01T09:00:00.000Z',
        lastUsedAt: null,
        revokedAt: '2026-08-15T09:00:00.000Z',
    },
];

describe('AccessTokensPanel', () => {
    it('lists labels and last use, and never a token or a hash', () => {
        const html = renderToStaticMarkup(
            <AccessTokensPanel
                scope="personal"
                title="Personal access tokens"
                hint=""
                tokens={tokenRows}
                loading={false}
                error={null}
                onCreate={noopMint}
                onRevoke={noopRevoke}
                onRefresh={() => undefined}
                ready
            />
        );
        expect(html).toContain('ci');
        expect(html).toContain('old laptop');
        expect(html).toContain('2026-09-01 10:00');
        expect(html).not.toContain('fat_');
        expect(html).not.toContain('oat_');
        expect(html).not.toContain('tokenHash');
        expectNoPlaceholder(html);
    });

    it('renders a dash for a token never used, and revoked instead of a revoke button', () => {
        const html = renderToStaticMarkup(
            <AccessTokensPanel
                scope="personal"
                title="Personal access tokens"
                hint=""
                tokens={tokenRows}
                loading={false}
                error={null}
                onCreate={noopMint}
                onRevoke={noopRevoke}
                onRefresh={() => undefined}
                ready
            />
        );
        expect(html).toContain('—');
        expect(html).toContain('revoked');
        // Only the live token is revocable — the revoked row carries no button of its own.
        expect(html).toContain('aria-label="Revoke ci"');
        expect(html).not.toContain('Revoke old laptop');
    });

    it('offers one New token button, in the head, over the empty state, with no inline form and no printed-once block', () => {
        const html = renderToStaticMarkup(
            <AccessTokensPanel
                scope="org"
                title="Organization access tokens"
                hint="Acts for the organization."
                tokens={[]}
                loading={false}
                error={null}
                onCreate={noopMint}
                onRevoke={noopRevoke}
                onRefresh={() => undefined}
                ready
            />
        );
        expect(html).toContain('No organization tokens yet.');
        expect(html.match(/New token/g)?.length).toBe(1);
        expect(html).not.toContain('Token label');
        expect(html).not.toContain('Create token');
        expect(html).toContain('Acts for the organization.');
        expect(html).not.toContain('Shown once');
    });
});

describe('TrackedOrgsPanel', () => {
    it('names the tracked organizations and links the reselect round trip', () => {
        const html = renderToStaticMarkup(<TrackedOrgsPanel session={session} />);
        expect(html).toContain('Tracked organizations');
        expect(html).toContain('Tracking 2 organizations: Bellows AI, other-org.');
        expect(html).not.toContain('the installation list is GitHub');
        // The change surface restarts the OAuth round trip with the reselect flag, returning to
        // the account page — there is no in-place editor to link to. SSR escapes the ampersand.
        expect(html).toContain('href="/api/auth/github?returnTo=%2Faccount&amp;reselect=1"');
        expect(html).toContain('Change what you track');
    });

    it('offers installing the App on another organization, and says why a new one is missing', () => {
        const html = renderToStaticMarkup(<TrackedOrgsPanel session={session} />);
        expect(html).toContain('Install the App on another organization');
        expect(html).toContain('href="/api/auth/github/install?returnTo=%2Faccount"');
        expect(html).toContain('Only organizations with the App installed are listed.');
    });

    it('renders the empty roster without a placeholder', () => {
        const html = renderToStaticMarkup(<TrackedOrgsPanel session={{ ...session, organizations: [] }} />);
        expect(html).toContain('No organizations are tracked yet.');
        expectNoPlaceholder(html);
    });
});

describe('AccountSections (issue 284)', () => {
    const render = (s: Session) => renderToStaticMarkup(<AccountSections session={s} />);

    it('open mode says which account features are unavailable and why, and mints nothing', () => {
        const html = render(local);
        expect(html).toContain('Not available with authentication off');
        expect(html).toContain('Access tokens and tracked organizations need GitHub sign-in');
        expect(html).not.toContain('New token');
        expect(html).not.toContain('Tracked organizations</h2>');
        expectNoPlaceholder(html);
    });

    it('github mode renders identity, tracked organizations and both token sections for an admin', () => {
        const html = render(session);
        expect(html).not.toContain('Not available with authentication off');
        expect(html).toContain('Tracked organizations');
        expect(html).toContain('Personal access tokens');
        expect(html).toContain('Organization access tokens');
        expect(html.match(/New token/g)?.length).toBe(2);
    });

    it('a member sees who mints organization tokens instead of an editor', () => {
        const html = render({ ...session, role: 'member' });
        expect(html).toContain('Organization tokens are minted by an administrator.');
        expect(html.match(/New token/g)?.length).toBe(1);
    });
});
