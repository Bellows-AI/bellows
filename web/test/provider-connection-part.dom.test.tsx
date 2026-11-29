import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderProviderPage } from './provider-pages.js';
import { board, orgDefault, setupCalls, verifyCalls } from './provider-fixtures.js';
import { pressNext } from './wizard-steps.js';

/**
 * The provider connection part of the Connect a provider step: which cards a deployment offers, how a pasted key moves
 * the choice, the live key check, and who the connection is for — against a mocked board.
 */

afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState(null, '', '/');
});

const mount = () => renderProviderPage('/onboarding/provider?returnTo=%2F');
/** The API key field, moving to the Connection step first when it is not shown yet. */
const keyInput = async () => {
    const shown = screen.queryByLabelText('API key');
    if (shown) return shown;
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    return screen.findByLabelText('API key');
};
const status = () => screen.getByRole('status', { name: 'Key check' });
const card = () => screen.getByRole('group', { name: 'Default executor' });
const primary = () => screen.getByRole('button', { name: 'Create and continue' });
const nextButton = () => screen.getByRole('button', { name: 'Next' });
const settle = (ms = 400) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

describe('provider cards', () => {
    it('offers the subscription card self-hosted, and to a cloud org the operator allows', async () => {
        board({ session: { deploymentMode: 'cloud', subscriptionToken: true } });
        mount();
        expect(await screen.findByRole('radio', { name: /^Claude subscription/ })).toBeTruthy();
    });

    it('never offers the subscription card to a cloud org that is not allowed one', async () => {
        board({ session: { deploymentMode: 'cloud', subscriptionToken: false } });
        mount();
        await screen.findByRole('radiogroup', { name: 'Provider' });
        expect(screen.queryByRole('radio', { name: /^Claude subscription/ })).toBeNull();
    });

    it('a pasted OpenRouter key selects OpenRouter and OpenCode, with Claude Code still offered and Anthropic-only', async () => {
        const user = userEvent.setup();
        board({ verify: () => ({ ok: true, models: ['anthropic/claude-sonnet-5.5', 'openai/gpt-5.1'] }) });
        mount();
        fireEvent.change(await keyInput(), { target: { value: 'sk-or-v1-abc' } });
        await user.click(screen.getByRole('button', { name: 'Back' }));
        expect((screen.getByRole('radio', { name: /^OpenRouter/ }) as HTMLInputElement).checked).toBe(true);
        pressNext();
        await waitFor(() => expect(status().textContent).toContain('✓'));
        pressNext();
        const agent = within(card()).getByRole('button', { name: 'Agent: OpenCode' });
        await user.click(agent);
        expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['OpenCode', 'Claude Code']);
        await user.click(screen.getByRole('option', { name: 'Claude Code' }));
        await user.click(within(card()).getByRole('button', { name: /^Default model: / }));
        expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['anthropic/claude-sonnet-5.5']);
    });

    it('locks OpenAI to OpenCode with the Codex note, and a subscription to Claude Code', async () => {
        const user = userEvent.setup();
        board();
        mount();
        await user.click(await screen.findByRole('radio', { name: /^OpenAI(?!-compatible)/ }));
        fireEvent.change(await keyInput(), { target: { value: 'sk-x' } });
        await waitFor(() => expect(status().textContent).toContain('✓'));
        pressNext();
        expect(within(card()).getByRole('button', { name: 'Agent: OpenCode' }).hasAttribute('disabled')).toBe(true);
        expect(within(card()).getByText(/OpenAI keys run on OpenCode/).textContent).toContain('Codex');
        await user.click(screen.getByRole('button', { name: 'Back' }));
        await user.click(screen.getByRole('button', { name: 'Back' }));
        await user.click(screen.getByRole('radio', { name: /^Claude subscription/ }));
        pressNext();
        expect(screen.getByLabelText('Setup token')).toBeTruthy();
        fireEvent.change(screen.getByLabelText('Setup token'), { target: { value: 'sk-ant-oat01-abc' } });
        await waitFor(() => expect(status().textContent).toContain('✓'));
        pressNext();
        expect(within(card()).getByRole('button', { name: 'Agent: Claude Code' }).hasAttribute('disabled')).toBe(true);
    });

    it('LiteLLM asks for the proxy URL with its help, and hides the Advanced base URL', async () => {
        const user = userEvent.setup();
        board();
        mount();
        await screen.findByRole('radiogroup', { name: 'Provider' });
        await keyInput();
        expect(screen.getByLabelText(/^Base URL/)).toBeTruthy();
        await user.click(screen.getByRole('button', { name: 'Back' }));
        fireEvent.click(screen.getByRole('radio', { name: /^LiteLLM/ }));
        pressNext();
        const proxy = screen.getByLabelText('Proxy URL');
        expect(document.getElementById(proxy.getAttribute('aria-describedby') ?? '')?.textContent).toContain(
            '/v1/models'
        );
        expect(screen.queryByLabelText(/^Base URL/)).toBeNull();
        fireEvent.change(screen.getByLabelText('Virtual key'), { target: { value: 'sk-virtual' } });
        expect(screen.getByText('Enter the proxy URL to continue.')).toBeTruthy();
    });

    it('sends the Advanced base URL of a hosted provider with the connection', async () => {
        const user = userEvent.setup();
        const calls = board();
        mount();
        await keyInput();
        await user.click(await screen.findByText('Advanced'));
        fireEvent.change(screen.getByLabelText(/^Base URL/), { target: { value: 'https://gateway.example.test' } });
        fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-ant-api03-gw' } });
        await waitFor(() => expect(status().textContent).toContain('✓'));
        pressNext();
        await user.click(primary());
        await waitFor(() => expect(setupCalls(calls)).toHaveLength(1));
        expect(setupCalls(calls)[0]?.body).toMatchObject({
            connection: { provider: 'anthropic', baseUrl: 'https://gateway.example.test' },
        });
    });

    it('a subscription token in a cloud org not allowed one is refused in the check line, with no call', async () => {
        const calls = board({ session: { deploymentMode: 'cloud', subscriptionToken: false } });
        mount();
        fireEvent.change(await keyInput(), { target: { value: 'sk-ant-oat01-abc' } });
        await waitFor(() => expect(status().textContent).toContain('This deployment accepts API keys only'));
        expect(verifyCalls(calls)).toHaveLength(0);
        expect(nextButton().getAttribute('aria-disabled')).toBe('true');
    });

    it('a subscription token in a cloud org that is allowed one picks the subscription card, refused nowhere', async () => {
        const user = userEvent.setup();
        board({ session: { deploymentMode: 'cloud', subscriptionToken: true } });
        mount();
        fireEvent.change(await keyInput(), { target: { value: 'sk-ant-oat01-abc' } });
        await settle();
        expect(status().textContent).not.toContain('This deployment accepts API keys only');
        await user.click(screen.getByRole('button', { name: 'Back' }));
        expect((screen.getByRole('radio', { name: /^Claude subscription/ }) as HTMLInputElement).checked).toBe(true);
    });
});

