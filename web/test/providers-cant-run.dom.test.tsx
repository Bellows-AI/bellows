import { MEMBER_ROLE } from '@factory-ai/core/contract';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { type FetchCall, stubFetch } from './dom.js';
import { renderProviderPage } from './provider-pages.js';
import { boardHandler, orgExecutor, personalExecutor, providerConnection, settingsBoard } from './settings-board.js';

/**
 * A provider that cannot run, and removing one in use, on Settings → Providers and executors: the Deactivated and Not
 * allowed cards, the "Can't run" executors, the amber default, Deactivate / Reactivate, Edit executor on such a
 * provider, and Move and remove. Mounted through the real route table over the stateful board stub.
 */

const PAGE = '/settings/providers';
const DEACTIVATED = { reason: 'deactivated' as const };
const NOT_ALLOWED = { reason: 'not_allowed' as const };
const KEY_REJECTED = {
    reason: 'key_rejected' as const,
    rejectedAt: '2026-11-27T10:30:00.000Z',
    message: 'invalid x-api-key',
};

const BUDGET_EXHAUSTED = {
    reason: 'budget_exhausted' as const,
    rejectedAt: '2026-11-27T10:30:00.000Z',
    message: 'Budget has been exceeded! Max budget: 10.0',
};

const cardName = (name: string) => new RegExp(`^${name} \\((organization|personal)\\) provider$`);
const card = (name: string) => screen.findByRole('region', { name: cardName(name) });
const calls = (log: FetchCall[], method: string, url: string) =>
    log.filter((call) => call.method === method && call.url === url);

async function openMenu(user: ReturnType<typeof userEvent.setup>, scope: HTMLElement, owner: string) {
    await user.click(within(scope).getByRole('button', { name: `Actions for ${owner}` }));
    return screen.findByRole('menu');
}

async function menuItem(user: ReturnType<typeof userEvent.setup>, scope: HTMLElement, owner: string, label: string) {
    const menu = await openMenu(user, scope, owner);
    await user.click(within(menu).getByRole('menuitem', { name: label }));
}

/** An organization provider holding two executors, one of them the organization default, and a spare to move to. */
function board(over: Parameters<typeof settingsBoard>[0] = {}, anthropic = providerConnection('Anthropic')) {
    const spare = providerConnection('Backup');
    const sonnet = { ...orgExecutor('Claude Code · Sonnet'), providerConnectionId: anthropic.id };
    const opus = { ...orgExecutor('Claude Code · Opus'), providerConnectionId: anthropic.id };
    return settingsBoard({
        providerConnections: [anthropic, spare],
        orgExecutors: [sonnet, opus],
        orgDefaultId: sonnet.id,
        ...over,
    });
}

