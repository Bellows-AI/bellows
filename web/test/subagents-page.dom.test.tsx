import { ADMIN_ROLE, MEMBER_ROLE, type Role } from '@factory-ai/core/contract';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { OrgSubagent } from '../src/api/orgSubagents.js';
import { SettingsSubagentsPage } from '../src/pages/SettingsSubagentsPage.js';
import { inSettings, inShell, renderPage, stubFetch, type FetchHandler } from './dom.js';
import { boardHandler, settingsBoard } from './settings-board.js';

const URL = '/api/org/subagents';
const FILE = '---\nname: reviewer\n---\nLook.\n';
const REVIEWER: OrgSubagent = {
    id: 'reviewer-id',
    name: 'reviewer',
    enabled: true,
    version: 2,
    description: 'Reviews a change',
    model: 'acme/large',
    updatedAt: '2026-11-06T10:00:00.000Z',
};

/** The page over a board that holds `rows`; `refuse` answers every write, `failing` the list. */
function mount(role: Role, options: Options = {}) {
    const { rows = [REVIEWER], refuse } = options;
    let held = [...rows];
    const routes: FetchHandler = ({ method, url, body }) => {
        if (!url.startsWith(URL)) return;
        if (method === 'GET' && url === URL) {
            if (options.gone) held = held.filter(({ id }) => id !== options.gone);
            if (options.reading) return options.reading.then(() => ({ subagents: options.stale ?? held }));
            return options.failing ? { status: 503, body: { error: 'the board is down' } } : { subagents: held };
        }
        if (method === 'GET') return { versions: [{ version: 2, content: FILE }] };
        if (refuse) return refuse;
        if (options.saving) return options.saving.then(() => ({ status: 204 }));
        if (method === 'POST') return { status: 201, body: { id: 'new-id' } };
        if (method === 'DELETE') held = [];
        if (url.endsWith('/enabled')) held = held.map((row) => ({ ...row, ...(body as { enabled: boolean }) }));
        return { status: 204 };
    };
    const calls = stubFetch(boardHandler(settingsBoard({ role }), routes));
    renderPage('/settings/subagents', [inShell(inSettings({ path: 'subagents', element: <SettingsSubagentsPage /> }))]);
    return () => calls.filter(({ method }) => method !== 'GET').map(({ method, url, body }) => ({ method, url, body }));
}

interface Options {
    rows?: OrgSubagent[];
    refuse?: { status: number; body: unknown };
    /** Read on every list, so a test can break a later one. */
    failing?: boolean;
    /** The id of one that somebody else deletes before the next list. */
    gone?: string;
    /** Holds every list until it settles. */
    reading?: Promise<void>;
    /** The rows a held list answers, when they are not the current ones. */
    stale?: OrgSubagent[];
    /** Holds every write until it settles. */
    saving?: Promise<void>;
}

const opener = () => screen.findByRole('button', { name: 'reviewer' });

