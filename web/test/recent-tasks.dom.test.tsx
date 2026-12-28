import { OBJECTIVE_MODE } from '@factory-ai/core/contract';
import { cleanup, fireEvent, render as mount, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { Job } from '../src/api/useJobs.js';
import { RecentTasksPanel } from '../src/panels/RecentTasksPanel.js';

/**
 * The dashboard's Recent tasks section, queried by role and name under jsdom: the task's identity is the ROOT
 * COMMAND's first line — the agent's closing summary is outcome text, not identity — linked to
 * the task page, the finish stamp is relative with the precise time on hover/focus, a failed
 * poll keeps the last good rows beside its alert, and the null-not-zero contract survives to
 * the markup.
 */

const NOW = new Date('2026-08-21T14:00:00.000Z');

const job = (over: Partial<Job> = {}): Job => ({
    id: '11111111-1111-4111-8111-111111111111',
    command: 'fix the failing gates',
    title: null,
    titleOrigin: null,
    titleRevision: 0,
    status: 'succeeded',
    attempts: 1,
    author: { id: 'u-alice', login: 'alice', name: 'Alice Doe', avatarUrl: 'https://example.com/alice.png' },
    stoppedBy: null,
    doneBy: null,
    archivedAt: null,
    archivedBy: null,
    sessionId: null,
    exitCode: 0,
    output: null,
    summary: null,
    failureKind: null,
    gates: null,
    runtime: null,
    repo: 'Bellows-AI/bellows',
    executor: null,
    executorScope: 'user',
    agentModel: null,
    resolvedModel: null,
    workflowNode: null,
    workflowName: null,
    mode: OBJECTIVE_MODE,
    followUpTo: null,
    rootJobId: '11111111-1111-4111-8111-111111111111',
    doneAt: null,
    cancelRequestedAt: null,
    workspacePath: null,
    createdAt: '2026-08-21T12:00:00.000Z',
    startedAt: '2026-08-21T12:00:01.000Z',
    finishedAt: '2026-08-21T13:40:00.000Z',
    wallClockMs: null,
    agentTurns: null,
    setupMs: null,
    interruptions: [],
    taskWallClockMs: null,
    waitReason: null,
    waitingSince: null,
    waitTerminalReason: null,
    providerHold: null,
    questions: [],
    connections: [],
    bindingRevision: 0,
    attachments: [],
    integrationRequirements: [],
    executionUser: null,
    actingFor: null,
    ...over,
});

const render = (jobs: Job[] | null, error: string | null) =>
    mount(
        <MemoryRouter>
            <RecentTasksPanel jobs={jobs} error={error} now={NOW} />
        </MemoryRouter>
    );

describe('the recent tasks section', () => {
    afterEach(cleanup);

    it('keeps titles and dates out of the identifier face and right-aligns the figures', () => {
        const { container } = render([job({})], null);
        expect(container.querySelector('.mono')).toBeNull();
        expect(container.querySelectorAll('td.align-end')).toHaveLength(1);
    });

    it('heads the section Recent tasks with no Task board pill', () => {
        const { container } = render([job({})], null);
        expect(screen.getByRole('heading', { level: 2, name: 'Recent tasks' })).toBeTruthy();
        expect(screen.queryByRole('note')).toBeNull();
        expect(container.textContent).not.toContain('Task board');
        // View all tasks sits in the head row, beside the title.
        const link = screen.getByRole('link', { name: 'View all tasks' });
        expect(link.getAttribute('href')).toBe('/tasks');
        expect(screen.getByRole('heading', { level: 2 }).parentElement?.contains(link)).toBe(true);
        expect(screen.queryByText('Latest finished tasks from the board')).toBeNull();
    });

    it('shows the author as visible text beside a decorative avatar', () => {
        const { container } = render([job({})], null);
        // The stretched row link covers tooltips, so the login must be readable without hovering.
        expect(screen.getByText('alice')).toBeTruthy();
        const avatar = container.querySelector('img.task-avatar');
        expect(avatar?.getAttribute('src')).toBe('https://example.com/alice.png');
        expect(avatar?.getAttribute('alt')).toBe('');
        cleanup();
        // No avatar: the login stays as text.
        render([job({ author: { id: 'u-bob', login: 'bob', name: null, avatarUrl: null } })], null);
        expect(screen.queryByRole('img')).toBeNull();
        expect(screen.getByText('bob')).toBeTruthy();
    });

    it("puts the exact finish time in the title link's own tooltip, after the title", () => {
        render([job({ finishedAt: '2026-08-21T13:40:00.000Z' })], null);
        const link = screen.getByRole('link', { name: 'fix the failing gates' });
        expect(link.getAttribute('title')).toBe('fix the failing gates · 2026-08-21 13:40');
    });

    it('sorts Author by the login the cell shows, not by a name it hides', () => {
        // Logins and names order oppositely: by login amy < zed, by name Aaron < Zoe.
        const zed = { id: 'u-zed', login: 'zed', name: 'Aaron Doe', avatarUrl: null };
        const amy = { id: 'u-amy', login: 'amy', name: 'Zoe Doe', avatarUrl: null };
        const { container } = render(
            [job({ id: 'a', author: zed, command: 'by zed' }), job({ id: 'b', author: amy, command: 'by amy' })],
            null
        );
        fireEvent.click(screen.getByRole('button', { name: 'Author' }));
        const th = screen.getByRole('button', { name: 'Author' }).closest('th');
        expect(th?.getAttribute('aria-sort')).toBe('ascending');
        const logins = [...container.querySelectorAll('tbody tr .by-user-user')].map((el) => el.textContent);
        expect(logins).toEqual(['amy', 'zed']);
    });

    it.each([
        ['succeeded', {}, 'Succeeded'],
        ['failed', { status: 'failed' }, 'Failed'],
        ['marked done', { doneAt: '2026-08-21T13:50:00.000Z' }, 'Done'],
    ] as [string, Partial<Job>, string][])('renders %s as the taskStatusLabel', (_name, over, label) => {
        render([job(over)], null);
        expect(within(screen.getByRole('table')).getByText(label)).toBeTruthy();
    });

    it('renders status as a dot and text, hiding only a plain success from sight', () => {
        render([job({ doneAt: '2026-08-21T13:50:00.000Z' }), job({ id: 'f', status: 'failed' })], null);
        const table = screen.getByRole('table');
        expect(table.querySelector('.pill')).toBeNull();
        expect(within(table).getByText('Done').className).toContain('visually-hidden');
        expect(within(table).getByText('Failed').className).toContain('is-failed');
    });

    it('never renders the raw job status', () => {
        render([job({})], null);
        expect(screen.queryByText('succeeded')).toBeNull();
    });

    it('titles the row from the root command and links it to the task page', () => {
        render([job({ summary: 'Fixed the failing gates and pushed', command: 'fix the failing gates' })], null);
        const link = screen.getByRole('link', { name: 'fix the failing gates' });
        expect(link.getAttribute('href')).toBe('/tasks/11111111-1111-4111-8111-111111111111');
        // The agent's summary is outcome text, never the task's identity.
        expect(screen.queryByText('Fixed the failing gates and pushed')).toBeNull();
    });

    it('titles the row from the stored title when one is set', () => {
        render([job({ title: 'Gate repair', titleOrigin: 'user', titleRevision: 1 })], null);
        expect(screen.getByRole('link', { name: 'Gate repair' })).toBeTruthy();
        expect(screen.queryByText('fix the failing gates')).toBeNull();
    });

    it('uses the first NON-empty command line and stops there', () => {
        render([job({ command: '\n  \nrefactor the ingest path\nsecond line' })], null);
        expect(screen.getByRole('link', { name: 'refactor the ingest path' })).toBeTruthy();
        expect(screen.queryByText(/second line/)).toBeNull();
    });

    it('renders the finish stamp relative, with the precise UTC time on hover/focus', () => {
        const { container } = render([job({ finishedAt: '2026-08-21T13:40:00.000Z' })], null);
        expect(screen.getByText('20m ago')).toBeTruthy();
        const stamp = container.querySelector('time');
        expect(stamp?.getAttribute('datetime')).toBe('2026-08-21T13:40:00.000Z');
        expect(stamp?.getAttribute('title')).toBe('2026-08-21 13:40');
    });

    it('drops the Context and Wall clock columns', () => {
        render([job({ taskWallClockMs: 1_200_000, runtime: null })], null);
        const headers = screen.getAllByRole('columnheader').map((th) => th.textContent);
        expect(headers).toEqual(['Task', 'Status', 'Author', 'Finished']);
    });

    it('opens the task from anywhere in the row through its one title link', () => {
        const { container } = render([job({})], null);
        const row = container.querySelector('tbody tr');
        expect(row?.classList.contains('row-link')).toBe(true);
        const links = within(row as HTMLElement).getAllByRole('link');
        expect(links).toHaveLength(1);
        expect(links[0]?.classList.contains('row-link-target')).toBe(true);
    });

    it('links to the full task list after the table', () => {
        render([job()], null);
        expect(screen.getByRole('link', { name: 'View all tasks' }).getAttribute('href')).toBe('/tasks');
    });

    it('keeps the last good rows on screen beside the failure alert', () => {
        // The hook survives a failed tick with the previous answer intact; the panel's job is to
        // say the read failed AND keep the rows — not to blank the section.
        render([job({ id: '22222222-2222-4222-8222-222222222222' })], 'connection refused');
        expect(screen.getByRole('alert').textContent).toBe('The board could not be read — connection refused.');
        expect(screen.getByRole('link', { name: 'fix the failing gates' }).getAttribute('href')).toBe(
            '/tasks/22222222-2222-4222-8222-222222222222'
        );
    });

    it('renders a cold read failure as an alert instead of a blank section', () => {
        render(null, 'connection refused');
        expect(screen.getByRole('alert').textContent).toContain('connection refused');
        expect(screen.queryByRole('link', { name: 'View all tasks' })).toBeNull();
    });

    it('renders the empty state', () => {
        render([], null);
        expect(screen.getByText('No completed tasks yet.')).toBeTruthy();
    });

    it('renders a loading state before the first answer', () => {
        render(null, null);
        expect(screen.getByRole('status').textContent).toBe('Loading…');
    });
});
