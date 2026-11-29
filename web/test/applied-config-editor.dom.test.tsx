import { appliedExecutorConfig, ownExecutorKeys } from '@factory-ai/core/contract';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { type FetchCall, type FetchHandler, stubFetch } from './dom.js';
import { renderProviderPage } from './provider-pages.js';
import { boardHandler, orgExecutor, personalExecutor, providerConnection, settingsBoard } from './settings-board.js';

/** The executor dialog's Advanced: the applied configuration, pinned to core's `appliedExecutorConfig`. */

const PAGE = '/settings/providers';
const NAMES_URL = '/api/workspace/executors/names';
const MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5'];
const SECRET = 'sk-ant-api03-never-shown';
const NOT_SET = 'not set: add it in Workspace or Organization variables';

type Resolves = 'repository' | 'workspace' | 'organization' | 'provider' | 'not set';
type Answer = Resolves | { resolvesIn: Resolves; secret: boolean; shadows?: 'organization' };
const FAILED = { status: 503, body: { error: 'The board is unavailable' } };

/** The names route answering from `table`; any name missing from it is not set. `fail` makes the read fail. */
const namesRoute =
    (table: Record<string, Answer>, fail: () => boolean = () => false): FetchHandler =>
    (call) => {
        if (call.url === '/api/provider-connections/verify') return { ok: true, models: MODELS };
        if (call.method !== 'POST' || call.url !== NAMES_URL) return;
        if (fail()) return FAILED;
        const config = JSON.stringify((call.body as { config: unknown }).config);
        const names = [...config.matchAll(/\{(env|provider):([^}]+)\}/g)].map((m) => {
            const answer = table[m[2] as string] ?? (m[1] === 'provider' ? 'provider' : 'not set');
            return { kind: m[1], name: m[2], ...(typeof answer === 'string' ? { resolvesIn: answer } : answer) };
        });
        return { names };
    };

function fixtures() {
    const anthropic = providerConnection('Anthropic', { provider: 'anthropic', scope: 'org' });
    const sonnet = {
        ...orgExecutor('Claude Code · Sonnet'),
        type: 'claude-code',
        providerConnectionId: anthropic.id,
        config: { model: 'claude-sonnet-5-5', permissions: { allow: ['Bash(npm test:*)'] } },
    };
    const mine = providerConnection('My OpenAI', { provider: 'openai', scope: 'personal' });
    const second = providerConnection('Second OpenAI', { provider: 'openai', scope: 'personal' });
    const gpt = {
        ...personalExecutor('OpenCode · GPT-5.1', { model: 'openai/gpt-5.1', share: 'manual' }),
        type: 'opencode',
        providerConnectionId: mine.id,
    };
    return {
        board: settingsBoard({
            providerConnections: [anthropic, mine, second],
            orgExecutors: [sonnet],
            executors: [gpt],
        }),
        anthropic,
        mine,
    };
}

const calls = (log: FetchCall[], method: string, url: string) =>
    log.filter((call) => call.method === method && call.url === url);

async function open(
    user: ReturnType<typeof userEvent.setup>,
    region: RegExp,
    row: RegExp,
    handler: FetchHandler = namesRoute({})
) {
    const { board, anthropic, mine } = fixtures();
    const log = stubFetch(boardHandler(board, handler));
    renderProviderPage(PAGE);
    const scope = await screen.findByRole('region', { name: region });
    await user.click(within(within(scope).getByRole('row', { name: row })).getByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByText('Advanced'));
    return {
        dialog,
        log,
        board,
        anthropic,
        mine,
        json: within(dialog).getByLabelText('Configuration JSON') as HTMLTextAreaElement,
    };
}

const GPT = [/^My OpenAI \(personal\) provider$/, /OpenCode · GPT-5\.1/] as const;
const SONNET = [/^Anthropic \(organization\) provider$/, /Claude Code · Sonnet/] as const;
const textOf = (json: HTMLTextAreaElement) => JSON.parse(json.value) as Record<string, unknown>;