describe('the live key check', () => {
    it('debounces 350 ms into one call, then shows ✓ and the models it returned', async () => {
        vi.useFakeTimers();
        const calls = board();
        mount();
        await act(() => vi.advanceTimersByTimeAsync(10));
        pressNext();
        const key = screen.getByLabelText('API key');
        fireEvent.change(key, { target: { value: 'sk-ant-api03-a' } });
        await act(() => vi.advanceTimersByTimeAsync(200));
        fireEvent.change(key, { target: { value: 'sk-ant-api03-ab' } });
        await act(() => vi.advanceTimersByTimeAsync(349));
        expect(verifyCalls(calls)).toHaveLength(0);
        await act(() => vi.advanceTimersByTimeAsync(1));
        await act(() => vi.advanceTimersByTimeAsync(10));
        expect(verifyCalls(calls)).toHaveLength(1);
        expect(verifyCalls(calls)[0]?.body).toEqual({ provider: 'anthropic', key: 'sk-ant-api03-ab' });
        expect(status().textContent).toContain('✓ Key works · 2 models available');
        pressNext();
        expect(primary().getAttribute('aria-disabled')).toBeNull();
    });

    it('NO_CREDIT is ▲ and still allows the setup; a refused key is ✕ with the server sentence and blocks it', async () => {
        const user = userEvent.setup();
        board({
            verify: (call) =>
                (call.body as { key: string }).key.includes('poor')
                    ? { ok: false, code: 'NO_CREDIT', message: 'The account has no credit left' }
                    : { ok: false, code: 'INVALID_KEY', message: 'OpenRouter refused this key' },
        });
        mount();
        fireEvent.change(await keyInput(), { target: { value: 'sk-or-v1-poor' } });
        await waitFor(() => expect(status().textContent).toContain('▲ '));
        expect(status().textContent).toContain('The account has no credit left');
        pressNext();
        expect(card().getAttribute('aria-disabled')).toBeNull();
        expect(primary().getAttribute('aria-disabled')).toBeNull();

        await user.click(screen.getByRole('button', { name: 'Back' }));
        fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-or-v1-revoked' } });
        await waitFor(() => expect(status().textContent).toContain('✕ OpenRouter refused this key'));
        expect(nextButton().getAttribute('aria-disabled')).toBe('true');
        expect(document.getElementById(nextButton().getAttribute('aria-describedby') ?? '')?.textContent).toBe(
            'Fix the key to continue.'
        );
    });

    it('drops an answer for a key that changed while it was in flight', async () => {
        let release: (value: unknown) => void = () => undefined;
        const first = new Promise((resolve) => {
            release = resolve;
        });
        board({
            verify: (call) =>
                (call.body as { key: string }).key.endsWith('old')
                    ? first
                    : { ok: false, code: 'INVALID_KEY', message: 'Anthropic refused this key' },
        });
        mount();
        fireEvent.change(await keyInput(), { target: { value: 'sk-ant-api03-old' } });
        await settle();
        fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-ant-api03-new' } });
        await waitFor(() => expect(status().textContent).toContain('✕ Anthropic refused this key'));
        release({ ok: true, models: ['claude-stale'] });
        await settle(30);
        expect(status().textContent).toContain('✕ Anthropic refused this key');
    });
});