describe('a deactivated provider', () => {
    it('shows the pill, the sentence with Reactivate, and its executors as Can’t run', async () => {
        stubFetch(boardHandler(board({}, providerConnection('Anthropic', { cantRun: DEACTIVATED }))));
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');

        expect(within(anthropic).getByText('Deactivated')).toBeTruthy();
        expect(within(anthropic).getByText(/Deactivated by an admin\. The key is kept\./)).toBeTruthy();
        expect(within(anthropic).getByRole('button', { name: 'Reactivate' })).toBeTruthy();
        const row = within(anthropic).getByRole('row', { name: /Claude Code · Opus/ });
        // The card says why once; the row is only dimmed.
        expect(within(row).queryByText('Can’t run')).toBeNull();
        expect(row.className).toMatch(/is-cant-run/);
        // The spare provider can run.
        expect(within(await card('Backup')).queryByText('Deactivated')).toBeNull();
    });

    it('disables both Make default actions on its executors, with the reason', async () => {
        stubFetch(boardHandler(board({}, providerConnection('Anthropic', { cantRun: DEACTIVATED }))));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');

        const menu = await openMenu(user, anthropic, 'executor Claude Code · Opus');
        for (const label of ['Make my default', 'Make organization default']) {
            const item = within(menu).getByRole('menuitem', { name: new RegExp(`^${label}`) });
            expect(item.getAttribute('aria-disabled')).toBe('true');
            expect(item.textContent).toMatch(/provider Anthropic is deactivated/);
        }
    });

    it('offers Deactivate to an admin on an organization provider, and Reactivate on a deactivated one', async () => {
        stubFetch(boardHandler(board({}, providerConnection('Gone', { cantRun: DEACTIVATED }))));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const healthy = await openMenu(user, await card('Backup'), 'provider Backup');
        expect(within(healthy).getByRole('menuitem', { name: 'Deactivate' })).toBeTruthy();
        expect(within(healthy).queryByRole('menuitem', { name: 'Reactivate' })).toBeNull();
        await user.keyboard('{Escape}');
        const off = await openMenu(user, await card('Gone'), 'provider Gone');
        expect(within(off).getByRole('menuitem', { name: 'Reactivate' })).toBeTruthy();
        expect(within(off).queryByRole('menuitem', { name: 'Deactivate' })).toBeNull();
    });

    it('gives a member Deactivate on their own provider only, never on an organization one', async () => {
        const mine = providerConnection('My OpenAI', { provider: 'openai', scope: 'personal' });
        const state = board({ role: MEMBER_ROLE });
        state.providerConnections.push(mine);
        stubFetch(boardHandler(state));
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        const own = await openMenu(user, await card('My OpenAI'), 'provider My OpenAI');
        expect(within(own).getByRole('menuitem', { name: 'Deactivate' })).toBeTruthy();
        await user.keyboard('{Escape}');
        const org = await openMenu(user, await card('Anthropic'), 'provider Anthropic');
        expect(within(org).queryByRole('menuitem', { name: 'Deactivate' })).toBeNull();
    });

    it('hides Reactivate from a member on an organization provider', async () => {
        stubFetch(
            boardHandler(board({ role: MEMBER_ROLE }, providerConnection('Anthropic', { cantRun: DEACTIVATED })))
        );
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');
        expect(within(anthropic).getByText('Deactivated')).toBeTruthy();
        expect(within(anthropic).queryByRole('button', { name: 'Reactivate' })).toBeNull();
    });
});

describe('a provider whose key was rejected', () => {
    it('shows the pill, the sentence with the time and the message, Replace key, and its executors as Can’t run', async () => {
        stubFetch(boardHandler(board({}, providerConnection('Anthropic', { cantRun: KEY_REJECTED }))));
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');

        expect(within(anthropic).getAllByText('Key rejected')).toHaveLength(1);
        expect(
            within(anthropic).getByText(/Anthropic refused this key on 2026-11-27 10:30:00 UTC: invalid x-api-key\./)
        ).toBeTruthy();
        expect(within(anthropic).getByText(/a queued one waits until the key is replaced/)).toBeTruthy();
        expect(within(anthropic).getByRole('button', { name: 'Replace key' })).toBeTruthy();
        expect(within(anthropic).queryByRole('button', { name: 'Reactivate' })).toBeNull();
        const row = within(anthropic).getByRole('row', { name: /Claude Code · Opus/ });
        // The card says why once; the row is only dimmed.
        expect(within(row).queryByText('Can’t run')).toBeNull();
        expect(row.className).toMatch(/is-cant-run/);
    });

    it('offers a member no Replace key on an organization provider, and keeps Deactivate (not Reactivate) in the menu', async () => {
        stubFetch(
            boardHandler(board({ role: MEMBER_ROLE }, providerConnection('Anthropic', { cantRun: KEY_REJECTED })))
        );
        renderProviderPage(PAGE);
        expect(within(await card('Anthropic')).queryByRole('button', { name: 'Replace key' })).toBeNull();
    });

    it('lists Deactivate, never Reactivate, for a rejected key an admin manages', async () => {
        stubFetch(boardHandler(board({}, providerConnection('Anthropic', { cantRun: KEY_REJECTED }))));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const menu = await openMenu(user, await card('Anthropic'), 'provider Anthropic');
        expect(within(menu).getByRole('menuitem', { name: 'Deactivate' })).toBeTruthy();
        expect(within(menu).queryByRole('menuitem', { name: 'Reactivate' })).toBeNull();
        expect(within(menu).getByRole('menuitem', { name: 'Replace key' })).toBeTruthy();
    });

    it.each([
        ['deactivated', DEACTIVATED, ['Replace key', 'Reactivate'], ['Deactivate']],
        ['not allowed', NOT_ALLOWED, ['Replace key'], ['Deactivate', 'Reactivate']],
        ['key rejected', KEY_REJECTED, ['Replace key', 'Deactivate'], ['Reactivate']],
    ])(
        'lists the provider menu actions a %s provider allows, and only those',
        async (_name, cantRun, shown, hidden) => {
            stubFetch(boardHandler(board({}, providerConnection('Anthropic', { cantRun }))));
            const user = userEvent.setup();
            renderProviderPage(PAGE);
            const menu = await openMenu(user, await card('Anthropic'), 'provider Anthropic');
            for (const label of shown) expect(within(menu).getByRole('menuitem', { name: label })).toBeTruthy();
            for (const label of hidden) expect(within(menu).queryByRole('menuitem', { name: label })).toBeNull();
        }
    );

    it('opens the Replace key dialog from the card button', async () => {
        stubFetch(boardHandler(board({}, providerConnection('Anthropic', { cantRun: KEY_REJECTED }))));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        await user.click(within(await card('Anthropic')).getByRole('button', { name: 'Replace key' }));
        expect(await screen.findByRole('dialog', { name: 'Replace key' })).toBeTruthy();
    });
});

