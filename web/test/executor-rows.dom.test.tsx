import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { confirmLabel, confirmTitle } from '../src/components/org-executor-confirm.js';
import {
    ALL_SUSPENDED_NOTE,
    MAKE_DEFAULT_LABEL,
    REMOVE_LABEL,
    RESUME_LABEL,
    SUSPEND_LABEL,
    SUSPENDED_LABEL,
    WorkspaceExecutorsPanel,
} from '../src/panels/WorkspaceExecutorsPanel.js';
import { ADD_LABEL } from '../src/workspace/executors.js';
import { SettingsExecutorsPage } from '../src/pages/SettingsExecutorsPage.js';
import { inSettings, inShell, renderPage, stubFetch } from './dom.js';
import { boardHandler, orgExecutor, personalExecutor, settingsBoard } from './settings-board.js';

const renderPageAt = (path: string) =>
    renderPage(path, [inShell(inSettings({ path: 'executors', element: <SettingsExecutorsPage /> }))]);

/**
 * The executor rows' own actions on the real Executors page, over a stubbed board that keeps what
 * each write changes: the personal Remove confirmation, personal Suspend's all-suspended note, and
 * an organization profile's Suspend from its overflow menu. The routes' by-id contracts are
 * `server/test/routes.executor-lifecycle.test.ts`'s.
 */

const personalTable = () => screen.findByRole('region', { name: 'Executors' });
const personalRow = async (name: string) =>
    within(await personalTable()).findByRole('row', { name: new RegExp(`^${name}(?![a-z])`) });
const queryPersonalRow = async (name: string) =>
    within(await personalTable()).queryByRole('row', { name: new RegExp(`^${name}(?![a-z])`) });
const orgRow = async (name: string) =>
    within(await screen.findByRole('region', { name: 'Organization executors' })).findByRole('row', {
        name: new RegExp(name),
    });

/** Open "Actions for <name>" and pick one entry: the personal rows keep only Edit inline, like the Organization rows. */
async function personalAction(user: ReturnType<typeof userEvent.setup>, name: string, label: string) {
    await user.click(within(await personalRow(name)).getByRole('button', { name: `Actions for ${name}` }));
    await user.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: label }));
}

/** The page as a fresh visit sees it: everything unmounted, then mounted again over the same board. */
function reload() {
    cleanup();
    renderPageAt('/settings/executors');
}

describe('Remove on a personal profile', () => {
    it('names it, asks first, and removes only that row', async () => {
        const board = settingsBoard({ executors: [personalExecutor('Scratch'), personalExecutor('Keeper')] });
        const scratchId = board.executors[0]!.id;
        const calls = stubFetch(boardHandler(board));
        const removals = () => calls.filter((call) => call.method === 'DELETE');
        const user = userEvent.setup();
        renderPageAt('/settings/executors');

        await personalAction(user, 'Scratch', REMOVE_LABEL);
        const confirm = await screen.findByRole('dialog');
        within(confirm).getByRole('heading', { name: confirmTitle({ action: 'remove', name: 'Scratch' }) });
        expect(confirm.textContent).toMatch(/personal executor/);
        expect(confirm.textContent).toMatch(/permanently deleted/);
        await waitFor(() =>
            expect(document.activeElement).toBe(within(confirm).getByRole('button', { name: 'Cancel' }))
        );

        await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        await personalRow('Scratch');
        expect(removals()).toEqual([]);

        await personalAction(user, 'Scratch', REMOVE_LABEL);
        const again = await screen.findByRole('dialog');
        await user.click(
            within(again).getByRole('button', { name: confirmLabel({ action: 'remove', name: 'Scratch' }) })
        );
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        await waitFor(async () => expect(await queryPersonalRow('Scratch')).toBeNull());
        expect(removals().map((call) => call.url)).toEqual([`/api/workspace/executors/${scratchId}`]);
        await personalRow('Keeper');

        reload();
        await personalRow('Keeper');
        expect(await queryPersonalRow('Scratch')).toBeNull();
    });
});

describe('a personal row’s actions', () => {
    it('keeps Edit inline; Make default, Suspend and Remove sit in "Actions for <name>"', async () => {
        stubFetch(boardHandler(settingsBoard({ executors: [personalExecutor('Alpha'), personalExecutor('Beta')] })));
        const user = userEvent.setup();
        renderPageAt('/settings/executors');
        const row = await personalRow('Beta');
        within(row).getByRole('button', { name: 'Edit' });
        for (const label of [MAKE_DEFAULT_LABEL, SUSPEND_LABEL, REMOVE_LABEL]) {
            expect(within(row).queryByRole('button', { name: label })).toBeNull();
        }
        await user.click(within(row).getByRole('button', { name: 'Actions for Beta' }));
        const menu = await screen.findByRole('menu');
        for (const label of [MAKE_DEFAULT_LABEL, SUSPEND_LABEL, REMOVE_LABEL]) {
            within(menu).getByRole('menuitem', { name: label });
        }
    });

    it('offers no Make default on the row the default names, and Resume instead of Suspend once suspended', async () => {
        const board = settingsBoard({ executors: [personalExecutor('Alpha'), personalExecutor('Beta')] });
        board.executors[1]!.suspended = true;
        stubFetch(boardHandler(board));
        const user = userEvent.setup();
        renderPageAt('/settings/executors');
        await user.click(within(await personalRow('Beta')).getByRole('button', { name: 'Actions for Beta' }));
        const menu = await screen.findByRole('menu');
        expect(within(menu).queryByRole('menuitem', { name: MAKE_DEFAULT_LABEL })).toBeNull();
        within(menu).getByRole('menuitem', { name: RESUME_LABEL });
        expect(within(menu).queryByRole('menuitem', { name: SUSPEND_LABEL })).toBeNull();
        await user.keyboard('{Escape}');
        // Alpha is the resolved default (the first active row), so it cannot be made the default again.
        await user.click(within(await personalRow('Alpha')).getByRole('button', { name: 'Actions for Alpha' }));
        expect(
            within(await screen.findByRole('menu')).queryByRole('menuitem', { name: MAKE_DEFAULT_LABEL })
        ).toBeNull();
    });
});