describe('who the connection is for', () => {
    it('a member gets only "Only me" with the note, and the setup is personal', async () => {
        const user = userEvent.setup();
        const calls = board({ session: { role: 'member' } });
        mount();
        await keyInput();
        expect(screen.queryByRole('radio', { name: /^Everyone in/ })).toBeNull();
        expect(screen.getByText(/Only an admin can add a key for everyone in Bellows AI/)).toBeTruthy();
        expect(screen.getByText(/Saved as your personal connection/).textContent).toContain(
            'Nobody — admins included — can read the key back'
        );
        fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-ant-api03-mine' } });
        await waitFor(() => expect(status().textContent).toContain('✓'));
        pressNext();
        expect(within(card()).getByText('Personal')).toBeTruthy();
        await user.click(primary());
        await waitFor(() => expect(setupCalls(calls)).toHaveLength(1));
        expect(setupCalls(calls)[0]?.body).toMatchObject({ scope: 'personal' });
    });

    it('an admin chooses, the organization by default, and the card follows the choice', async () => {
        const user = userEvent.setup();
        board();
        mount();
        await keyInput();
        expect(((await screen.findByRole('radio', { name: /^Everyone in/ })) as HTMLInputElement).checked).toBe(true);
        fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-ant-api03-ok' } });
        await waitFor(() => expect(status().textContent).toContain('✓'));
        pressNext();
        expect(within(card()).getByText('Organization')).toBeTruthy();
        await user.click(screen.getByRole('button', { name: 'Back' }));
        await user.click(screen.getByRole('radio', { name: 'Only me' }));
        pressNext();
        expect(within(card()).getByText('Personal')).toBeTruthy();
    });
});

describe('what the setup waits for', () => {
    it('an empty connection name or executor name waits with its reason, and an aria-disabled press writes nothing', async () => {
        const user = userEvent.setup();
        const calls = board();
        mount();
        fireEvent.change(await keyInput(), { target: { value: 'sk-ant-api03-ok' } });
        await waitFor(() => expect(status().textContent).toContain('✓'));
        fireEvent.change(screen.getByLabelText('Connection name'), { target: { value: ' ' } });
        expect(screen.getByText('Give the connection a name.')).toBeTruthy();
        fireEvent.change(screen.getByLabelText('Connection name'), { target: { value: 'Anthropic' } });
        pressNext();
        fireEvent.change(within(card()).getByLabelText('Executor name'), { target: { value: '' } });
        expect(screen.getByText('Give the executor a name.')).toBeTruthy();
        await user.click(primary());
        expect(setupCalls(calls)).toHaveLength(0);
    });
});

describe('an org that is already set up, per role', () => {
    const set = orgDefault();

    it('offers a member no key replacement on the organization’s connection, and "Add another provider" starts personal', async () => {
        const user = userEvent.setup();
        board({ session: { role: 'member' }, workspace: set.workspace, connections: { connections: set.connections } });
        mount();
        await screen.findByText(/runs tasks on Claude Code · Sonnet\./);
        expect(screen.queryByRole('button', { name: 'Replace the key' })).toBeNull();
        await user.click(screen.getByRole('button', { name: 'Add another provider' }));
        fireEvent.change(await keyInput(), { target: { value: 'sk-ant-api03-mine' } });
        expect(screen.queryByRole('radio', { name: /^Everyone in/ })).toBeNull();
        await waitFor(() => expect(status().textContent).toContain('✓'));
        pressNext();
        expect(within(card()).getByText('Personal')).toBeTruthy();
    });
});
