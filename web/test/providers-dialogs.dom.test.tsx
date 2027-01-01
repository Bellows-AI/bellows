import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { type FetchCall, type FetchHandler, stubFetch } from './dom.js';
import { renderProviderPage } from './provider-pages.js';
import { boardHandler, orgExecutor, personalExecutor, providerConnection, settingsBoard } from './settings-board.js';
import { PROVIDER_META } from '../src/providers/providers.js';
import { currentStep, next } from './wizard-steps.js';

/**
 * The providers page's dialogs over the stateful board stub: Add provider (the onboarding parts, setup command), Add and
 * Edit executor (provider, scope, the shared executor card, Advanced JSON as stored), Edit provider and Replace key. The
 * list and card are `providers-page.dom.test.tsx`'s.
 */

const PAGE = '/settings/providers';
const SETUP_URL = '/api/provider-connections/setup';
const VERIFY_URL = '/api/provider-connections/verify';
const MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5'];

/** The board plus the two routes the stub does not model: the key check and the setup command. */
const withProviderRoutes =
    (extra: FetchHandler = () => undefined): FetchHandler =>
    (call) => {
        if (call.url === VERIFY_URL) return { ok: true, models: MODELS };
        if (call.method === 'POST' && call.url === SETUP_URL) {
            return {
                scope: 'org',
                executorId: 'e1',
                executorName: 'x',
                connectionId: 'c1',
                connectionName: 'x',
                replayed: false,
            };
        }
        return extra(call);
    };

function fixtures() {
    const anthropic = providerConnection('Anthropic', { provider: 'anthropic', scope: 'org' });
    const mine = providerConnection('My OpenAI', { provider: 'openai', scope: 'personal' });
    const sonnet = {
        ...orgExecutor('Claude Code · Sonnet'),
        providerConnectionId: anthropic.id,
        runnerClass: 'builds',
        gateFixRounds: 5,
        description: 'Good for reviews',
        config: { model: 'claude-sonnet-5-5', permissions: { allow: ['Bash(npm test:*)'] } },
    };
    const gpt = {
        ...personalExecutor('OpenCode · GPT-5.1', { model: 'openai/gpt-5.1' }),
        type: 'opencode',
        providerConnectionId: mine.id,
        gateFixRounds: 7,
    };
    return settingsBoard({ providerConnections: [anthropic, mine], orgExecutors: [sonnet], executors: [gpt] });
}

/** A provider card by its provider's name: its region is named "<name> (<scope>) provider". */
const cardName = (name: string) => new RegExp(`^${name} \\((organization|personal)\\) provider$`);
const card = (name: string) => screen.findByRole('region', { name: cardName(name) });
const calls = (log: FetchCall[], method: string, url: string) =>
    log.filter((call) => call.method === method && call.url === url);

async function openRowEdit(user: ReturnType<typeof userEvent.setup>, region: string, row: RegExp) {
    const scope = await card(region);
    await user.click(within(within(scope).getByRole('row', { name: row })).getByRole('button', { name: 'Edit' }));
    return screen.findByRole('dialog');
}

