import {
    INTEGRATION_CATEGORIES,
    INTEGRATION_CATALOG,
    LISTED_PROVIDERS,
    canConnect,
    integrationProvider,
    type IntegrationProvider,
} from '@factory-ai/core/integrations';
import { describe, expect, it } from 'vitest';
import type { ConnectionView } from '../src/api/connections.js';
import { connectionState, integrationNotice } from '../src/settings/integration-providers.js';

const view = (over: Partial<ConnectionView> = {}): ConnectionView => ({
    id: 'c1',
    provider: 'jira',
    site: 'acme-example.atlassian.net',
    account: 'dev@acme-example.test',
    access: 'read',
    status: 'active',
    needsReconnect: false,
    ownership: 'personal',
    credential: 'oauth_grant',
    createdBy: null,
    createdAt: '2026-09-01T00:00:00.000Z',
    ...over,
});

describe('connectionState', () => {
    it('is needs-attention for an organization connection whose token Jira rejected', () => {
        const shared = view({ ownership: 'organization', credential: 'service_account', needsReconnect: true });
        expect(connectionState(shared)).toBe('needs-attention');
        expect(connectionState(view({ needsReconnect: true }))).toBe('needs-reconnect');
    });

    it('is connected for an active connection whose grant is live', () => {
        expect(connectionState(view())).toBe('connected');
    });

    it('is needs-reconnect when the grant needs reconnecting', () => {
        expect(connectionState(view({ needsReconnect: true }))).toBe('needs-reconnect');
    });

    it('is disconnected for a disconnected row, whatever its grant says', () => {
        expect(connectionState(view({ status: 'disconnected' }))).toBe('disconnected');
        expect(connectionState(view({ status: 'disconnected', needsReconnect: true }))).toBe('disconnected');
    });
});

describe('the provider registry', () => {
    it('files every provider under a category from the closed list, with unique ids', () => {
        for (const provider of INTEGRATION_CATALOG) expect(INTEGRATION_CATEGORIES).toContain(provider.category);
        const ids = INTEGRATION_CATALOG.map((provider) => provider.id);
        expect(new Set(ids).size).toBe(ids.length);
    });

    it('files the catalog the way it is browsed', () => {
        const byCategory = (category: string) =>
            INTEGRATION_CATALOG.filter((provider) => provider.category === category).map((provider) => provider.id);
        expect(INTEGRATION_CATEGORIES).toEqual(['Issue tracking', 'Communication', 'Agent tools', 'CI / DevOps']);
        expect(byCategory('Issue tracking')).toEqual(['jira', 'linear']);
        expect(byCategory('Communication')).toEqual(['slack', 'discord']);
        expect(byCategory('Agent tools')).toEqual(['mcp']);
        expect(byCategory('CI / DevOps')).toEqual(['github', 'gitlab']);
        expect(integrationProvider('mcp')?.label).toBe('MCP servers');
        expect(integrationProvider('github')?.availability).toBe('organization');
        expect(integrationProvider('gitlab')?.availability).toBe('planned');
    });

    it('lets only an oauth provider connect', () => {
        for (const provider of INTEGRATION_CATALOG) {
            expect(canConnect(provider)).toBe(provider.availability === 'oauth');
        }
        expect(canConnect(integrationProvider('jira')!)).toBe(true);
        expect(canConnect(integrationProvider('linear')!)).toBe(true);
        expect(canConnect(integrationProvider('slack')!)).toBe(false);
        expect(canConnect(integrationProvider('github')!)).toBe(false);
    });

    it('lists every provider but the planned ones', () => {
        expect(LISTED_PROVIDERS.map((provider) => provider.id)).toEqual(['jira', 'linear', 'github']);
    });

    it('looks a provider up by id, and answers undefined for a stranger', () => {
        expect(integrationProvider('jira')?.label).toBe('Jira');
        expect(integrationProvider('nope')).toBeUndefined();
    });
});

describe('integrationNotice', () => {
    it('keeps the Jira sentences', () => {
        expect(integrationNotice('jira', 'connected')).toEqual({ message: 'Jira connected.', tone: 'info' });
        expect(integrationNotice('jira', 'exchange-failed')?.message).toContain('exchange-failed');
    });

    it('words every result from the catalog name, so a provider added to the catalog needs no sentence of its own', () => {
        const acme: IntegrationProvider = {
            id: 'acme',
            label: 'Acme Tracker',
            category: 'Issue tracking',
            availability: 'oauth',
            description: 'Let tasks read Acme issues.',
        };
        const catalog = [...INTEGRATION_CATALOG, acme];
        expect(integrationNotice('acme', 'connected', catalog)).toEqual({
            message: 'Acme Tracker connected.',
            tone: 'info',
        });
        for (const result of ['cancelled', 'denied', 'error', 'identity-mismatch', 'site-mismatch']) {
            const notice = integrationNotice('acme', result, catalog);
            expect(notice?.message).toContain('Acme Tracker');
            expect(notice?.message).not.toMatch(/Jira|Atlassian/);
            expect(notice?.tone).not.toBe('info');
        }
        expect(integrationNotice('acme', 'denied', catalog)?.tone).toBe('warn');
        expect(integrationNotice('acme', 'error', catalog)?.message).toBe('Acme Tracker connection failed (error).');
        // Unknown to the shipped catalog: no callback of ours sent it.
        expect(integrationNotice('acme', 'connected')).toBeNull();
    });

    it('says the Linear results in Linear words', () => {
        expect(integrationNotice('linear', 'connected')).toEqual({ message: 'Linear connected.', tone: 'info' });
        expect(integrationNotice('linear', 'denied')).toEqual({
            message: 'Linear consent was denied; nothing was connected.',
            tone: 'warn',
        });
        expect(integrationNotice('linear', 'identity-mismatch')?.message).toMatch(
            /^That Linear account is not the account this connection was made with/
        );
        expect(integrationNotice('linear', 'identity-mismatch')?.tone).toBe('bad');
        expect(integrationNotice('linear', 'site-mismatch')?.message).toMatch(
            /^That Linear account cannot reach that workspace/
        );
        expect(integrationNotice('linear', 'site-mismatch')?.tone).toBe('bad');
        expect(integrationNotice('linear', 'exchange-failed')?.message).toBe(
            'Linear connection failed (exchange-failed).'
        );
    });

    it('is null for another provider, or with nothing to say', () => {
        expect(integrationNotice('slack', 'connected')).toBeNull();
        expect(integrationNotice(null, null)).toBeNull();
        expect(integrationNotice('jira', null)).toBeNull();
    });

    it('words an oauth provider with no texts of its own from its label', () => {
        const catalog = [
            ...INTEGRATION_CATALOG,
            {
                id: 'fake',
                label: 'Fake Tracker',
                category: 'Issue tracking' as const,
                availability: 'oauth' as const,
                description: 'A stand-in.',
            },
        ];
        expect(integrationNotice('fake', 'connected', catalog)).toEqual({
            message: 'Fake Tracker connected.',
            tone: 'info',
        });
        expect(integrationNotice('fake', 'denied', catalog)).toEqual({
            message: 'Fake Tracker consent was denied; nothing was connected.',
            tone: 'warn',
        });
        expect(integrationNotice('fake', 'error', catalog)).toEqual({
            message: 'Fake Tracker connection failed (error).',
            tone: 'bad',
        });
        expect(integrationNotice('jira', 'denied', catalog)?.message).toBe(
            'Atlassian consent was denied; nothing was connected.'
        );
    });
});
