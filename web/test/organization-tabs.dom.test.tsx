import { MEMBER_ROLE } from '@factory-ai/core/contract';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DELEGATION_NOTE, SUBTASKS_NOTE } from '../src/panels/DelegationSection.js';
import { organizationTabs } from '../src/settings/organization-tabs.js';
import { type FetchCall, inSettings, inShell, OPEN_BOARD_SESSION, renderPage, stubFetch } from './dom.js';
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
        stubBoard(settingsBoard({ role: MEMBER_ROLE }), ({ url }) =>
            url === '/api/auth/me' ? new Promise(() => undefined) : undefined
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

const ADDRESS = '/api/org/delegation';

/**
 * The board over the Variables tab: the setting is `state.enabled`. `readFails` fails the reads; a PUT answers as
 * `writeAnswer` says: `lost` saves the value and answers 502, a status refuses and saves nothing.
 */
interface DelegationState {
    enabled: boolean;
    readFails?: boolean;
    writeAnswer?: 'lost' | { status: number; body?: unknown };
    /** Holds the next read until this settles, then answers it with the setting as it was asked. */
    hold?: Promise<unknown> | undefined;
}

function stubDelegationBoard(state: DelegationState, role?: typeof MEMBER_ROLE): FetchCall[] {
    return stubFetch(
        boardHandler(settingsBoard(role ? { role } : {}), (call) => {
            if (call.url !== ADDRESS) return;
            if (call.method === 'PUT') {
                const wanted = (call.body as { enabled: boolean }).enabled;
                if (state.writeAnswer === 'lost') {
                    state.enabled = wanted;
                    return { status: 502, body: { error: 'bad gateway' } };
                }
                if (state.writeAnswer) return state.writeAnswer;
                state.enabled = wanted;
                return { enabled: state.enabled };
            }
            if (state.hold) {
                const held = state.hold;
                state.hold = undefined;
                return held;
            }
            return state.readFails ? { status: 503, body: { error: 'database down' } } : { enabled: state.enabled };
        })
    );
}

const open = () => renderAt('/settings/organization/variables');

describe('task delegation on the Organization page', () => {
    it('gives an administrator a switch that writes the other value', async () => {
        const calls = stubDelegationBoard({ enabled: true });
        open();
        const toggle = await screen.findByRole('switch', { name: /may start and steer other tasks/ });
        expect((toggle as HTMLInputElement).checked).toBe(true);
        fireEvent.click(toggle);
        await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(false));
        expect(calls.filter((call) => call.method === 'PUT' && call.url === ADDRESS).map((c) => c.body)).toEqual([
            { enabled: false },
        ]);
        expect(screen.getByText(DELEGATION_NOTE)).toBeTruthy();
        expect(screen.getByText(SUBTASKS_NOTE)).toBeTruthy();
    });

    it('shows a member the value without the control', async () => {
        stubDelegationBoard({ enabled: false }, MEMBER_ROLE);
        open();
        expect(await screen.findByText('Repository-free tasks may not start or steer other tasks.')).toBeTruthy();
        expect(screen.queryByRole('switch', { name: /may start and steer other tasks/ })).toBeNull();
    });

    it('says a failed read is an error, never on or off', async () => {
        stubDelegationBoard({ enabled: true, readFails: true });
        open();
        const alert = await screen.findByText(/database down/);
        expect(alert.getAttribute('role')).toBe('alert');
        expect(screen.queryByRole('switch', { name: /may start and steer other tasks/ })).toBeNull();
        expect(screen.queryByText(/Repository-free tasks may/)).toBeNull();
    });

    it('reads the setting again when a change is saved but its answer is lost, and shows the stored value', async () => {
        const state: DelegationState = { enabled: true, writeAnswer: 'lost' };
        stubDelegationBoard(state);
        open();
        const toggle = await screen.findByRole('switch', { name: /may start and steer other tasks/ });
        fireEvent.click(toggle);
        await waitFor(() => expect((screen.getByRole('switch') as HTMLInputElement).checked).toBe(false));
        expect(screen.getByRole('alert').textContent).toMatch(/bad gateway/);
    });

    it('shows neither value while the read after a lost answer fails, and a retry reads it', async () => {
        const state: DelegationState = { enabled: true, writeAnswer: 'lost' };
        stubDelegationBoard(state);
        open();
        const toggle = await screen.findByRole('switch', { name: /may start and steer other tasks/ });
        state.readFails = true;
        fireEvent.click(toggle);
        // The re-read after the lost answer fails: no switch, no value, a way to try again.
        await waitFor(() => expect(screen.queryByRole('switch')).toBeNull());
        const retry = await screen.findByRole('button', { name: 'Try again' });
        expect(screen.queryByText(/Repository-free tasks may/)).toBeNull();
        state.readFails = false;
        fireEvent.click(retry);
        const back = await screen.findByRole('switch', { name: /may start and steer other tasks/ });
        expect((back as HTMLInputElement).checked).toBe(false);
    });

    it('keeps the confirmed value after a refusal the board sent', async () => {
        stubDelegationBoard({ enabled: true, writeAnswer: { status: 403, body: { error: 'Admins only' } } });
        open();
        fireEvent.click(await screen.findByRole('switch', { name: /may start and steer other tasks/ }));
        expect(await screen.findByText(/Admins only/)).toBeTruthy();
        expect((screen.getByRole('switch') as HTMLInputElement).checked).toBe(true);
    });

    it('allows one read at a time: clicking Try again twice sends one read, and its answer is shown', async () => {
        const state: DelegationState = { enabled: false, readFails: true };
        const calls = stubDelegationBoard(state);
        let answer: (reply: unknown) => void = () => undefined;
        const held = new Promise((resolve) => {
            answer = resolve;
        });
        open();
        const retry = await screen.findByRole('button', { name: 'Try again' });
        const reads = () => calls.filter((call) => call.url === ADDRESS && call.method === 'GET').length;
        const before = reads();
        state.readFails = false;
        state.hold = held;
        fireEvent.click(retry);
        fireEvent.click(retry);
        await waitFor(() => expect(reads()).toBe(before + 1));
        answer({ enabled: false });
        const toggle = await screen.findByRole('switch', { name: /may start and steer other tasks/ });
        expect((toggle as HTMLInputElement).checked).toBe(false);
        expect(reads()).toBe(before + 1);
    });
});
