import { describe, expect, it, vi } from 'vitest';
import type { GitHubConfig } from '../src/config.js';
import type { InstallationTokenProvider, MintedToken } from '../src/github/app-token.js';
import { createGatewayGithubMint, installationIdOf } from '../src/gateway/github-mint.js';
import { PAT_EXPIRES_AT } from '../src/github/pat-token.js';

const HOUR_MS = 3_600_000;
const FIFTY_SIX_MINUTES_MS = 3_360_000;
const START_MS = 1_700_000_000_000;

const GITHUB: Extract<GitHubConfig, { mode: 'app' }> = {
    mode: 'app',
    appId: 'Iv23liEXAMPLE',
    privateKeyPem: 'unused',
    apiUrl: 'https://api.github.test',
};

describe('gateway github mint', () => {
    it('reuses a token per installation and repository until five minutes before expiry', async () => {
        let clock = START_MS;
        let minted = 0;
        const freshFn = vi.fn(
            async (repo?: string | null): Promise<MintedToken> => ({
                token: `ghs_${repo}_${++minted}`,
                expiresAt: new Date(clock + HOUR_MS).toISOString(),
                permissions: {},
                repositories: [],
            })
        );
        const installationOf = vi.fn(async () => '4242');
        const providerOf = vi.fn(
            (_installationId: string) => ({ fresh: freshFn }) as unknown as InstallationTokenProvider
        );
        const mint = createGatewayGithubMint({ github: GITHUB, installationOf, providerOf, now: () => clock });

        await mint('org', 'octo/repo');
        expect(freshFn).toHaveBeenCalledTimes(1);
        await mint('org', 'octo/repo');
        expect(freshFn).toHaveBeenCalledTimes(1);
        clock += FIFTY_SIX_MINUTES_MS;
        await mint('org', 'octo/repo');
        expect(freshFn).toHaveBeenCalledTimes(2);
        await mint('org', 'octo/other');
        expect(freshFn).toHaveBeenCalledTimes(3);
        expect(installationOf).toHaveBeenCalledTimes(4);
        expect(providerOf).toHaveBeenCalledTimes(1);
    });

    it('answers null for an organization with no installation and refuses an unreadable row', async () => {
        const providerOf = vi.fn();
        const mint = createGatewayGithubMint({ github: GITHUB, installationOf: async () => null, providerOf });
        expect(await mint('org', 'octo/repo')).toBeNull();
        expect(providerOf).not.toHaveBeenCalled();

        expect(installationIdOf([{ installation_id: '4242' }])).toBe('4242');
        expect(installationIdOf([{ installation_id: null }])).toBeNull();
        expect(() => installationIdOf([])).toThrow();
        expect(() => installationIdOf([{ installation_id: 7 }])).toThrow();
    });

    it('mints the PAT itself on a PAT board, for an organization with no installation row', async () => {
        const installationOf = vi.fn(async () => null);
        const mint = createGatewayGithubMint({
            github: { mode: 'pat', token: 'ghp_demo', apiUrl: 'https://api.github.test' },
            installationOf,
        });
        const minted = await mint('local', 'octo/repo');
        expect(minted?.token).toBe('ghp_demo');
        expect(minted?.expiresAt).toBe(PAT_EXPIRES_AT);
        expect(installationOf).not.toHaveBeenCalled();
    });
});
