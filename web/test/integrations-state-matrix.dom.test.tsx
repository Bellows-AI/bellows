import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsIntegrationsCatalogPage } from '../src/pages/SettingsIntegrationsCatalogPage.js';
import { inSettings, inShell, renderPage, stubFetch, type FetchHandler } from './dom.js';
import { boardHandler, connection, settingsBoard, type SettingsBoard } from './settings-board.js';

const renderPageAt = (path: string) =>
    renderPage(path, [
        inShell(inSettings({ path: 'integrations/available', element: <SettingsIntegrationsCatalogPage /> })),
    ]);

/**
 * The Browse integrations cards across every state a provider can be in. The claims a card makes
 * (Connected, Manage, Connect) each rest on one read; a state whose read is missing, failed or
 * unanswered must make none of the claims that read licenses.
 */

const PATH = '/settings/integrations/available';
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

const card = async (name: string) => within(await screen.findByRole('listitem', { name }));

interface Claims {
    connected: boolean;
    manage: boolean;
    connect: boolean;
}

const claimsOf = (jira: ReturnType<typeof within>): Claims => ({
    connected: jira.queryByText('Connected') !== null,
    manage: jira.queryByRole('link', { name: /Manage/ }) !== null,
    connect: jira.queryByRole('button', { name: /^Connect/ }) !== null,
});

const NO_CLAIMS: Claims = { connected: false, manage: false, connect: false };

const states: Array<[string, Reads, Claims]> = [
    ['supported and unconnected', {}, { ...NO_CLAIMS, connect: true }],
    [
        'connected',
        { board: { connections: [connection('acme-example.atlassian.net')] } },
        { connected: true, manage: true, connect: true },
    ],
    [
        'needing reconnect',
        { board: { connections: [connection('acme-example.atlassian.net', { needsReconnect: true })] } },
        { connected: false, manage: true, connect: true },
    ],
    ['not configured', { board: { jiraConfigured: false } }, NO_CLAIMS],
    ['config read failed', { config: { status: 500, body: { error: 'db down' } } }, NO_CLAIMS],
    ['config read pending', { config: never }, NO_CLAIMS],
    ['list pending', { connections: never }, { ...NO_CLAIMS, connect: true }],
    ['list failed', { connections: { status: 500, body: { error: 'db down' } } }, { ...NO_CLAIMS, connect: true }],
];

describe('the catalog card for Jira, by state', () => {
    it.each(states)('%s', async (_name, reads, expected) => {
        stubFetch(handler(reads));
        renderPageAt(PATH);

        const jira = await card('Jira');
        // Let both reads settle (or stay pending) before judging the card.
        await waitFor(() => {
            const text = jira.getByText((_, el) => el?.className === 'catalog-card-state' && el.textContent !== '');
            expect(text).toBeTruthy();
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(claimsOf(jira)).toEqual(expected);
    });
});

const linearRow = (over: Parameters<typeof connection>[1] = {}) => connection('acme', { provider: 'linear', ...over });

const linearStates: Array<[string, Reads, Claims]> = [
    ['supported and unconnected', {}, { ...NO_CLAIMS, connect: true }],
    ['connected', { board: { connections: [linearRow()] } }, { connected: true, manage: true, connect: true }],
    [
        'needing reconnect',
        { board: { connections: [linearRow({ needsReconnect: true })] } },
        { connected: false, manage: true, connect: true },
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
    ['list pending', { connections: never }, { ...NO_CLAIMS, connect: true }],
    ['list failed', { connections: { status: 500, body: { error: 'db down' } } }, { ...NO_CLAIMS, connect: true }],
];

describe('the catalog card for Linear, by state', () => {
    it.each(linearStates)('%s', async (_name, reads, expected) => {
        stubFetch(handler(reads));
        renderPageAt(PATH);

        const linear = await card('Linear');
        await waitFor(() => {
            const text = linear.getByText((_, el) => el?.className === 'catalog-card-state' && el.textContent !== '');
            expect(text).toBeTruthy();
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(claimsOf(linear)).toEqual(expected);
    });
});

describe('the catalog cards that are not connectable', () => {
    it('GitHub claims neither Connected nor Connect', async () => {
        stubFetch(handler({ board: { connections: [connection('acme-example.atlassian.net')] } }));
        renderPageAt(PATH);

        const other = await card('GitHub');
        expect(other.queryByText('Connected')).toBeNull();
        expect(other.queryByRole('button', { name: /Connect/ })).toBeNull();
    });
});