describe('a personal row while a save is in flight', () => {
    it('disables Edit and the overflow trigger, so Make default cannot be picked', () => {
        const noop = () => {};
        const executors = ['main', 'oc'].map((name) => ({
            id: name,
            name,
            suspended: false,
            type: 'claude-code',
            createdAt: '2026-09-01T00:00:00.000Z',
            gateFixRounds: 3,
        }));
        render(
            <WorkspaceExecutorsPanel
                executors={executors}
                defaultExecutor={{ scope: 'user', name: 'main' }}
                onAdd={noop}
                onEdit={noop}
                onMakeDefault={noop}
                onSuspend={noop}
                onRemove={noop}
                saving
            />
        );
        const row = screen.getByRole('row', { name: /^oc/ });
        expect((within(row).getByRole('button', { name: 'Edit' }) as HTMLButtonElement).disabled).toBe(true);
        expect((within(row).getByRole('button', { name: 'Actions for oc' }) as HTMLButtonElement).disabled).toBe(true);
        expect(screen.queryByRole('menuitem', { name: MAKE_DEFAULT_LABEL })).toBeNull();
    });
});

describe('Suspend', () => {
    it('says so when the last active personal profile is suspended, and Resume clears it', async () => {
        stubFetch(boardHandler(settingsBoard({ executors: [personalExecutor('Solo')] })));
        const user = userEvent.setup();
        renderPageAt('/settings/executors');

        await personalAction(user, 'Solo', SUSPEND_LABEL);
        await screen.findByText(ALL_SUSPENDED_NOTE);
        await personalAction(user, 'Solo', RESUME_LABEL);
        await waitFor(() => expect(screen.queryByText(ALL_SUSPENDED_NOTE)).toBeNull());
    });

    it('suspends an organization profile for everyone from its menu, withholding Make default until Resume', async () => {
        const name = 'Main ORG';
        const board = settingsBoard({ orgExecutors: [orgExecutor(name)] });
        stubFetch(boardHandler(board));
        const user = userEvent.setup();
        renderPageAt('/settings/executors');

        await user.click(await screen.findByRole('button', { name: `Actions for ${name}` }));
        await user.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: SUSPEND_LABEL }));
        await waitFor(async () => expect((await orgRow(name)).textContent).toContain(SUSPENDED_LABEL));
        expect(board.orgExecutors[0]!.suspended).toBe(true);

        reload();
        await waitFor(async () => expect((await orgRow(name)).textContent).toContain(SUSPENDED_LABEL));
        await user.click(await screen.findByRole('button', { name: `Actions for ${name}` }));
        const menu = await screen.findByRole('menu');
        expect(within(menu).queryByRole('menuitem', { name: 'Make default' })).toBeNull();
        await user.click(within(menu).getByRole('menuitem', { name: RESUME_LABEL }));
        await waitFor(async () => expect((await orgRow(name)).textContent).not.toContain(SUSPENDED_LABEL));
    });
});

describe('an organization profile’s writes', () => {
    it('Delete only asks: Cancel writes nothing, the confirm deletes once and the table refreshes', async () => {
        const board = settingsBoard({ orgExecutors: [orgExecutor('Shared'), orgExecutor('Kept')] });
        const sharedId = board.orgExecutors[0]!.id;
        const calls = stubFetch(boardHandler(board));
        const deletes = () => calls.filter((call) => call.method === 'DELETE');
        const user = userEvent.setup();
        renderPageAt('/settings/executors');
        const openDelete = async () => {
            await user.click(await screen.findByRole('button', { name: 'Actions for Shared' }));
            await user.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Delete' }));
            return screen.findByRole('dialog');
        };

        const confirm = await openDelete();
        within(confirm).getByRole('heading', { name: confirmTitle({ action: 'delete', name: 'Shared' }) });
        await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        await orgRow('Shared');
        expect(deletes()).toEqual([]);

        const again = await openDelete();
        await user.click(
            within(again).getByRole('button', { name: confirmLabel({ action: 'delete', name: 'Shared' }) })
        );
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        const region = await screen.findByRole('region', { name: 'Organization executors' });
        await waitFor(() => expect(within(region).queryByRole('row', { name: /Shared/ })).toBeNull());
        expect(deletes().map((call) => call.url)).toEqual([`/api/org/executors/${sharedId}`]);
        await orgRow('Kept');
    });

    it('a saved add refreshes the table with the new row', async () => {
        const board = settingsBoard();
        stubFetch(
            boardHandler(board, ({ method, url, body }) => {
                if (method !== 'POST' || url !== '/api/org/executors') return;
                board.orgExecutors.push(orgExecutor((body as { name: string }).name));
                return { status: 201, body: {} };
            })
        );
        const user = userEvent.setup({ delay: null });
        renderPageAt('/settings/executors');

        await user.click(await screen.findByRole('button', { name: 'Add organization executor' }));
        const dialog = await screen.findByRole('dialog', { name: /^Add executor$/ });
        await user.type(within(dialog).getByLabelText('Name', { exact: true }), 'Fresh');
        await user.click(within(dialog).getByRole('button', { name: ADD_LABEL }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        await orgRow('Fresh');
    });
});
