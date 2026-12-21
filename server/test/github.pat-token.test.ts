import { describe, expect, it } from 'vitest';
import { PAT_EXPIRES_AT, PAT_INSTALLATION_ID, PAT_MODE_WARNING, patTokenProvider } from '../src/github/pat-token.js';

const provider = () => patTokenProvider({ mode: 'pat', token: 'ghp_demo', apiUrl: 'https://api.github.test' });

describe('the PAT token provider', () => {
    it('serves the PAT itself, for the whole account and for one repository alike', async () => {
        const tokens = provider();
        await expect(tokens.get()).resolves.toBe('ghp_demo');
        await expect(tokens.fresh('octo/repo')).resolves.toEqual({
            token: 'ghp_demo',
            expiresAt: '9999-12-31T23:59:59.000Z',
            permissions: {},
            repositories: [],
        });
        expect(PAT_EXPIRES_AT).toBe('9999-12-31T23:59:59.000Z');
        await expect(tokens.installationId()).resolves.toBe(PAT_INSTALLATION_ID);
        expect(PAT_INSTALLATION_ID).toBe('pat');
    });

    it('never revokes the operator token', async () => {
        await expect(provider().revoke('ghp_demo')).resolves.toBe('failed');
    });

    it('warns at boot with every limit the mode carries', () => {
        for (const limit of [
            "acts as the token's owner",
            'no per-repository narrowing',
            'no token renewal',
            'no webhooks',
        ]) {
            expect(PAT_MODE_WARNING).toContain(limit);
        }
    });
});
