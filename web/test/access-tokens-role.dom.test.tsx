import { MEMBER_ROLE, type Role } from '@factory-ai/core/contract';
import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AccountPage } from '../src/pages/AccountPage.js';
import { inShell, renderPage, stubFetch } from './dom.js';
import { boardHandler, settingsBoard } from './settings-board.js';

const renderPageAt = (path: string) => renderPage(path, [inShell({ path: 'account', element: <AccountPage /> })]);

/**
 * Organization access tokens are an admin's to mint, list and revoke (the server answers a member 403): a member's
 * account page has the personal New token button only, the sentence naming who mints org tokens, and never reads the org
 * list; an admin has both New token buttons.
 */

const MEMBER_SENTENCE = 'Organization tokens are minted by an administrator.';

function stubTokens(role?: Role) {
    return stubFetch(
        boardHandler(settingsBoard(role ? { role } : {}), ({ method, url }) =>
            method === 'GET' && (url === '/api/tokens' || url === '/api/tokens/org') ? { tokens: [] } : undefined
        )
    );
}

describe('organization access tokens by role', () => {
    it('a member has no org New token button, the sentence, and no org token read', async () => {
        const calls = stubTokens(MEMBER_ROLE);
        renderPageAt('/account');
        await screen.findByText(MEMBER_SENTENCE);
        await screen.findByRole('heading', { name: 'Personal access tokens' });
        // Empty lists: each panel offers one in its head and one in the empty state.
        expect(screen.getAllByRole('button', { name: 'New token' })).toHaveLength(2);
        expect(calls.filter((c) => c.url === '/api/tokens/org')).toEqual([]);
    });

    it('an admin has both New token buttons and no member sentence', async () => {
        stubTokens();
        renderPageAt('/account');
        await screen.findByRole('heading', { name: 'Organization access tokens' });
        await waitFor(() => expect(screen.getAllByRole('button', { name: 'New token' })).toHaveLength(4));
        expect(screen.queryByText(MEMBER_SENTENCE)).toBeNull();
    });
});