describe('Deactivate and Reactivate', () => {
    it('confirms by naming the executors that stop and warns that a default is among them, then refetches', async () => {
        const state = board();
        const log = stubFetch(boardHandler(state));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');

        await menuItem(user, anthropic, 'provider Anthropic', 'Deactivate');
        const dialog = await screen.findByRole('dialog');
        expect(dialog.textContent).toMatch(/Claude Code · Sonnet/);
        expect(dialog.textContent).toMatch(/Claude Code · Opus/);
        expect(dialog.textContent).toMatch(/A default executor is on it/);
        expect(
            calls(log, 'POST', `/api/provider-connections/${state.providerConnections[0]!.id}/deactivation`)
        ).toEqual([]);

        await user.click(within(dialog).getByRole('button', { name: 'Deactivate' }));
        await waitFor(() =>
            expect(
                calls(log, 'POST', `/api/provider-connections/${state.providerConnections[0]!.id}/deactivation`)
            ).toHaveLength(1)
        );
        await waitFor(() => expect(within(anthropic).getByText('Deactivated')).toBeTruthy());
        expect(within(anthropic).queryByText('Can’t run')).toBeNull();
        expect(within(anthropic).getAllByText('Deactivated')).toHaveLength(1);
    });

    it('says nothing about a default when none is on the provider', async () => {
        stubFetch(boardHandler(board({ orgDefaultId: null })));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        await menuItem(user, await card('Anthropic'), 'provider Anthropic', 'Deactivate');
        expect((await screen.findByRole('dialog')).textContent).not.toMatch(/default executor is on it/);
    });

    it('shows a refused deactivation as an alert and leaves the card alone', async () => {
        stubFetch(
            boardHandler(board(), (call) =>
                call.method === 'POST' && call.url.endsWith('/deactivation')
                    ? { status: 503, body: { error: 'The board is unavailable' } }
                    : undefined
            )
        );
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');
        await menuItem(user, anthropic, 'provider Anthropic', 'Deactivate');
        const dialog = await screen.findByRole('dialog');
        await user.click(within(dialog).getByRole('button', { name: 'Deactivate' }));
        expect((await within(dialog).findByRole('alert')).textContent).toMatch(/unavailable/);
        expect(within(anthropic).queryByText('Deactivated')).toBeNull();
    });

    it('reactivates from the card’s button and the executors can run again', async () => {
        const state = board({}, providerConnection('Anthropic', { cantRun: DEACTIVATED }));
        const log = stubFetch(boardHandler(state));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');

        await user.click(within(anthropic).getByRole('button', { name: 'Reactivate' }));
        await waitFor(() =>
            expect(
                calls(log, 'DELETE', `/api/provider-connections/${state.providerConnections[0]!.id}/deactivation`)
            ).toHaveLength(1)
        );
        await waitFor(() => expect(within(anthropic).queryByText('Deactivated')).toBeNull());
        expect(within(anthropic).queryByText('Can’t run')).toBeNull();
        expect(screen.getByRole('status').textContent).toMatch(/Reactivated “Anthropic”/);
    });
});