describe('the Subagents page', () => {
    afterEach(cleanup);

    it('lists what each subagent is for, and says so when there is none or the read failed', async () => {
        mount(MEMBER_ROLE);
        const row = (await opener()).closest('tr')!;
        expect(row.textContent).toContain('Reviews a change');
        expect(row.textContent).toContain('acme/large');
        cleanup();
        mount(MEMBER_ROLE, { rows: [] });
        expect(await screen.findByText('No subagents yet.')).toBeTruthy();
        cleanup();
        mount(MEMBER_ROLE, { failing: true });
        expect((await screen.findByRole('alert')).textContent).toContain('the board is down');
        expect(screen.queryByText('No subagents yet.')).toBeNull();
    });

    it('lets a member read the file and change nothing', async () => {
        mount(MEMBER_ROLE);
        await userEvent.click(await opener());
        expect(await screen.findByText(/Look\./)).toBeTruthy();
        expect(screen.queryByLabelText('Agent file')).toBeNull();
        expect(screen.queryByRole('button', { name: 'New subagent' })).toBeNull();
        expect(screen.queryByRole('columnheader', { name: 'Actions' })).toBeNull();
        expect((screen.getByRole('switch', { name: 'Enable reviewer' }) as HTMLInputElement).disabled).toBe(true);
    });

    it('lets an admin create and save a file, naming the version it was edited from', async () => {
        const writes = mount(ADMIN_ROLE);
        await userEvent.click(await screen.findByRole('button', { name: 'New subagent' }));
        const created = await screen.findByLabelText('Agent file');
        await userEvent.clear(created);
        await userEvent.type(created, 'a new file');
        await userEvent.click(screen.getByRole('button', { name: 'Create subagent' }));
        expect(await screen.findByText('Created the subagent.')).toBeTruthy();
        await userEvent.click(await opener());
        expect(screen.queryByText('Created the subagent.')).toBeNull();
        await userEvent.type(await screen.findByLabelText('Agent file'), 'More.');
        await userEvent.click(screen.getByRole('button', { name: 'Save' }));
        expect(await screen.findByText('Saved “reviewer”.')).toBeTruthy();
        expect(writes()).toEqual([
            { method: 'POST', url: URL, body: { content: 'a new file' } },
            { method: 'PUT', url: `${URL}/reviewer-id`, body: { content: `${FILE}More.`, baseVersion: 2 } },
        ]);
    });

    it('keeps the draft and shows the board’s words when a save is refused', async () => {
        const error = 'Someone saved a newer version since you opened this one';
        mount(ADMIN_ROLE, { refuse: { status: 409, body: { error, code: 'SUBAGENT_VERSION_STALE' } } });
        await userEvent.click(await opener());
        const field = (await screen.findByLabelText('Agent file')) as HTMLTextAreaElement;
        await userEvent.type(field, 'More.');
        await userEvent.click(screen.getByRole('button', { name: 'Save' }));
        expect((await screen.findByRole('alert')).textContent).toContain(error);
        expect(field.value).toBe(`${FILE}More.`);
    });

    it('holds every other control while a save runs, so no second editor is closed by it', async () => {
        let finish = () => {};
        const saving = new Promise<void>((resolve) => {
            finish = resolve;
        });
        mount(ADMIN_ROLE, { saving });
        await userEvent.click(await opener());
        await userEvent.type(await screen.findByLabelText('Agent file'), 'More.');
        await userEvent.click(screen.getByRole('button', { name: 'Save' }));
        const held = ['New subagent', 'reviewer', 'Actions for reviewer', 'Close editor', 'Discard'];
        const disabled = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name }).disabled;
        expect(held.map(disabled)).toEqual(held.map(() => true));
        expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Enable reviewer' }).disabled).toBe(true);
        finish();
        expect(await screen.findByText('Saved “reviewer”.')).toBeTruthy();
        expect(disabled('New subagent')).toBe(false);
    });

    it('keeps the rows and an unsaved draft when a later read of the list fails', async () => {
        const options: Options = {};
        mount(ADMIN_ROLE, options);
        await userEvent.click(await opener());
        const field = (await screen.findByLabelText('Agent file')) as HTMLTextAreaElement;
        await userEvent.type(field, 'More.');
        options.failing = true;
        await userEvent.click(screen.getByRole('switch', { name: 'Enable reviewer' }));
        expect((await screen.findByRole('alert')).textContent).toContain('the board is down');
        expect((screen.getByLabelText('Agent file') as HTMLTextAreaElement).value).toBe(`${FILE}More.`);
        await userEvent.click(screen.getByRole('button', { name: 'Close editor' }));
        expect(await screen.findByRole('dialog')).toBeTruthy();
    });

    it('does not call the list empty when the read after a first create fails', async () => {
        const options: Options = { rows: [] };
        mount(ADMIN_ROLE, options);
        expect(await screen.findByText('No subagents yet.')).toBeTruthy();
        await userEvent.click(screen.getByRole('button', { name: 'New subagent' }));
        await userEvent.type(await screen.findByLabelText('Agent file'), 'More.');
        options.failing = true;
        await userEvent.click(screen.getByRole('button', { name: 'Create subagent' }));
        expect((await screen.findByRole('alert')).textContent).toContain('the board is down');
        expect(screen.queryByText('No subagents yet.')).toBeNull();
    });

    it('keeps an unsaved draft when its delete fails, and when somebody else deleted the subagent', async () => {
        const planner = { ...REVIEWER, id: 'planner-id', name: 'planner' };
        const options: Options = { rows: [REVIEWER, planner] };
        mount(ADMIN_ROLE, options);
        await userEvent.click(await opener());
        await userEvent.type(await screen.findByLabelText('Agent file'), 'More.');
        const draft = () => (screen.getByLabelText('Agent file') as HTMLTextAreaElement).value;
        options.gone = REVIEWER.id;
        await userEvent.click(screen.getByRole('switch', { name: 'Enable planner' }));
        expect(await screen.findByText('Disabled “planner”.')).toBeTruthy();
        expect(draft()).toBe(`${FILE}More.`);
        cleanup();
        mount(ADMIN_ROLE, { refuse: { status: 503, body: { error: 'the board is down' } } });
        await userEvent.click(await opener());
        await userEvent.type(await screen.findByLabelText('Agent file'), 'More.');
        await userEvent.click(screen.getByRole('button', { name: 'Actions for reviewer' }));
        await userEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Delete' }));
        await userEvent.click(await screen.findByRole('button', { name: 'Delete subagent' }));
        expect((await screen.findByRole('alert')).textContent).toContain('the board is down');
        expect(draft()).toBe(`${FILE}More.`);
    });

    it('holds the switch until the list is read again, so a second click never repeats the first', async () => {
        const options: Options = {};
        mount(ADMIN_ROLE, options);
        const flip = (await screen.findByRole('switch', { name: 'Enable reviewer' })) as HTMLInputElement;
        let finish = () => {};
        options.reading = new Promise<void>((resolve) => {
            finish = resolve;
        });
        await userEvent.click(flip);
        expect(await screen.findByText('Disabled “reviewer”.')).toBeTruthy();
        expect(flip.disabled).toBe(true);
        finish();
        await waitFor(() => expect(flip.disabled).toBe(false));
        expect(flip.checked).toBe(false);
    });

    it('shows a confirmed switch and delete although the read after each fails', async () => {
        const options: Options = {};
        const writes = mount(ADMIN_ROLE, options);
        const flip = (await screen.findByRole('switch', { name: 'Enable reviewer' })) as HTMLInputElement;
        options.failing = true;
        await userEvent.click(flip);
        expect(await screen.findByText('the board is down')).toBeTruthy();
        await waitFor(() => expect(flip.disabled).toBe(false));
        expect(flip.checked).toBe(false);
        await userEvent.click(flip);
        await waitFor(() => expect(flip.checked).toBe(true));
        const sent = writes().map(({ body }) => body);
        expect(sent).toEqual([{ enabled: false }, { enabled: true }]);
        await waitFor(() => expect(flip.disabled).toBe(false));
        await userEvent.click(screen.getByRole('button', { name: 'Actions for reviewer' }));
        await userEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Delete' }));
        await userEvent.click(await screen.findByRole('button', { name: 'Delete subagent' }));
        await waitFor(() => expect(screen.queryByRole('switch', { name: 'Enable reviewer' })).toBeNull());
    });

    it('drops the read after a save when a later switch overtook it', async () => {
        const options: Options = {};
        mount(ADMIN_ROLE, options);
        await userEvent.click(await opener());
        await userEvent.type(await screen.findByLabelText('Agent file'), 'More.');
        let finish = () => {};
        const late = new Promise<void>((resolve) => {
            finish = resolve;
        });
        // The list as it was at the save, answered last.
        options.reading = late;
        options.stale = [REVIEWER];
        await userEvent.click(screen.getByRole('button', { name: 'Save' }));
        const flip = (await screen.findByRole('switch', { name: 'Enable reviewer' })) as HTMLInputElement;
        await waitFor(() => expect(flip.disabled).toBe(false));
        options.reading = undefined;
        await userEvent.click(flip);
        await waitFor(() => expect(flip.checked).toBe(false));
        await waitFor(() => expect(flip.disabled).toBe(false));
        await act(async () => {
            finish();
            await late;
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(flip.checked).toBe(false);
    });

    it('switches one off and deletes it after a question', async () => {
        const writes = mount(ADMIN_ROLE);
        await userEvent.click(await screen.findByRole('switch', { name: 'Enable reviewer' }));
        expect(await screen.findByText('Disabled “reviewer”.')).toBeTruthy();
        await userEvent.click(await screen.findByRole('button', { name: 'Actions for reviewer' }));
        await userEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Delete' }));
        expect(writes()).toHaveLength(1);
        await userEvent.click(await screen.findByRole('button', { name: 'Delete subagent' }));
        expect(await screen.findByText('Deleted “reviewer”.')).toBeTruthy();
        await waitFor(() => expect(screen.queryByRole('button', { name: 'reviewer' })).toBeNull());
        expect(writes()).toEqual([
            { method: 'PUT', url: `${URL}/reviewer-id/enabled`, body: { enabled: false } },
            { method: 'DELETE', url: `${URL}/reviewer-id`, body: undefined },
        ]);
    });
});
