import { ADMIN_ROLE, MEMBER_ROLE } from '@factory-ai/core/contract';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { expectQuietSettingsCopy, stubFetch } from './dom.js';
import { renderProviderPage } from './provider-pages.js';
import { boardHandler, orgExecutor, personalExecutor, providerConnection, settingsBoard } from './settings-board.js';

/**
 * Settings → Providers and executors, mounted through the real route table over the stateful board stub: one list
 * grouped by provider, the default on its executor, the All / Organization / Personal filter, the row actions, and the reads
 * that must never become a verdict. The dialogs are `providers-dialogs.dom.test.tsx`'s.
 */

const PAGE = '/settings/providers';

/** One organization provider holding two org executors, and a personal provider holding one personal executor. */
function twoProviders(over: Parameters<typeof settingsBoard>[0] = {}) {
    const anthropic = providerConnection('Anthropic', { provider: 'anthropic', scope: 'org' });
    const mine = providerConnection('My OpenAI', { provider: 'openai', scope: 'personal' });
    const sonnet = { ...orgExecutor('Claude Code · Sonnet'), providerConnectionId: anthropic.id };
    const opus = { ...orgExecutor('Claude Code · Opus'), providerConnectionId: anthropic.id };
    const gpt = { ...personalExecutor('OpenCode · GPT-5.1'), providerConnectionId: mine.id, type: 'opencode' };
    return settingsBoard({
        providerConnections: [anthropic, mine],
        orgExecutors: [sonnet, opus],
        executors: [gpt],
        orgDefaultId: sonnet.id,
        ...over,
    });
}

/** A provider card by its provider's name: its region is named "<name> (<scope>) provider". */
const cardName = (name: string) => new RegExp(`^${name} \\((organization|personal)\\) provider$`);
const card = (name: string) => screen.findByRole('region', { name: cardName(name) });

async function menuItem(user: ReturnType<typeof userEvent.setup>, scope: HTMLElement, owner: string, label: string) {
    await user.click(within(scope).getByRole('button', { name: `Actions for ${owner}` }));
    await user.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: label }));
}

