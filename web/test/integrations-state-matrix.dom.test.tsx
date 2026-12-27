import { screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsIntegrationsPage } from '../src/pages/SettingsIntegrationsPage.js';
import { inSettings, inShell, renderPage, stubFetch, type FetchHandler } from './dom.js';
import { boardHandler, connection, settingsBoard, type SettingsBoard } from './settings-board.js';

const renderPageAt = (path: string) =>
    renderPage(path, [
        inShell(inSettings({ path: 'integrations', element: <SettingsIntegrationsPage /> })),
    ]);

/**
 * The Integrations rows across every state a provider can be in. The claims a card makes
 * (an opening link, Connect) each rest on one read; a state whose read is missing, failed or
 * unanswered must make none of the claims that read licenses.
 */

const PATH = '/settings/integrations';
const never = new Promise<unknown>(() => undefined);

afterEach(() => vi.unstubAllGlobals());

interface Reads {
    board?: Partial<SettingsBoard>;
    config?: unknown;
    connections?: unknown;
}

const handler = ({ board, config, connections }: Reads): FetchHandler =>
    boardHandler(settingsBoard(board), ({ method, url }) => {
        if (method !== 'GET') return;
        if (url === '/api/integrations' && config !== undefined) return config;
        if (url === '/api/connections' && connections !== undefined) return connections as never;
    });

/** The provider's unconnected row, or, when it has connections, its first row. */
const card = async (name: string) => within(await screen.findByRole('listitem', { name: new RegExp(`^${name}`) }));

interface Claims {
    opens: boolean;
    connect: boolean;
}

const claimsOf = (provider: ReturnType<typeof within>): Claims => ({
    opens: provider.queryByRole('link') !== null,
    connect: provider.queryByRole('button', { name: /^Connect$/ }) !== null,
});

const NO_CLAIMS: Claims = { opens: false, connect: false };

const states: Array<[string, Reads, Claims]> = [
    ['supported and unconnected', {}, { ...NO_CLAIMS, connect: true }],
    [
        'connected',
        { board: { connections: [connection('acme-example.atlassian.net')] } },
        { opens: true, connect: false },
    ],
    [
        'needing reconnect',
        { board: { connections: [connection('acme-example.atlassian.net', { needsReconnect: true })] } },
        { opens: true, connect: false },
    ],
    ['not configured', { board: { jiraConfigured: false } }, NO_CLAIMS],
    ['config read failed', { config: { status: 500, body: { error: 'db down' } } }, NO_CLAIMS],
    ['config read pending', { config: never }, NO_CLAIMS],
    ['list pending', { connections: never }, NO_CLAIMS],
    ['list failed', { connections: { status: 500, body: { error: 'db down' } } }, NO_CLAIMS],
];

describe('the row for Jira, by state', () => {
    it.each(states)('%s', async (_name, reads, expected) => {
        stubFetch(handler(reads));
        renderPageAt(PATH);

        // Let both reads settle (or stay pending) before judging the row.
        await new Promise((resolve) => setTimeout(resolve, 100));
        const jira = await card('Jira');
        expect(claimsOf(jira)).toEqual(expected);
    });
});

const linearRow = (over: Parameters<typeof connection>[1] = {}) => connection('acme', { provider: 'linear', ...over });

const linearStates: Array<[string, Reads, Claims]> = [
    ['supported and unconnected', {}, { ...NO_CLAIMS, connect: true }],
    ['connected', { board: { connections: [linearRow()] } }, { opens: true, connect: false }],
    [
        'needing reconnect',
        { board: { connections: [linearRow({ needsReconnect: true })] } },
        { opens: true, connect: false },
    ],
    [
        'unconnected beside a connected Jira',
        { board: { connections: [connection('acme-example.atlassian.net')] } },
        { ...NO_CLAIMS, connect: true },
    ],
    ['not configured', { board: { linearConfigured: false } }, NO_CLAIMS],
    [
        'missing from the configuration answer',
        { config: { integrations: [{ provider: 'jira', configured: true }] } },
        NO_CLAIMS,
    ],
    ['config read failed', { config: { status: 500, body: { error: 'db down' } } }, NO_CLAIMS],
    ['config read pending', { config: never }, NO_CLAIMS],
    ['list pending', { connections: never }, NO_CLAIMS],
    ['list failed', { connections: { status: 500, body: { error: 'db down' } } }, NO_CLAIMS],
];

describe('the row for Linear, by state', () => {
    it.each(linearStates)('%s', async (_name, reads, expected) => {
        stubFetch(handler(reads));
        renderPageAt(PATH);

        // Let both reads settle (or stay pending) before judging the row.
        await new Promise((resolve) => setTimeout(resolve, 100));
        const linear = await card('Linear');
        expect(claimsOf(linear)).toEqual(expected);
    });
});

describe('the rows that are not connectable', () => {
    it('GitHub claims neither Connected nor Connect', async () => {
        stubFetch(handler({ board: { connections: [connection('acme-example.atlassian.net')] } }));
        renderPageAt(PATH);

        const other = await card('GitHub');
        expect(other.queryByText('Connected')).toBeNull();
        expect(other.queryByRole('button', { name: /Connect/ })).toBeNull();
    });
});
