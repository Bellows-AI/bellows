import { MEMBER_ROLE } from '@factory-ai/core/contract';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DELEGATION_NOTE } from '../src/panels/DelegationSection.js';
import { inSettings, inShell, type FetchCall, renderPage, stubFetch } from './dom.js';
import { organizationRoute } from './organization-route.js';
import { boardHandler, settingsBoard } from './settings-board.js';

const ADDRESS = '/api/org/delegation';

/** The board over the Variables tab: the setting is `state.enabled`, or its read fails. */
function stubBoard(state: { enabled: boolean; readFails?: boolean }, role?: typeof MEMBER_ROLE): FetchCall[] {
    return stubFetch(
        boardHandler(settingsBoard(role ? { role } : {}), (call) => {
            if (call.url !== ADDRESS) return undefined;
            if (call.method === 'PUT') {
                state.enabled = (call.body as { enabled: boolean }).enabled;
                return { enabled: state.enabled };
            }
            return state.readFails ? { status: 503, body: { error: 'database down' } } : { enabled: state.enabled };
        })
    );
}

const open = () => renderPage('/settings/organization/variables', [inShell(inSettings(organizationRoute))]);

describe('task delegation on the Organization page', () => {
    it('gives an administrator a switch that writes the other value', async () => {
        const calls = stubBoard({ enabled: true });
        open();
        const toggle = await screen.findByRole('switch', { name: /may start other tasks/ });
        expect((toggle as HTMLInputElement).checked).toBe(true);
        fireEvent.click(toggle);
        await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(false));
        expect(calls.filter((call) => call.method === 'PUT' && call.url === ADDRESS).map((c) => c.body)).toEqual([
            { enabled: false },
        ]);
        expect(screen.getByText(DELEGATION_NOTE)).toBeTruthy();
    });

    it('shows a member the value without the control', async () => {
        stubBoard({ enabled: false }, MEMBER_ROLE);
        open();
        expect(await screen.findByText('Repository-free tasks may not start other tasks.')).toBeTruthy();
        expect(screen.queryByRole('switch', { name: /may start other tasks/ })).toBeNull();
    });

    it('says a failed read is an error, never on or off', async () => {
        stubBoard({ enabled: true, readFails: true });
        open();
        const alert = await screen.findByText(/database down/);
        expect(alert.getAttribute('role')).toBe('alert');
        expect(screen.queryByRole('switch', { name: /may start other tasks/ })).toBeNull();
        expect(screen.queryByText(/Repository-free tasks may/)).toBeNull();
    });
});
