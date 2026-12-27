import { MEMBER_ROLE } from '@factory-ai/core/contract';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { AuditEvent } from '../src/api/audit.js';
import { organizationRoute } from './organization-route.js';
import { inSettings, inShell, renderPage, stubFetch, stubObjectUrls, type FetchCall } from './dom.js';
import { boardHandler, type SettingsBoard, settingsBoard } from './settings-board.js';

const renderPageAt = (path: string) => renderPage(path, [inShell(inSettings(organizationRoute))]);

/**
 * The audit log section on /settings/organization over a stubbed board: an admin reads the picked days newest first
 * and exports the answer's own bytes; a member never sees it nor reads it. The route's contract is
 * `server/test-db/audit-log.test.ts`'s.
 */

const event = (over: Partial<AuditEvent>): AuditEvent => ({
    id: crypto.randomUUID(),
    at: '2026-11-10T09:30:00.000Z',
    actorKind: 'user',
    actorId: 'u1',
    actorLogin: 'e2e-member',
    action: 'auth.sign_in',
    target: 'u1',
    targetName: 'e2e-member',
    detail: {},
    ...over,
});

/** The board with an empty roster; `/api/audit` answers `audit` as NDJSON text, or the status it names. */
function stubAudit(board: SettingsBoard, audit: AuditEvent[] | { status: number }): FetchCall[] {
    const calls = stubFetch(
        boardHandler(board, ({ method, url }) => {
            if (method === 'GET' && url === '/api/org/members') return { members: [] };
            if (method === 'GET' && url === '/api/org/members/removed') return { removed: [] };
            if (method === 'GET' && url === '/api/org/members/invitations') {
                return { signInUrl: null, github: { state: 'listed', people: [] } };
            }
        })
    );
    const board$ = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!url.startsWith('/api/audit')) return board$(input, init);
        calls.push({ method: 'GET', url, body: undefined, headers: {} });
        if (!Array.isArray(audit)) {
            return new Response(JSON.stringify({ error: 'boom' }), {
                status: audit.status,
                headers: { 'content-type': 'application/json' },
            });
        }
        const text = audit.map((row) => `${JSON.stringify(row)}\n`).join('');
        return new Response(text, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
    });
    return calls;
}

const auditCalls = (calls: FetchCall[]) => calls.filter((call) => call.url.startsWith('/api/audit'));

/** A row as an older server sent it: no `targetName` field at all. */
const withoutName = ({ targetName: _name, ...rest }: AuditEvent): AuditEvent => rest;

const UUID = '3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

/** The Target cells of the rows shown, newest first. */
const targets = (table: HTMLElement) =>
    within(table)
        .getAllByRole('row')
        .slice(1)
        .map((row) => within(row).getAllByRole('cell')[3]!);

describe('the audit log target', () => {
    it('names the target, keeps the id in the title, and never shows a raw id', async () => {
        stubAudit(settingsBoard(), [
            event({ at: '2026-11-10T09:30:00.000Z', action: 'member.role', target: UUID, targetName: 'sam-roe' }),
            event({ at: '2026-11-11T09:30:00.000Z', action: 'auth.sign_in', target: UUID, targetName: 'sam-roe' }),
            event({ at: '2026-11-12T09:30:00.000Z', action: 'member.remove', target: UUID, targetName: null }),
            event({ at: '2026-11-13T09:30:00.000Z', action: 'token.personal.revoke', target: UUID, targetName: null }),
            event({ at: '2026-11-14T09:30:00.000Z', action: 'connection.revoke', target: UUID, targetName: null }),
            event({ at: '2026-11-15T09:30:00.000Z', action: 'task.admin_action', target: UUID, targetName: null }),
            event({ at: '2026-11-16T09:30:00.000Z', action: 'org.export', target: UUID, targetName: null }),
            withoutName(event({ at: '2026-11-17T09:30:00.000Z', action: 'env.write', target: UUID })),
        ]);
        renderPageAt('/settings/organization/audit-log');

        const table = await screen.findByRole('region', { name: 'Audit events' });
        const cells = targets(table);
        expect(cells.map((cell) => cell.textContent)).toEqual([
            '—',
            '—',
            'Deleted task',
            'Deleted connection',
            'Deleted token',
            'Unknown member',
            '—',
            'sam-roe',
        ]);
        expect(cells[7]!.querySelector('[title]')?.getAttribute('title')).toBe(UUID);
        expect(table.textContent).not.toContain(UUID);
    });
});