describe('Add provider', () => {
    it('saves the connection and its executor in one setup command, naming both and making it the default', async () => {
        const board = settingsBoard();
        const log = stubFetch(boardHandler(board, withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        await user.click((await screen.findAllByRole('button', { name: 'Add provider' }))[0]!);
        const dialog = await screen.findByRole('dialog', { name: 'Add provider' });
        await next(user, dialog);
        fireEvent.change(within(dialog).getByLabelText('API key'), { target: { value: 'sk-ant-api03-good' } });
        await waitFor(() =>
            expect(within(dialog).getByRole('status', { name: 'Key check' }).textContent).toContain('✓')
        );
        await next(user, dialog);
        await user.click(within(dialog).getByRole('button', { name: 'Create' }));

        await waitFor(() => expect(calls(log, 'POST', SETUP_URL)).toHaveLength(1));
        expect(calls(log, 'POST', SETUP_URL)[0]?.body).toMatchObject({
            scope: 'org',
            connection: { intent: 'create', provider: 'anthropic', name: 'Anthropic' },
            executor: { name: 'Claude Code · Sonnet', agentType: 'claude-code', model: 'claude-sonnet-5-5' },
            makeDefault: true,
        });
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(screen.getByRole('status').textContent).toMatch(/Added “Anthropic” and Claude Code · Sonnet/);
    });

    it('creates only the connection when the executor is unticked', async () => {
        const board = fixtures();
        const log = stubFetch(boardHandler(board, withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        await user.click((await screen.findAllByRole('button', { name: 'Add provider' }))[0]!);
        const dialog = await screen.findByRole('dialog', { name: 'Add provider' });
        await next(user, dialog);
        fireEvent.change(within(dialog).getByLabelText('API key'), { target: { value: 'sk-ant-api03-good' } });
        await waitFor(() =>
            expect(within(dialog).getByRole('status', { name: 'Key check' }).textContent).toContain('✓')
        );
        fireEvent.change(within(dialog).getByLabelText('Connection name'), { target: { value: 'Second Anthropic' } });
        await next(user, dialog);
        await user.click(within(dialog).getByRole('checkbox', { name: 'Also create an executor on it' }));
        await user.click(within(dialog).getByRole('button', { name: 'Create connection' }));

        await waitFor(() => expect(calls(log, 'POST', '/api/provider-connections')).toHaveLength(1));
        expect(calls(log, 'POST', '/api/provider-connections')[0]?.body).toEqual({
            scope: 'org',
            provider: 'anthropic',
            name: 'Second Anthropic',
            key: 'sk-ant-api03-good',
        });
        expect(calls(log, 'POST', SETUP_URL)).toEqual([]);
        expect(await card('Second Anthropic')).toBeTruthy();
    });
});

describe('Add provider wizard', () => {
    /** Opens the Add provider dialog over the settings board, on the wizard's first step. */
    async function openWizard(user: ReturnType<typeof userEvent.setup>) {
        stubFetch(boardHandler(settingsBoard(), withProviderRoutes()));
        renderProviderPage(PAGE);
        await user.click((await screen.findAllByRole('button', { name: 'Add provider' }))[0]!);
        return screen.findByRole('dialog', { name: 'Add provider' });
    }

    it('walks Provider, Connection, Executor with Next waiting on the step reason', async () => {
        const user = userEvent.setup();
        const dialog = await openWizard(user);
        const steps = within(screen.getByRole('list', { name: 'Provider setup steps' })).getAllByRole('listitem');
        expect(steps.map((li) => li.textContent)).toEqual(['1Provider', '2Connection', '3Executor']);
        expect(currentStep()).toBe('1Provider');
        expect(within(dialog).queryByRole('button', { name: 'Back' })).toBeNull();
        expect(within(dialog).queryByLabelText('API key')).toBeNull();

        await next(user, dialog);
        expect(currentStep()).toBe('2Connection');
        expect(within(dialog).getByRole('button', { name: 'Change provider' })).toBeTruthy();
        expect(within(dialog).getByText(PROVIDER_META.anthropic.sub)).toBeTruthy();
        expect(within(dialog).getByRole('button', { name: 'Next' }).getAttribute('aria-disabled')).toBe('true');
        expect(within(dialog).getByText('Paste a key to continue.')).toBeTruthy();
    });

    it('Change provider and a completed step return to it, keeping the choices', async () => {
        const user = userEvent.setup();
        const dialog = await openWizard(user);
        await next(user, dialog);
        await user.click(within(dialog).getByRole('button', { name: 'Change provider' }));
        expect(currentStep()).toBe('1Provider');
        expect((within(dialog).getByRole('radio', { name: /^Anthropic/ }) as HTMLInputElement).checked).toBe(true);

        await user.click(within(dialog).getByRole('radio', { name: /^OpenRouter/ }));
        await next(user, dialog);
        await user.click(
            within(screen.getByRole('list', { name: 'Provider setup steps' })).getByRole('button', { name: /Provider/ })
        );
        expect((within(dialog).getByRole('radio', { name: /^OpenRouter/ }) as HTMLInputElement).checked).toBe(true);
    });

    it('a pasted key on the Connection step renames the strip to the provider it names', async () => {
        const user = userEvent.setup();
        const dialog = await openWizard(user);
        await next(user, dialog);
        fireEvent.change(within(dialog).getByLabelText('API key'), { target: { value: 'sk-or-v1-test' } });
        expect(
            within(dialog).getByRole('button', { name: 'Change provider' }).closest('.wizard-choice')?.textContent
        ).toContain('OpenRouter');
    });
});

describe('Edit executor', () => {
    it('sends an organization executor’s runner class, gate repair and other configuration back unchanged', async () => {
        const board = fixtures();
        const log = stubFetch(boardHandler(board, withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        const dialog = await openRowEdit(user, 'Anthropic', /Claude Code · Sonnet/);
        const name = await within(dialog).findByLabelText('Executor name');
        await user.clear(name);
        await user.type(name, 'Claude Code · Renamed');
        await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));

        const id = board.orgExecutors[0]!.id;
        await waitFor(() => expect(calls(log, 'PUT', `/api/org/executors/${id}`)).toHaveLength(1));
        expect(calls(log, 'PUT', `/api/org/executors/${id}`)[0]?.body).toEqual({
            name: 'Claude Code · Renamed',
            type: 'claude-code',
            config: { model: 'claude-sonnet-5-5', permissions: { allow: ['Bash(npm test:*)'] } },
            gateFixRounds: 5,
            description: 'Good for reviews',
            runnerClass: 'builds',
            providerConnectionId: board.providerConnections[0]!.id,
        });
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });

    it('saves the description written in the dialog', async () => {
        const board = fixtures();
        const log = stubFetch(boardHandler(board, withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        const dialog = await openRowEdit(user, 'Anthropic', /Claude Code · Sonnet/);
        const description = await within(dialog).findByLabelText('Description');
        expect((description as HTMLInputElement).value).toBe('Good for reviews');
        await user.clear(description);
        await user.type(description, 'Fast and cheap');
        await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));

        const id = board.orgExecutors[0]!.id;
        await waitFor(() => expect(calls(log, 'PUT', `/api/org/executors/${id}`)).toHaveLength(1));
        expect(calls(log, 'PUT', `/api/org/executors/${id}`)[0]?.body).toEqual({
            name: 'Claude Code · Sonnet',
            type: 'claude-code',
            config: { model: 'claude-sonnet-5-5', permissions: { allow: ['Bash(npm test:*)'] } },
            gateFixRounds: 5,
            description: 'Fast and cheap',
            runnerClass: 'builds',
            providerConnectionId: board.providerConnections[0]!.id,
        });
    });

    it('sends a personal executor through the whole-list PUT with its own gate repair and connection', async () => {
        const board = fixtures();
        const log = stubFetch(boardHandler(board, withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        const dialog = await openRowEdit(user, 'My OpenAI', /OpenCode · GPT-5\.1/);
        // Advanced shows the stored configuration as JSON; the member adds a key of their own.
        await user.click(within(dialog).getByText('Advanced'));
        const json = within(dialog).getByLabelText('Configuration JSON');
        fireEvent.change(json, {
            target: { value: JSON.stringify({ model: 'openai/gpt-5.1', permission: { bash: 'ask' } }) },
        });
        await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));

        await waitFor(() => expect(calls(log, 'PUT', '/api/workspace/executors')).toHaveLength(1));
        const { executors } = calls(log, 'PUT', '/api/workspace/executors')[0]!.body as {
            executors: Record<string, unknown>[];
        };
        expect(executors).toHaveLength(1);
        expect(executors[0]).toMatchObject({
            id: board.executors[0]!.id,
            name: 'OpenCode · GPT-5.1',
            type: 'opencode',
            gateFixRounds: 7,
            providerConnectionId: board.providerConnections[1]!.id,
            config: { model: 'openai/gpt-5.1', permission: { bash: 'ask' } },
        });
    });

    it('blocks Save with the reason while the configuration is not valid JSON', async () => {
        stubFetch(boardHandler(fixtures(), withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        const dialog = await openRowEdit(user, 'My OpenAI', /OpenCode · GPT-5\.1/);
        await user.click(within(dialog).getByText('Advanced'));
        fireEvent.change(within(dialog).getByLabelText('Configuration JSON'), { target: { value: '{ "model": ' } });
        const save = within(dialog).getByRole('button', { name: 'Save changes' }) as HTMLButtonElement;
        expect(save.disabled).toBe(true);
        expect(within(dialog).getByText('Fix the JSON in Advanced to save.')).toBeTruthy();
    });

    it('says a failed executor read is an error with Retry, and offers no form over a list it did not read', async () => {
        let failing = true;
        stubFetch(
            boardHandler(
                fixtures(),
                withProviderRoutes((call) =>
                    failing && call.url === '/api/workspace/executors'
                        ? { status: 503, body: { error: 'The board is unavailable' } }
                        : undefined
                )
            )
        );
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        const scope = await card('Anthropic');
        await user.click(within(scope).getByRole('button', { name: 'Add executor on Anthropic' }));
        const dialog = await screen.findByRole('dialog');
        expect((await within(dialog).findByRole('alert')).textContent).toMatch(/unavailable/);
        expect(within(dialog).queryByLabelText('Executor name')).toBeNull();
        failing = false;
        await user.click(within(dialog).getByRole('button', { name: 'Retry' }));
        expect(await within(dialog).findByLabelText('Executor name')).toBeTruthy();
    });
});

describe('Add executor', () => {
    it('opens on the provider it came from and saves an organization executor on it', async () => {
        const board = fixtures();
        const log = stubFetch(boardHandler(board, withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        await user.click(within(await card('Anthropic')).getByRole('button', { name: 'Add executor on Anthropic' }));
        const dialog = await screen.findByRole('dialog', { name: 'Add executor' });
        expect(within(dialog).getByRole('button', { name: /^Provider: Anthropic/ })).toBeTruthy();
        // Opened from an organization provider, an admin adds an organization executor.
        expect((within(dialog).getByRole('radio', { name: /^Everyone in/ }) as HTMLInputElement).checked).toBe(true);
        const name = await within(dialog).findByLabelText('Executor name');
        // The generated name is the existing executor's: refused until the member picks another.
        await waitFor(() => expect((name as HTMLInputElement).value).toBe('Claude Code · Sonnet'));
        expect((within(dialog).getByRole('button', { name: 'Add executor' }) as HTMLButtonElement).disabled).toBe(true);
        await user.clear(name);
        await user.type(name, 'Claude Code · Second');
        await user.click(within(dialog).getByRole('button', { name: 'Add executor' }));

        await waitFor(() => expect(calls(log, 'POST', '/api/org/executors')).toHaveLength(1));
        expect(calls(log, 'POST', '/api/org/executors')[0]?.body).toMatchObject({
            name: 'Claude Code · Second',
            type: 'claude-code',
            config: { model: 'claude-sonnet-5-5' },
            gateFixRounds: 3,
            runnerClass: null,
            providerConnectionId: board.providerConnections[0]!.id,
        });
    });

    it('lists a member only the scope they may add, and refuses a name already in use', async () => {
        const board = fixtures();
        board.role = 'member';
        stubFetch(boardHandler(board, withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        await user.click(within(await card('My OpenAI')).getByRole('button', { name: 'Add executor on My OpenAI' }));
        const dialog = await screen.findByRole('dialog', { name: 'Add executor' });
        expect(within(dialog).queryByRole('radio', { name: /^Everyone in/ })).toBeNull();
        const name = await within(dialog).findByLabelText('Executor name');
        await user.clear(name);
        await user.type(name, 'OpenCode · GPT-5.1');
        expect(within(dialog).getAllByText(/already exists/).length).toBeGreaterThan(0);
        expect((within(dialog).getByRole('button', { name: 'Add executor' }) as HTMLButtonElement).disabled).toBe(true);
    });
});

describe('Add provider: Make it the default', () => {
    /** An admin whose only executor is a personal one, set as their own default: the organization has none. */
    function adminWithPersonalDefault() {
        const board = fixtures();
        board.orgExecutors = [];
        board.myDefaultId = board.executors[0]!.id;
        return board;
    }

    async function openAdd(user: ReturnType<typeof userEvent.setup>) {
        await user.click((await screen.findAllByRole('button', { name: 'Add provider' }))[0]!);
        const dialog = await screen.findByRole('dialog', { name: 'Add provider' });
        await next(user, dialog);
        fireEvent.change(within(dialog).getByLabelText('API key'), { target: { value: 'sk-ant-api03-good' } });
        await waitFor(() =>
            expect(within(dialog).getByRole('status', { name: 'Key check' }).textContent).toContain('✓')
        );
        await next(user, dialog);
        return dialog;
    }

    it('forces the first organization executor to be the organization default, though the admin has a personal default', async () => {
        const log = stubFetch(boardHandler(adminWithPersonalDefault(), withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        const dialog = await openAdd(user);
        const box = within(dialog).getByRole('checkbox', {
            name: /^Make it the organization default/,
        }) as HTMLInputElement;
        expect(box.checked).toBe(true);
        expect(box.disabled).toBe(true);
        expect(box.closest('label')?.textContent).toBe(
            'Make it the organization default (the organization has none yet)'
        );
        await user.click(within(dialog).getByRole('button', { name: 'Create' }));

        await waitFor(() => expect(calls(log, 'POST', SETUP_URL)).toHaveLength(1));
        expect(calls(log, 'POST', SETUP_URL)[0]?.body).toMatchObject({ scope: 'org', makeDefault: true });
    });

    it('follows the scope radio: the personal box is free for a member with an executor, the organization one is forced', async () => {
        const board = adminWithPersonalDefault();
        stubFetch(boardHandler(board, withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        const dialog = await openAdd(user);
        await user.click(within(dialog).getByRole('button', { name: 'Back' }));
        await user.click(within(dialog).getByRole('radio', { name: 'Only me' }));
        await next(user, dialog);
        const mine = within(dialog).getByRole('checkbox', { name: 'Make it my default' }) as HTMLInputElement;
        expect(mine.checked).toBe(false);
        expect(mine.disabled).toBe(false);
        await user.click(within(dialog).getByRole('button', { name: 'Back' }));
        await user.click(within(dialog).getByRole('radio', { name: /^Everyone in/ }));
        await next(user, dialog);
        expect(
            (within(dialog).getByRole('checkbox', { name: /^Make it the organization default/ }) as HTMLInputElement)
                .checked
        ).toBe(true);
    });

    it('forces a member’s first personal executor and says they have none yet', async () => {
        const board = settingsBoard({ role: 'member' });
        stubFetch(boardHandler(board, withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const dialog = await openAdd(user);
        const first = within(dialog).getByRole('checkbox', { name: /^Make it my default/ }) as HTMLInputElement;
        expect([first.checked, first.disabled]).toEqual([true, true]);
        expect(first.closest('label')?.textContent).toBe('Make it my default (you have none yet)');
    });

    it('leaves the personal box free for a member who pinned an organization executor as their own default', async () => {
        const board = fixtures();
        board.role = 'member';
        board.executors = [];
        board.myDefaultId = board.orgExecutors[0]!.id;
        stubFetch(boardHandler(board, withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const dialog = await openAdd(user);
        const box = within(dialog).getByRole('checkbox', { name: 'Make it my default' }) as HTMLInputElement;
        expect([box.checked, box.disabled]).toEqual([false, false]);
    });

    it('leaves the organization box free when the organization already has a configured default, suspended or not', async () => {
        const board = fixtures();
        board.executors = [];
        board.orgExecutors[0]!.suspended = true;
        board.orgDefaultId = board.orgExecutors[0]!.id;
        stubFetch(boardHandler(board, withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);
        const dialog = await openAdd(user);
        const box = within(dialog).getByRole('checkbox', {
            name: 'Make it the organization default',
        }) as HTMLInputElement;
        expect([box.checked, box.disabled]).toEqual([false, false]);
    });
});

describe('Edit provider', () => {
    it('renames a provider and changes its endpoint, sending only what changed and never a key', async () => {
        const board = fixtures();
        const log = stubFetch(boardHandler(board, withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        const scope = await card('Anthropic');
        await user.click(within(scope).getAllByRole('button', { name: 'Edit' })[0]!);
        const dialog = await screen.findByRole('dialog');
        expect((within(dialog).getByLabelText('Key') as HTMLInputElement).value).toBe('Key stored');
        const name = within(dialog).getByLabelText('Name');
        await user.clear(name);
        await user.type(name, 'Team Anthropic');
        fireEvent.change(within(dialog).getByLabelText('Base URL (optional)'), {
            target: { value: 'https://proxy.example/v1' },
        });
        await user.click(within(dialog).getByRole('button', { name: 'Save' }));

        const id = board.providerConnections[0]!.id;
        await waitFor(() => expect(calls(log, 'PUT', `/api/provider-connections/${id}`)).toHaveLength(1));
        expect(calls(log, 'PUT', `/api/provider-connections/${id}`)[0]?.body).toEqual({
            name: 'Team Anthropic',
            baseUrl: 'https://proxy.example/v1',
        });
        expect(await card('Team Anthropic')).toBeTruthy();
    });

    it('replaces the key from the menu, checking the new key first', async () => {
        const board = fixtures();
        const log = stubFetch(boardHandler(board, withProviderRoutes()));
        const user = userEvent.setup();
        renderProviderPage(PAGE);

        const scope = await card('Anthropic');
        await user.click(within(scope).getByRole('button', { name: 'Actions for provider Anthropic' }));
        await user.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Replace key' }));
        const dialog = await screen.findByRole('dialog', { name: 'Replace key' });
        const save = within(dialog).getByRole('button', { name: 'Replace key' }) as HTMLButtonElement;
        expect(save.disabled).toBe(true);
        fireEvent.change(within(dialog).getByLabelText('API key'), { target: { value: 'sk-ant-api03-new' } });
        await waitFor(() => expect(save.disabled).toBe(false));
        await user.click(save);

        const id = board.providerConnections[0]!.id;
        await waitFor(() => expect(calls(log, 'PUT', `/api/provider-connections/${id}`)).toHaveLength(1));
        expect(calls(log, 'PUT', `/api/provider-connections/${id}`)[0]?.body).toEqual({ key: 'sk-ant-api03-new' });
    });
});