describe('Advanced shows the applied configuration', () => {
    it('is exactly core’s appliedExecutorConfig of the card’s fields and the row’s own keys', async () => {
        const user = userEvent.setup();
        const { json, mine } = await open(user, GPT[0], GPT[1]);
        const expected = appliedExecutorConfig({
            type: 'opencode',
            provider: 'openai',
            connectionName: 'My OpenAI',
            baseUrl: mine.baseUrl,
            model: 'openai/gpt-5.1',
            own: { share: 'manual' },
        });
        expect(json.value).toBe(JSON.stringify(expected, null, 2));
        expect(json.value).toContain('{provider:My OpenAI}');
    });

    it('rewrites the generated part when the model changes and keeps the member’s keys', async () => {
        const user = userEvent.setup();
        const { json, dialog } = await open(user, GPT[0], GPT[1]);
        await user.click(within(dialog).getByRole('button', { name: /^Default model: / }));
        await user.type(screen.getByRole('combobox', { name: 'Search default model' }), 'gpt-5.2');
        await user.click(await screen.findByText('Use “gpt-5.2”'));
        await waitFor(() => expect(textOf(json).model).toBe('openai/gpt-5.2'));
        expect(textOf(json).share).toBe('manual');
    });

    it('moves the Default model field when a model is typed into the JSON', async () => {
        const user = userEvent.setup();
        const { json, dialog } = await open(user, GPT[0], GPT[1]);
        fireEvent.change(json, { target: { value: JSON.stringify({ ...textOf(json), model: 'openai/gpt-5.9' }) } });
        await waitFor(() =>
            expect(within(dialog).getByRole('button', { name: /^Default model: / }).textContent).toContain('gpt-5.9')
        );
    });

    it('explains invalid JSON under the box and holds Save', async () => {
        const user = userEvent.setup();
        const { json, dialog } = await open(user, GPT[0], GPT[1]);
        fireEvent.change(json, { target: { value: '{ "model": ' } });
        expect(within(dialog).getByText(/Not valid JSON/)).toBeTruthy();
        expect((within(dialog).getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(true);
    });

    it('Reset to generated drops the member’s keys', async () => {
        const user = userEvent.setup();
        const { json, dialog } = await open(user, GPT[0], GPT[1]);
        expect(textOf(json).share).toBe('manual');
        await user.click(within(dialog).getByRole('button', { name: 'Reset to generated' }));
        expect(textOf(json).share).toBeUndefined();
        expect(textOf(json).model).toBe('openai/gpt-5.1');
    });

    it('saves only the member’s own keys, and a name typed in is kept as written', async () => {
        const user = userEvent.setup();
        const { json, dialog, log, board, mine } = await open(user, GPT[0], GPT[1]);
        const typed = { ...textOf(json), env: { TOKEN: '{env:MY_TOKEN}' } };
        fireEvent.change(json, { target: { value: JSON.stringify(typed) } });
        await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
        await waitFor(() => expect(calls(log, 'PUT', '/api/workspace/executors')).toHaveLength(1));
        const sent = (calls(log, 'PUT', '/api/workspace/executors')[0]!.body as { executors: { config: unknown }[] })
            .executors[0]!.config;
        const applied = typed as Record<string, unknown>;
        expect(sent).toEqual({
            ...ownExecutorKeys(applied, {
                type: 'opencode',
                provider: 'openai',
                connectionName: 'My OpenAI',
                baseUrl: mine.baseUrl,
                model: 'openai/gpt-5.1',
            }),
            model: 'openai/gpt-5.1',
        });
        expect(JSON.stringify(sent)).not.toContain('{provider:');
        expect(board.executors).toHaveLength(1);
    });
});

const orgPut = (log: FetchCall[]) => log.find((c) => c.method === 'PUT' && c.url.startsWith('/api/org/executors/'));
const putBody = (log: FetchCall[]) =>
    (calls(log, 'PUT', '/api/workspace/executors')[0]!.body as { executors: { config: Record<string, unknown> }[] })
        .executors[0]!.config;

describe('Advanced stays live with the card', () => {
    it('a provider switch shows the new key slot and keeps none of the old one, and saves clean', async () => {
        const user = userEvent.setup();
        const { json, dialog, log } = await open(user, GPT[0], GPT[1]);
        expect(json.value).toContain('{provider:My OpenAI}');
        await user.click(within(dialog).getByRole('button', { name: /^Provider: / }));
        await user.click(await screen.findByRole('option', { name: /^Second OpenAI/ }));
        await waitFor(() => expect(json.value).toContain('{provider:Second OpenAI}'));
        expect(json.value).not.toContain('My OpenAI');
        expect(textOf(json).share).toBe('manual');
        await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
        await waitFor(() => expect(calls(log, 'PUT', '/api/workspace/executors')).toHaveLength(1));
        expect(JSON.stringify(putBody(log))).not.toContain('{provider:');
        expect(putBody(log).share).toBe('manual');
    });

    it('an agent switch, both ways, strips the old agent’s slot and keeps the member’s key', async () => {
        const user = userEvent.setup();
        const { json, dialog, log } = await open(user, SONNET[0], SONNET[1]);
        const pick = async (label: string) => {
            await user.click(within(dialog).getByRole('button', { name: /^Agent: / }));
            await user.click(await screen.findByRole('option', { name: label }));
        };
        expect(textOf(json).env).toMatchObject({ ANTHROPIC_API_KEY: '{provider:Anthropic}' });
        await pick('OpenCode');
        await waitFor(() => expect(textOf(json).env).toBeUndefined());
        expect(JSON.stringify(textOf(json).provider)).toContain('{provider:Anthropic}');
        expect(textOf(json).permissions).toBeTruthy();
        await pick('Claude Code');
        await waitFor(() => expect(textOf(json).provider).toBeUndefined());
        expect(textOf(json).env).toMatchObject({ ANTHROPIC_API_KEY: '{provider:Anthropic}' });
        expect(textOf(json).permissions).toBeTruthy();
        await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
        await waitFor(() => expect(orgPut(log)).toBeDefined());
        const sent = orgPut(log)!.body as { type: string; config: Record<string, unknown> };
        expect(sent.type).toBe('claude-code');
        expect(JSON.stringify(sent.config)).not.toContain('{provider:');
        expect(sent.config.permissions).toBeTruthy();
    });

    it('an agent switch saved as OpenCode stores no Claude slot', async () => {
        const user = userEvent.setup();
        const { dialog, log } = await open(user, SONNET[0], SONNET[1]);
        await user.click(within(dialog).getByRole('button', { name: /^Agent: / }));
        await user.click(await screen.findByRole('option', { name: 'OpenCode' }));
        await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
        await waitFor(() =>
            expect(log.some((c) => c.method === 'PUT' && c.url.startsWith('/api/org/executors/'))).toBe(true)
        );
        const sent = log.find((c) => c.method === 'PUT' && c.url.startsWith('/api/org/executors/'))!.body as {
            type: string;
            config: Record<string, unknown>;
        };
        expect(sent.type).toBe('opencode');
        expect(JSON.stringify(sent.config)).not.toContain('{provider:');
        expect(sent.config.permissions).toBeTruthy();
    });

    it('regenerates once the JSON is valid again after a card change made while it was invalid', async () => {
        const user = userEvent.setup();
        const { json, dialog } = await open(user, GPT[0], GPT[1]);
        fireEvent.change(json, { target: { value: '{ "share": ' } });
        await user.click(within(dialog).getByRole('button', { name: /^Provider: / }));
        await user.click(await screen.findByRole('option', { name: /^Second OpenAI/ }));
        expect(json.value).toBe('{ "share": ');
        fireEvent.change(json, { target: { value: '{ "share": "manual" }' } });
        await waitFor(() => expect(json.value).toContain('{provider:Second OpenAI}'));
        expect(json.value).not.toContain('My OpenAI');
    });

    it('does not rewrite the text while a model is typed into it, and rewrites it on blur', async () => {
        const user = userEvent.setup();
        const { json, dialog } = await open(user, GPT[0], GPT[1]);
        // A partial id: the card stores it normalised, so the generated model differs from the text.
        const typed = JSON.stringify({ ...textOf(json), model: 'gpt-5.9' });
        fireEvent.focus(json);
        fireEvent.change(json, { target: { value: typed } });
        await waitFor(() =>
            expect(within(dialog).getByRole('button', { name: /^Default model: / }).textContent).toContain(
                'openai/gpt-5.9'
            )
        );
        expect(json.value).toBe(typed);
        fireEvent.blur(json);
        await waitFor(() => expect(textOf(json).model).toBe('openai/gpt-5.9'));
        expect(json.value).not.toBe(typed);
    });
});

describe('Names used', () => {
    const names = (dialog: HTMLElement) => within(dialog).getByRole('list', { name: 'Names used' });

    it('says where each name resolves, never a value, and updates as the text is typed', async () => {
        const user = userEvent.setup();
        const route = namesRoute({
            A_VAR: { resolvesIn: 'workspace', secret: true, shadows: 'organization' },
            B_VAR: { resolvesIn: 'organization', secret: false },
            C_VAR: 'not set',
        });
        const { json, dialog, log } = await open(user, GPT[0], GPT[1], route);
        const typed = { ...textOf(json), env: { A: '{env:A_VAR}', B: '{env:B_VAR}', C: '{env:C_VAR}' } };
        fireEvent.change(json, { target: { value: JSON.stringify(typed) } });
        await waitFor(() => expect(names(dialog).textContent).toContain('A_VAR'));
        const text = names(dialog).textContent ?? '';
        expect(text).toMatch(/A_VAR.*✓ secret · your workspace \(over organization\)/);
        expect(text).toMatch(/B_VAR.*✓ variable · organization/);
        expect(text).toMatch(/C_VAR.*not set: add it in Workspace or Organization variables/);
        expect(text).toMatch(/My OpenAI.*✓.*provider key/);
        expect(text).not.toContain(SECRET);
        expect(calls(log, 'POST', NAMES_URL).at(-1)?.body).toMatchObject({ scope: 'personal' });
        // Editing the name updates the list.
        fireEvent.change(json, { target: { value: JSON.stringify({ ...typed, env: { A: '{env:D_VAR}' } }) } });
        await waitFor(() => expect(names(dialog).textContent).toContain('D_VAR'));
        expect(names(dialog).textContent).not.toContain('A_VAR');
    });

    it('says a failed check is "couldn’t check", never "not set"', async () => {
        const user = userEvent.setup();
        let failing = false;
        const { json, dialog } = await open(
            user,
            GPT[0],
            GPT[1],
            namesRoute({}, () => failing)
        );
        failing = true;
        fireEvent.change(json, {
            target: { value: JSON.stringify({ ...textOf(json), env: { A: '{env:A_VAR}' } }) },
        });
        await waitFor(() => expect(within(dialog).getByText(/Couldn’t check the names/)).toBeTruthy());
        expect(dialog.textContent).not.toContain('not set: add it');
    });

    it('says nothing is checked while the JSON is invalid and "no references" only after an empty answer', async () => {
        const user = userEvent.setup();
        const { json, dialog } = await open(user, GPT[0], GPT[1]);
        fireEvent.change(json, { target: { value: '{ "model": ' } });
        expect(within(dialog).getByText('Fix the JSON to check the names.')).toBeTruthy();
        expect(dialog.textContent).not.toContain('references no variable');
        fireEvent.change(json, { target: { value: '{}' } });
        await waitFor(() => expect(within(dialog).getByText(/references no variable or key/)).toBeTruthy());
    });

    it('offers Retry after a failed read, and shows the list once it answers', async () => {
        const user = userEvent.setup();
        let failing = true;
        const { dialog } = await open(
            user,
            GPT[0],
            GPT[1],
            namesRoute({}, () => failing)
        );
        await waitFor(() => expect(within(dialog).getByText(/Couldn’t check the names/)).toBeTruthy());
        expect(dialog.textContent).not.toContain('not set: add it');
        failing = false;
        await user.click(within(dialog).getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(names(dialog).textContent).toContain('My OpenAI'));
        expect(within(dialog).queryByText(/Couldn’t check the names/)).toBeNull();
    });

    it('shows the error, not the earlier "not set", when a re-read fails', async () => {
        const user = userEvent.setup();
        let failing = false;
        const { json, dialog } = await open(
            user,
            GPT[0],
            GPT[1],
            namesRoute({}, () => failing)
        );
        fireEvent.change(json, { target: { value: JSON.stringify({ env: { A: '{env:A_VAR}' } }) } });
        await waitFor(() => expect(names(dialog).textContent).toContain(NOT_SET));
        failing = true;
        fireEvent.change(json, { target: { value: JSON.stringify({ env: { A: '{env:B_VAR}' } }) } });
        await waitFor(() => expect(within(dialog).getByText(/Couldn’t check the names/)).toBeTruthy());
        expect(dialog.textContent).not.toContain(NOT_SET);
    });

    it('drops a slow older answer for the newest text', async () => {
        const user = userEvent.setup();
        let releaseOld: () => void = () => {};
        const old = new Promise<void>((resolve) => {
            releaseOld = resolve;
        });
        const route = namesRoute({ NEW_VAR: 'workspace', OLD_VAR: 'organization' });
        const handler: FetchHandler = (call) =>
            call.url === NAMES_URL && JSON.stringify(call.body).includes('OLD_VAR')
                ? old.then(() => route(call))
                : route(call);
        const { json, dialog, log } = await open(user, GPT[0], GPT[1], handler);
        fireEvent.change(json, { target: { value: JSON.stringify({ env: { A: '{env:OLD_VAR}' } }) } });
        await waitFor(() =>
            expect(calls(log, 'POST', NAMES_URL).some((c) => JSON.stringify(c.body).includes('OLD_VAR'))).toBe(true)
        );
        fireEvent.change(json, { target: { value: JSON.stringify({ env: { A: '{env:NEW_VAR}' } }) } });
        await waitFor(() => expect(names(dialog).textContent).toContain('NEW_VAR'));
        releaseOld();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(names(dialog).textContent).toContain('NEW_VAR');
        expect(names(dialog).textContent).not.toContain('OLD_VAR');
    });

    it('checks an organization executor as an organization one', async () => {
        const user = userEvent.setup();
        const { log } = await open(user, SONNET[0], SONNET[1]);
        await waitFor(() => expect(calls(log, 'POST', NAMES_URL).length).toBeGreaterThan(0));
        expect(calls(log, 'POST', NAMES_URL).at(-1)?.body).toMatchObject({ scope: 'org' });
    });
});