describe('the audit log section', () => {
    it('shows an admin the picked days newest first, and exports the answer unchanged', async () => {
        const urls = stubObjectUrls();
        const clicked: string[] = [];
        const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
            this: HTMLAnchorElement
        ) {
            clicked.push(this.download);
        });
        const calls = stubAudit(settingsBoard(), [
            event({ at: '2026-11-10T09:30:00.000Z', action: 'auth.sign_in' }),
            event({ at: '2026-11-11T10:00:00.000Z', action: 'member.role', target: 'u2' }),
            event({ at: '2026-11-12T11:00:00.000Z', actorKind: 'system', actorLogin: null, action: 'something.new' }),
        ]);
        const user = userEvent.setup();
        renderPageAt('/settings/organization/audit-log');

        const table = await screen.findByRole('region', { name: 'Audit events' });
        const rows = within(table).getAllByRole('row').slice(1);
        expect(rows.map((row) => within(row).getAllByRole('cell')[2]!.textContent)).toEqual([
            'something.new',
            'Changed a role',
            'Signed in',
        ]);
        expect(within(rows[0]!).getByText('Bellows')).toBeTruthy();
        expect(within(rows[2]!).getByText('e2e-member')).toBeTruthy();

        // The picked end day is inside the range: the request's `to` is the next midnight.
        const [first] = auditCalls(calls);
        const query = new URL(first!.url, 'http://board.test').searchParams;
        const from = screen.getByLabelText<HTMLInputElement>('From').value;
        const to = screen.getByLabelText<HTMLInputElement>('To').value;
        expect(query.get('from')).toBe(from);
        expect(Date.parse(query.get('to')!) - Date.parse(to)).toBe(86_400_000);

        await user.click(screen.getByRole('button', { name: 'Export' }));
        expect(clicked).toEqual([`audit-${from}-to-${to}.ndjson`]);
        expect(urls.created).toHaveLength(1);
        expect(urls.revoked).toEqual(urls.created);
        click.mockRestore();
    });

    it('reads the new days when the range changes, and says when nothing was recorded', async () => {
        const calls = stubAudit(settingsBoard(), []);
        const user = userEvent.setup();
        renderPageAt('/settings/organization/audit-log');

        await screen.findByText('Nothing was recorded in these days.');
        const before = auditCalls(calls).length;
        const fromField = screen.getByLabelText<HTMLInputElement>('From');
        await user.clear(fromField);
        await user.type(fromField, '2026-01-01');
        await waitFor(() => expect(auditCalls(calls).length).toBeGreaterThan(before));
        expect(auditCalls(calls).at(-1)!.url).toContain('from=2026-01-01');
    });

    it('offers no export for a cleared or reversed range, and names the file after the range it loaded', async () => {
        stubObjectUrls();
        const clicked: string[] = [];
        const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
            this: HTMLAnchorElement
        ) {
            clicked.push(this.download);
        });
        stubAudit(settingsBoard(), [event({})]);
        const user = userEvent.setup();
        renderPageAt('/settings/organization/audit-log');

        await screen.findByRole('region', { name: 'Audit events' });
        const exportButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Export' });
        const fromField = screen.getByLabelText<HTMLInputElement>('From');
        const toField = screen.getByLabelText<HTMLInputElement>('To');
        const loaded = { from: fromField.value, to: toField.value };
        await waitFor(() => expect(exportButton().disabled).toBe(false));

        // A cleared edge: the loaded rows are not this range's.
        await user.clear(fromField);
        expect(exportButton().disabled).toBe(true);

        // A reversed range: still nothing of its own to save.
        await user.type(fromField, '2099-01-01');
        expect(exportButton().disabled).toBe(true);

        // Back to a valid range: the file names the range its rows were read for.
        await user.clear(fromField);
        await user.type(fromField, loaded.from);
        await waitFor(() => expect(exportButton().disabled).toBe(false));
        await user.click(exportButton());
        expect(clicked).toEqual([`audit-${loaded.from}-to-${loaded.to}.ndjson`]);
        click.mockRestore();
    });

    it('names a failed read, and offers no export', async () => {
        stubAudit(settingsBoard(), { status: 500 });
        renderPageAt('/settings/organization/audit-log');

        const section = await screen.findByRole('region', { name: 'Audit log' });
        await within(section).findByText(/boom/);
        expect(within(section).getByRole<HTMLButtonElement>('button', { name: 'Export' }).disabled).toBe(true);
    });

    it('renders nothing for a member, who never reads the log', async () => {
        const calls = stubAudit(settingsBoard({ role: MEMBER_ROLE }), [event({})]);
        renderPageAt('/settings/organization/audit-log');

        await screen.findByRole('heading', { name: 'Organization' });
        await waitFor(() => expect(calls.some((call) => call.url === '/api/env')).toBe(true));
        expect(screen.queryByRole('region', { name: 'Audit log' })).toBeNull();
        expect(auditCalls(calls)).toEqual([]);
    });
});