describe('the providers page list', () => {
    it('groups executors under their provider card, with the endpoint, scope and a footer action', async () => {
        const custom = providerConnection('Gateway', {
            provider: 'openai-compatible',
            scope: 'org',
            baseUrl: 'https://gateway.example/v1',
        });
        const board = twoProviders();
        board.providerConnections.push(custom);
        stubFetch(boardHandler(board));
        renderProviderPage(PAGE);

        const anthropic = await card('Anthropic');
        expect(within(anthropic).getByRole('row', { name: /Claude Code · Sonnet/ })).toBeTruthy();
        expect(within(anthropic).getByRole('row', { name: /Claude Code · Opus/ })).toBeTruthy();
        expect(within(anthropic).queryByRole('row', { name: /GPT-5\.1/ })).toBeNull();
        expect(within(anthropic).getByText('Anthropic · Organization')).toBeTruthy();
        expect(within(anthropic).getByRole('button', { name: 'Add executor on Anthropic' })).toBeTruthy();
        // The default endpoint and a stored key are not said; only a custom endpoint and a missing key are.
        expect(anthropic.textContent).not.toContain('default endpoint');
        expect(anthropic.textContent).not.toContain('key stored');
        expect(anthropic.textContent).not.toContain('no key');
        // The runner class and gate repair are not columns.
        expect(within(anthropic).queryByRole('columnheader', { name: /runner|gate/i })).toBeNull();

        // A custom endpoint card says which endpoint it talks to.
        expect(within(await card('Gateway')).getByText(/gateway\.example\/v1/)).toBeTruthy();
    });

    it('writes scope, agent type and the default marks as plain text, not pills', async () => {
        stubFetch(boardHandler(twoProviders()));
        renderProviderPage(PAGE);

        const anthropic = await card('Anthropic');
        const row = within(anthropic).getByRole('row', { name: /Claude Code · Sonnet/ });
        for (const text of ['Anthropic · Organization', 'Organization default', 'Claude Code']) {
            const found = within(anthropic).getAllByText(text)[0]!;
            expect(found.closest('.pill'), text).toBeNull();
        }
        expect(within(row).getByText('Organization default').closest('.pill')).toBeNull();
    });

    it('keeps the pill on a suspended executor', async () => {
        const board = twoProviders();
        board.orgExecutors[1] = { ...board.orgExecutors[1]!, suspended: true, suspendedReason: 'Paused by an admin.' };
        stubFetch(boardHandler(board));
        renderProviderPage(PAGE);

        const anthropic = await card('Anthropic');
        const row = within(anthropic).getByRole('row', { name: /Claude Code · Opus/ });
        expect(within(row).getByText('Suspended').className).toContain('pill-warn');
    });

    it('filters by scope: Organization hides personal providers, Personal hides organization ones', async () => {
        stubFetch(boardHandler(twoProviders()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        await card('Anthropic');
        await card('My OpenAI');

        const show = screen.getByRole('radiogroup', { name: 'Show' });
        await user.click(within(show).getByRole('radio', { name: 'Personal' }));
        expect(screen.queryByRole('region', { name: cardName('Anthropic') })).toBeNull();
        expect(screen.getByRole('region', { name: cardName('My OpenAI') })).toBeTruthy();

        await user.click(within(show).getByRole('radio', { name: 'Organization' }));
        expect(screen.getByRole('region', { name: cardName('Anthropic') })).toBeTruthy();
        expect(screen.queryByRole('region', { name: cardName('My OpenAI') })).toBeNull();
        expect(within(show).getByRole('radio', { name: 'Organization' }).getAttribute('aria-checked')).toBe('true');
    });

    it('shows Show models inline from the provider’s live list', async () => {
        const board = twoProviders();
        board.connectionModels[board.providerConnections[0]!.id] = { state: 'listed', models: ['claude-sonnet-5-5'] };
        stubFetch(boardHandler(board));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');

        await menuItem(user, anthropic, 'provider Anthropic', 'Show models');
        expect(await within(anthropic).findByText('claude-sonnet-5-5')).toBeTruthy();
        await menuItem(user, anthropic, 'provider Anthropic', 'Hide models');
        expect(within(anthropic).queryByText('claude-sonnet-5-5')).toBeNull();
    });
});

describe('the default, on the executor', () => {
    it('has no default cards, one Add provider in the header and an Add executor on each card', async () => {
        const board = twoProviders();
        board.myDefaultId = board.executors[0]!.id;
        stubFetch(boardHandler(board));
        renderProviderPage(PAGE);

        await card('Anthropic');
        expect(screen.queryByRole('group', { name: 'Your default' })).toBeNull();
        expect(screen.queryByRole('group', { name: 'Organization default' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Add executor' })).toBeNull();
        expect(screen.getAllByRole('button', { name: 'Add provider' })).toHaveLength(1);
        expect(screen.queryByText(/A provider holds a key/)).toBeNull();
        expectQuietSettingsCopy();
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('writes Your default as text beside the executor, and its menu clears it', async () => {
        const board = twoProviders();
        board.myDefaultId = board.executors[0]!.id;
        const calls = stubFetch(boardHandler(board));
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        const mine = await card('My OpenAI');
        const row = within(mine).getByRole('row', { name: /GPT-5\.1/ });
        expect(within(row).getByText('Your default')).toBeTruthy();
        await menuItem(user, mine, 'executor OpenCode · GPT-5.1', 'Clear my default');
        await waitFor(() =>
            expect(
                calls.some((call) => call.method === 'DELETE' && call.url === '/api/workspace/executors/default')
            ).toBe(true)
        );
        await waitFor(() => expect(within(row).queryByText('Your default')).toBeNull());
    });

    it('says both defaults as one text when one executor is both', async () => {
        const board = twoProviders();
        board.myDefaultId = board.orgExecutors[0]!.id;
        stubFetch(boardHandler(board));
        renderProviderPage(PAGE);

        const row = within(await card('Anthropic')).getByRole('row', { name: /Claude Code · Sonnet/ });
        expect(within(row).getByText('Your default · Organization default')).toBeTruthy();
    });

    it('lets an admin make an organization executor the organization default from its menu', async () => {
        const board = twoProviders();
        const calls = stubFetch(boardHandler(board));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');

        await menuItem(user, anthropic, 'executor Claude Code · Opus', 'Make organization default');
        await waitFor(() =>
            expect(
                calls.find((call) => call.method === 'PUT' && call.url === '/api/org/executors/default')?.body
            ).toEqual({ executorId: board.orgExecutors[1]!.id })
        );
        await waitFor(() =>
            expect(
                within(within(anthropic).getByRole('row', { name: /Claude Code · Opus/ })).getByText(
                    'Organization default'
                )
            ).toBeTruthy()
        );
    });
});

describe('a member', () => {
    it('reads organization rows without Edit or management actions, and still has Make my default', async () => {
        const board = twoProviders({ role: MEMBER_ROLE });
        const calls = stubFetch(boardHandler(board));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');

        expect(within(anthropic).queryByRole('button', { name: 'Edit' })).toBeNull();
        const row = within(anthropic).getByRole('row', { name: /Claude Code · Opus/ });
        expect(within(row).queryByRole('button', { name: 'Edit' })).toBeNull();
        await user.click(within(row).getByRole('button', { name: 'Actions for executor Claude Code · Opus' }));
        const menu = await screen.findByRole('menu');
        const labels = within(menu)
            .getAllByRole('menuitem')
            .map((item) => item.textContent);
        expect(labels).toEqual(['Make my default']);

        await user.click(within(menu).getByRole('menuitem', { name: 'Make my default' }));
        await waitFor(() =>
            expect(
                calls.find((call) => call.method === 'PUT' && call.url === '/api/workspace/executors/default')?.body
            ).toEqual({ executorId: board.orgExecutors[1]!.id })
        );
        // The member's own provider stays fully manageable.
        expect(within(await card('My OpenAI')).getAllByRole('button', { name: 'Edit' })).toHaveLength(2);
    });
});

describe('the default warning', () => {
    it('says nothing while a default can run', async () => {
        stubFetch(boardHandler(twoProviders()));
        renderProviderPage(PAGE);
        await card('Anthropic');
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('says there is no default only when the workspace read confirms none', async () => {
        stubFetch(boardHandler(settingsBoard({ providerConnections: [providerConnection('Anthropic')] })));
        renderProviderPage(PAGE);
        expect((await screen.findByRole('alert')).textContent).toMatch(/^No default executor:/);
    });

    it('says why in words: suspended', async () => {
        const board = twoProviders();
        stubFetch(
            boardHandler(board, (call) => {
                if (call.url !== '/api/workspace') return;
                return {
                    executors: [],
                    orgExecutors: [],
                    defaults: { userExecutorId: null, orgExecutorId: null },
                    defaultExecutor: { scope: 'org', name: 'Claude Code · Sonnet', unusable: 'suspended' },
                };
            })
        );
        renderProviderPage(PAGE);
        expect((await screen.findByRole('alert')).textContent).toMatch(
            /is suspended: a task that names no executor is refused until you resume it/
        );
    });
});

describe('a member pinning the organization default', () => {
    it('shows it as their own pick: the text, Clear my default, and no second Make my default', async () => {
        const board = twoProviders({ role: MEMBER_ROLE });
        const sonnet = board.orgExecutors[0]!;
        stubFetch(boardHandler(board));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');

        // Before: the organization default is only the fallback.
        const row = within(anthropic).getByRole('row', { name: /Claude Code · Sonnet/ });
        expect(within(row).getByText('Organization default')).toBeTruthy();
        expect(within(row).queryByText('Your default')).toBeNull();

        await menuItem(user, anthropic, 'executor Claude Code · Sonnet', 'Make my default');
        await waitFor(() => expect(board.myDefaultId).toBe(sonnet.id));
        await waitFor(() => expect(within(row).getByText('Your default · Organization default')).toBeTruthy());
        // The only thing left for a member to do to it is clear their pick, never a second Make my default.
        await user.click(within(anthropic).getByRole('button', { name: 'Actions for executor Claude Code · Sonnet' }));
        expect(
            within(await screen.findByRole('menu'))
                .getAllByRole('menuitem')
                .map((item) => item.textContent)
        ).toEqual(['Clear my default']);
    });
});

describe('models', () => {
    it('shows each executor’s model from the poll, org rows included for a member, and the agent default where none is set', async () => {
        const board = twoProviders({ role: MEMBER_ROLE });
        board.orgExecutors[0]!.config = { model: 'claude-sonnet-5-5' };
        const calls = stubFetch(boardHandler(board));
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');
        expect(
            within(within(anthropic).getByRole('row', { name: /Sonnet/ })).getByText('claude-sonnet-5-5')
        ).toBeTruthy();
        expect(within(within(anthropic).getByRole('row', { name: /Opus/ })).getByText('Agent default')).toBeTruthy();
        // No configuration is read for them: a member cannot read an organization profile's.
        expect(calls.filter((c) => c.url === '/api/workspace/executors' || c.url === '/api/org/executors')).toEqual([]);
    });
});

describe('removing', () => {
    it('refuses to remove a default executor: "Make another executor the default first"', async () => {
        const board = twoProviders();
        const calls = stubFetch(boardHandler(board));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');

        await menuItem(user, anthropic, 'executor Claude Code · Sonnet', 'Remove');
        const dialog = await screen.findByRole('dialog');
        expect(dialog.textContent).toMatch(/Make another executor the default first/);
        expect(within(dialog).queryByRole('button', { name: /^Remove|^Delete/ })).toBeNull();
        expect(calls.filter((call) => call.method === 'DELETE')).toEqual([]);
    });

    it('asks what becomes of other members’ defaults when the board refuses to delete an organization executor', async () => {
        const board = twoProviders();
        const opus = board.orgExecutors[1]!;
        const calls = stubFetch(
            boardHandler(board, (call) => {
                if (call.method !== 'DELETE' || !call.url.startsWith(`/api/org/executors/${opus.id}`)) return;
                return call.url.includes('replaceDefaultsWith')
                    ? { status: 204 }
                    : {
                          status: 409,
                          body: { error: '2 members have it as their default.', code: 'EXECUTOR_IS_DEFAULT' },
                      };
            })
        );
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');

        await menuItem(user, anthropic, 'executor Claude Code · Opus', 'Remove');
        const dialog = await screen.findByRole('dialog');
        await user.click(within(dialog).getByRole('button', { name: 'Delete profile' }));
        expect((await within(dialog).findByRole('alert')).textContent).toMatch(/2 members/);
        const confirm = within(dialog).getByRole('button', { name: 'Delete profile' }) as HTMLButtonElement;
        expect(confirm.disabled).toBe(true);

        await user.click(within(dialog).getByRole('button', { name: /^What happens to those defaults/ }));
        await user.click(await screen.findByRole('option', { name: 'Replace with Claude Code · Sonnet' }));
        await user.click(within(dialog).getByRole('button', { name: 'Delete profile' }));
        await waitFor(() =>
            expect(calls.some((call) => call.url.includes(`replaceDefaultsWith=${board.orgExecutors[0]!.id}`))).toBe(
                true
            )
        );
    });

    it('shows the server’s refusal when an executor the member cannot see keeps the provider in use', async () => {
        const board = twoProviders();
        const hidden = providerConnection('Hidden use', { provider: 'openrouter', scope: 'org' });
        board.providerConnections.push(hidden);
        stubFetch(
            boardHandler(board, (call) =>
                call.method === 'DELETE' && call.url === `/api/provider-connections/${hidden.id}`
                    ? {
                          status: 409,
                          body: {
                              error: 'Executors still use this connection',
                              code: 'PROVIDER_CONNECTION_IN_USE',
                              executors: [],
                              otherReferences: true,
                          },
                      }
                    : undefined
            )
        );
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const spare = await card('Hidden use');

        await menuItem(user, spare, 'provider Hidden use', 'Remove');
        const dialog = await screen.findByRole('dialog');
        await user.click(within(dialog).getByRole('button', { name: 'Remove provider' }));
        expect((await within(dialog).findByRole('alert')).textContent).toMatch(
            /“Hidden use” is still used\. Move or remove those executors first\. Executors you cannot see also use it/
        );
        expect(board.providerConnections).toContain(hidden);
    });

    it('removes a provider with no executors after a confirmation', async () => {
        const board = twoProviders();
        const empty = providerConnection('Spare', { provider: 'openrouter', scope: 'org' });
        board.providerConnections.push(empty);
        const calls = stubFetch(boardHandler(board));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const spare = await card('Spare');

        await menuItem(user, spare, 'provider Spare', 'Remove');
        const dialog = await screen.findByRole('dialog');
        await user.click(within(dialog).getByRole('button', { name: 'Remove provider' }));
        await waitFor(() => expect(screen.queryByRole('region', { name: cardName('Spare') })).toBeNull());
        expect(calls.filter((call) => call.method === 'DELETE').map((call) => call.url)).toEqual([
            `/api/provider-connections/${empty.id}`,
        ]);
    });

    it('names which executors a provider that still has some would move, and deletes nothing yet', async () => {
        const board = twoProviders();
        const calls = stubFetch(boardHandler(board));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');

        await menuItem(user, anthropic, 'provider Anthropic', 'Remove');
        const dialog = await screen.findByRole('dialog');
        expect(dialog.textContent).toMatch(/Claude Code · Sonnet/);
        expect(dialog.textContent).toMatch(/Claude Code · Opus/);
        expect(within(dialog).queryByRole('button', { name: 'Remove provider' })).toBeNull();
        expect(calls.filter((call) => call.method === 'DELETE')).toEqual([]);
    });
});

describe('reads that are not answers', () => {
    it('says a failed provider read is an error with Retry, never "No providers yet"', async () => {
        const board = settingsBoard();
        let failing = true;
        stubFetch(
            boardHandler(board, (call) =>
                failing && call.url === '/api/provider-connections'
                    ? { status: 503, body: { error: 'The board is unavailable' } }
                    : undefined
            )
        );
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        await screen.findByText(/unavailable/i);
        expect(screen.queryByText('No providers yet')).toBeNull();
        failing = false;
        await user.click(screen.getByRole('button', { name: 'Retry' }));
        expect(await screen.findByText('No providers yet')).toBeTruthy();
    });

    it('shows the empty state only for two confirmed empty lists, with Add provider', async () => {
        stubFetch(boardHandler(settingsBoard()));
        renderProviderPage(PAGE);
        expect(await screen.findByText('No providers yet')).toBeTruthy();
        expect(screen.getAllByRole('button', { name: 'Add provider' }).length).toBeGreaterThan(0);
    });

    it('lists an executor without a connection under "Needs a provider" with the reason it was suspended', async () => {
        const stray = {
            ...personalExecutor('Stray'),
            providerConnectionId: null,
            suspended: true,
            suspendedReason: 'Its provider could not be chosen.',
        };
        stubFetch(boardHandler(settingsBoard({ executors: [stray] })));
        renderProviderPage(PAGE);
        const group = await screen.findByRole('region', { name: 'Needs a provider' });
        expect(within(group).getByText(/Its provider could not be chosen/)).toBeTruthy();
        expect(screen.queryByText('No providers yet')).toBeNull();
    });
});

describe('the admin’s view', () => {
    it('shows Edit on organization rows', async () => {
        stubFetch(boardHandler(twoProviders({ role: ADMIN_ROLE })));
        renderProviderPage(PAGE);
        const anthropic = await card('Anthropic');
        expect(
            within(within(anthropic).getByRole('row', { name: /Claude Code · Opus/ })).getByRole('button', {
                name: 'Edit',
            })
        ).toBeTruthy();
    });
});
