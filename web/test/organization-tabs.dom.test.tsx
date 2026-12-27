import { MEMBER_ROLE } from '@factory-ai/core/contract';
import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { organizationTabs } from '../src/settings/organization-tabs.js';
import { inSettings, inShell, OPEN_BOARD_SESSION, renderPage, stubFetch } from './dom.js';
import { organizationRoute } from './organization-route.js';
import { boardHandler, settingsBoard } from './settings-board.js';

const renderAt = (path: string) => renderPage(path, [inShell(inSettings(organizationRoute))]);

const tabNames = () =>
    within(screen.getByRole('navigation', { name: 'Organization' }))
        .getAllByRole('link')
        .map((link) => link.textContent);

/** The board with an empty roster, no audit rows and a retention window; `extra` answers first. */
function stubBoard(board = settingsBoard(), extra: Parameters<typeof boardHandler>[1] = () => undefined) {
    return stubFetch(
        boardHandler(board, (call) => {
            const answered = extra(call);
            if (answered !== undefined) return answered;
            if (call.url === '/api/org/members') return { members: [] };
            if (call.url === '/api/org/members/removed') return { removed: [] };
            if (call.url === '/api/org/members/invitations') {
                return { signInUrl: null, github: { state: 'listed', people: [] } };
            }
            if (call.url.startsWith('/api/audit')) return { status: 200 };
            if (call.url === '/api/org/retention') return { days: 30, pending: null };
        })
    );
}

describe('organizationTabs', () => {
    it('gives an admin on a GitHub board all four tabs, in order', () => {
        const session = { ...OPEN_BOARD_SESSION, mode: 'github' as const };
        expect(organizationTabs(session).map((tab) => tab.label)).toEqual([
            'Members',
            'Notifications',
            'Variables',
            'Audit log',
        ]);
    });

    it('gives a member, and an open board, Notifications and Variables only', () => {
        const member = { ...OPEN_BOARD_SESSION, mode: 'github' as const, role: MEMBER_ROLE };
        expect(organizationTabs(member).map((tab) => tab.label)).toEqual(['Notifications', 'Variables']);
        expect(organizationTabs(OPEN_BOARD_SESSION).map((tab) => tab.label)).toEqual(['Notifications', 'Variables']);
    });
});

describe('the organization tabs', () => {
    it('shows an admin four tab links, and each address renders only its own panel', async () => {
        stubBoard();
        const { router } = renderAt('/settings/organization/members');
        await screen.findByRole('region', { name: 'Organization members' });
        expect(tabNames()).toEqual(['Members', 'Notifications', 'Variables', 'Audit log']);
        expect(screen.queryByRole('region', { name: 'Audit events' })).toBeNull();

        await router.navigate('/settings/organization/audit-log');
        expect(await screen.findByLabelText('From')).toBeTruthy();
        expect(screen.queryByRole('region', { name: 'Organization members' })).toBeNull();
        expect(screen.getByRole('link', { name: 'Audit log' }).getAttribute('aria-current')).toBe('page');

        await router.navigate('/settings/organization/variables');
        expect(await screen.findByRole('region', { name: 'Organization variables' })).toBeTruthy();
        expect(screen.queryByLabelText('From')).toBeNull();
    });

    it('opens the first tab at the bare organization address', async () => {
        stubBoard();
        const { router } = renderAt('/settings/organization');
        await waitFor(() => expect(router.state.location.pathname).toBe('/settings/organization/members'));
    });

    it('shows a member Notifications and Variables, and sends a forbidden tab to the first they may use', async () => {
        stubBoard(settingsBoard({ role: MEMBER_ROLE }));
        const { router } = renderAt('/settings/organization/members');
        await waitFor(() => expect(router.state.location.pathname).toBe('/settings/organization/notifications'));
        expect(tabNames()).toEqual(['Notifications', 'Variables']);
    });

    it('holds a pending session as loading and does not redirect', async () => {
        stubBoard(
            settingsBoard({ role: MEMBER_ROLE }),
            ({ url }) => (url === '/api/auth/me' ? new Promise(() => undefined) : undefined)
        );
        const { router } = renderAt('/settings/organization/members');
        expect(await screen.findByText('Loading the organization…')).toBeTruthy();
        expect(router.state.location.pathname).toBe('/settings/organization/members');
    });

    it('shows a failed session read as an error and does not redirect', async () => {
        stubBoard(settingsBoard({ role: MEMBER_ROLE }), ({ url }) =>
            url === '/api/auth/me' ? { status: 500, body: { error: 'session store down' } } : undefined
        );
        const { router } = renderAt('/settings/organization/members');
        expect(await screen.findByRole('alert')).toBeTruthy();
        expect(screen.getByText(/session store down/)).toBeTruthy();
        expect(router.state.location.pathname).toBe('/settings/organization/members');
    });
});