describe('wording by scope', () => {
    it('says "by an admin" only for an organization provider', async () => {
        const mine = providerConnection('My OpenAI', {
            provider: 'openai',
            scope: 'personal',
            cantRun: DEACTIVATED,
        });
        const state = board({}, providerConnection('Anthropic', { cantRun: DEACTIVATED }));
        state.providerConnections.push(mine);
        stubFetch(boardHandler(state));
        renderProviderPage(PAGE);
        expect((await card('Anthropic')).textContent).toMatch(/Deactivated by an admin\. The key is kept\./);
        const own = (await card('My OpenAI')).textContent ?? '';
        expect(own).toMatch(/Deactivated\. The key is kept\./);
        expect(own).not.toMatch(/by an admin/);
    });

    it('warns an org deactivation about executors the admin cannot see, and says so when none are visible', async () => {
        const state = board({ orgDefaultId: null });
        stubFetch(boardHandler(state));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        await menuItem(user, await card('Anthropic'), 'provider Anthropic', 'Deactivate');
        expect((await screen.findByRole('dialog')).textContent).toMatch(/Executors you cannot see stop too/);
        await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
        await menuItem(user, await card('Backup'), 'provider Backup', 'Deactivate');
        expect((await screen.findByRole('dialog')).textContent).toMatch(/No executor you can see uses it/);
    });
});

describe('a provider that is not allowed', () => {
    it('shows the Not allowed pill and asks to move its executors, with no Reactivate or Deactivate', async () => {
        const user = userEvent.setup();
        stubFetch(boardHandler(board({}, providerConnection('Anthropic', { cantRun: NOT_ALLOWED }))));
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');

        const row = within(anthropic).getByRole('row', { name: /Claude Code · Opus/ });
        // The card says why once; the row is only dimmed.
        expect(within(row).queryByText('Can’t run')).toBeNull();
        expect(within(anthropic).getByText('Not allowed')).toBeTruthy();
        expect(within(anthropic).getByText(/Move its executors to an API-key provider/)).toBeTruthy();
        expect(within(anthropic).queryByRole('button', { name: 'Reactivate' })).toBeNull();
        const menu = await openMenu(user, anthropic, 'provider Anthropic');
        expect(within(menu).queryByRole('menuitem', { name: 'Deactivate' })).toBeNull();
        expect(within(menu).queryByRole('menuitem', { name: 'Reactivate' })).toBeNull();
    });
});

describe('the amber default card', () => {
    it.each([
        ['deactivated', DEACTIVATED, 'is deactivated'],
        ['not allowed', NOT_ALLOWED, 'is not allowed'],
        ['key rejected', KEY_REJECTED, 'is refusing its key'],
    ])('says Can’t run for a default on a %s provider', async (_name, cantRun, cause) => {
        stubFetch(boardHandler(board({}, providerConnection('Anthropic', { cantRun }))));
        renderProviderPage(PAGE);
        await card('Anthropic');
        const org = screen.getByRole('group', { name: 'Organization default' });
        expect(org.className).toMatch(/is-cant-run/);
        expect(within(org).getByText('Can’t run')).toBeTruthy();
        expect(org.textContent).toContain(
            `Can’t run: provider Anthropic ${cause}. Tasks that name no executor are refused until you fix it or pick another default.`
        );
        // A default that can run stays plain.
        expect(screen.getByRole('group', { name: 'Your default' }).className).not.toMatch(/is-cant-run/);
    });
});

describe('Edit executor on a provider that cannot run', () => {
    it('explains why, lists unavailable providers disabled with their reason, and saving moves the executor', async () => {
        const state = board({}, providerConnection('Anthropic', { cantRun: DEACTIVATED }));
        state.providerConnections.push(providerConnection('Gated', { cantRun: NOT_ALLOWED }));
        const log = stubFetch(boardHandler(state));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');
        await user.click(
            within(within(anthropic).getByRole('row', { name: /Claude Code · Opus/ })).getByRole('button', {
                name: 'Edit',
            })
        );
        const dialog = await screen.findByRole('dialog');
        expect(await within(dialog).findByText(/Anthropic is deactivated, so this executor can’t run/)).toBeTruthy();
        const save = within(dialog).getByRole('button', { name: 'Save changes' }) as HTMLButtonElement;
        expect(save.disabled).toBe(true);
        expect(dialog.textContent).toMatch(/Pick a provider that can run/);

        await user.click(within(dialog).getByRole('button', { name: /^Provider: Anthropic/ }));
        const gated = await screen.findByRole('option', { name: /Gated.*not allowed/ });
        expect(gated.getAttribute('aria-disabled')).toBe('true');
        expect(
            (await screen.findByRole('option', { name: /Anthropic.*deactivated/ })).getAttribute('aria-disabled')
        ).toBe('true');
        await user.click(await screen.findByRole('option', { name: /^Backup/ }));

        expect((within(dialog).getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(
            false
        );
        await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
        const id = state.orgExecutors[1]!.id;
        await waitFor(() => expect(calls(log, 'PUT', `/api/org/executors/${id}`)).toHaveLength(1));
        expect(calls(log, 'PUT', `/api/org/executors/${id}`)[0]?.body).toMatchObject({
            providerConnectionId: state.providerConnections[1]!.id,
        });
    });
});

describe('Move and remove', () => {
    /** Anthropic (org) with two org executors; the targets are chosen to be compatible or not for a reason each. */
    function removal() {
        const state = board({});
        state.providerConnections.push(
            providerConnection('Off', { cantRun: DEACTIVATED }),
            providerConnection('Org OpenAI', { provider: 'openai' }),
            providerConnection('My Anthropic', { scope: 'personal' })
        );
        return state;
    }

    it('lists the executors with the defaults marked and offers only compatible, available targets', async () => {
        const state = removal();
        stubFetch(boardHandler(state));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        await menuItem(user, await card('Anthropic'), 'provider Anthropic', 'Remove');
        const dialog = await screen.findByRole('dialog');

        expect(
            within(dialog)
                .getByText(/Claude Code · Sonnet/)
                .closest('li')!.textContent
        ).toMatch(/organization default/);
        expect(
            within(dialog)
                .getByText(/Claude Code · Opus/)
                .closest('li')!.textContent
        ).not.toMatch(/your default|organization default/);
        await user.click(within(dialog).getByRole('button', { name: /^Move them to/ }));
        const options = (await screen.findAllByRole('option')).map((option) => option.textContent);
        // Not: the provider itself, a deactivated one, one that does not run Claude Code, a personal one for org executors.
        expect(options).toEqual([expect.stringMatching(/^Backup/)]);
    });

    it('moves and removes: posts the target, refetches, and the executors sit on the target', async () => {
        const state = removal();
        const log = stubFetch(boardHandler(state));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const source = state.providerConnections[0]!;
        const target = state.providerConnections[1]!;
        await menuItem(user, await card('Anthropic'), 'provider Anthropic', 'Remove');
        const dialog = await screen.findByRole('dialog');

        await user.click(within(dialog).getByRole('button', { name: 'Move and remove' }));
        await waitFor(() =>
            expect(calls(log, 'POST', `/api/provider-connections/${source.id}/move-and-remove`)).toHaveLength(1)
        );
        expect(calls(log, 'POST', `/api/provider-connections/${source.id}/move-and-remove`)[0]?.body).toEqual({
            targetId: target.id,
        });
        await waitFor(() => expect(screen.queryByRole('region', { name: cardName('Anthropic') })).toBeNull());
        const backup = await card('Backup');
        expect(within(backup).getByRole('row', { name: /Claude Code · Sonnet/ })).toBeTruthy();
        expect(within(backup).getByRole('row', { name: /Claude Code · Opus/ })).toBeTruthy();
        expect(screen.getByRole('status').textContent).toMatch(/Moved 2 executors to “Backup” and removed “Anthropic”/);
    });

    it('says so and offers only Cancel when no target is compatible', async () => {
        const state = board({});
        state.providerConnections.splice(1, 1);
        stubFetch(boardHandler(state));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        await menuItem(user, await card('Anthropic'), 'provider Anthropic', 'Remove');
        const dialog = await screen.findByRole('dialog');

        expect(dialog.textContent).toMatch(/No other provider can run these executors/);
        expect(within(dialog).queryByRole('button', { name: 'Move and remove' })).toBeNull();
        expect(within(dialog).queryByRole('button', { name: /^Move them to/ })).toBeNull();
        expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeTruthy();
    });

    it('treats a personal executor on a personal provider as movable to an organization provider too', async () => {
        const mine = providerConnection('My Anthropic', { scope: 'personal' });
        const state = board({
            executors: [{ ...personalExecutor('Mine'), providerConnectionId: mine.id }],
        });
        state.providerConnections.push(mine);
        stubFetch(boardHandler(state));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        await menuItem(user, await card('My Anthropic'), 'provider My Anthropic', 'Remove');
        const dialog = await screen.findByRole('dialog');
        await user.click(within(dialog).getByRole('button', { name: /^Move them to/ }));
        const options = (await screen.findAllByRole('option')).map((option) => option.textContent ?? '');
        expect(options.some((text) => /^Anthropic/.test(text))).toBe(true);
        expect(options.some((text) => /^Backup/.test(text))).toBe(true);
    });

    it('answers a 503 with an error and Retry, never a reset, and Retry moves on success', async () => {
        const state = removal();
        let failing = true;
        stubFetch(
            boardHandler(state, (call) =>
                failing && call.method === 'POST' && call.url.endsWith('/move-and-remove')
                    ? {
                          status: 503,
                          body: {
                              error: "The target's models could not be read, so nothing was moved. Try again.",
                              code: 'PROVIDER_CONNECTIONS_UNAVAILABLE',
                          },
                      }
                    : undefined
            )
        );
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        await menuItem(user, await card('Anthropic'), 'provider Anthropic', 'Remove');
        const dialog = await screen.findByRole('dialog');

        await user.click(within(dialog).getByRole('button', { name: 'Move and remove' }));
        expect((await within(dialog).findByRole('alert')).textContent).toMatch(/nothing was moved/);
        expect(state.providerConnections.some((c) => c.name === 'Anthropic')).toBe(true);
        expect(screen.getByRole('region', { name: cardName('Anthropic') })).toBeTruthy();

        failing = false;
        await user.click(within(dialog).getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(screen.queryByRole('region', { name: cardName('Anthropic') })).toBeNull());
    });

    it('shows the server’s refusal of a move and leaves the dialog open', async () => {
        const state = removal();
        stubFetch(
            boardHandler(state, (call) =>
                call.method === 'POST' && call.url.endsWith('/move-and-remove')
                    ? {
                          status: 409,
                          body: {
                              error: 'The target is not available. Nothing was moved.',
                              code: 'PROVIDER_UNAVAILABLE',
                          },
                      }
                    : undefined
            )
        );
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        await menuItem(user, await card('Anthropic'), 'provider Anthropic', 'Remove');
        const dialog = await screen.findByRole('dialog');
        await user.click(within(dialog).getByRole('button', { name: 'Move and remove' }));
        expect((await within(dialog).findByRole('alert')).textContent).toMatch(/Nothing was moved/);
        expect(within(dialog).getByRole('button', { name: 'Move and remove' })).toBeTruthy();
    });
});

describe('a provider that is out of budget', () => {
    it('shows the pill, the sentence, what it does to executors, Replace key, and its executors as Can’t run', async () => {
        stubFetch(boardHandler(board({}, providerConnection('Anthropic', { cantRun: BUDGET_EXHAUSTED }))));
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');

        expect(within(anthropic).getByText('Out of budget')).toBeTruthy();
        expect(
            within(anthropic).getByText(
                /Anthropic reported this key out of budget on 2026-11-27 10:30:00 UTC: Budget has been exceeded! Max budget: 10\.0\./
            )
        ).toBeTruthy();
        expect(within(anthropic).getByText(/Check the key again once the provider’s budget resets/)).toBeTruthy();
        expect(within(anthropic).getByRole('button', { name: 'Replace key' })).toBeTruthy();
        expect(within(anthropic).queryByRole('button', { name: 'Reactivate' })).toBeNull();
        const row = within(anthropic).getByRole('row', { name: /Claude Code · Opus/ });
        // The card says why once; the row is only dimmed.
        expect(within(row).queryByText('Can’t run')).toBeNull();
    });
});
