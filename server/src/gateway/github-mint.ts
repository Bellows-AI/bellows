import type { FetchingGitHubConfig } from '../config.js';
import { installationTokenProvider, type InstallationTokenProvider, type MintedToken } from '../github/app-token.js';
import { PAT_INSTALLATION_ID, patTokenProvider } from '../github/pat-token.js';

const MS_PER_MINUTE = 60_000;
/** A cached token this close to its expiry is minted again. */
const REFRESH_MARGIN_MINUTES = 5;
const REFRESH_MARGIN_MS = REFRESH_MARGIN_MINUTES * MS_PER_MINUTE;
const MAX_CACHED_TOKENS = 500;

/** The token a git request to `repo` (`owner/name`) of the organization is made with, or null when the organization holds no installation. */
export type GatewayGithubMint = (orgId: string, repo: string) => Promise<MintedToken | null>;

/** What a gateway route may use of GitHub: the mint and the host git requests go to. */
export interface GatewayGithub {
    mint: GatewayGithubMint;
    /** `https://github.com` unless `GATEWAY_GIT_BASE_URL` names another host; no trailing slash. */
    gitBaseUrl: string;
    /** The GitHub API base (GITHUB_API_URL, else https://api.github.com), no trailing slash; absent means the default. */
    apiBaseUrl?: string;
}

/**
 * The installation id in the organization's row, or null when it has none. No row, or a value that is neither a
 * string nor null, is an unconfirmed read: it throws, and the gateway answers 503.
 */
export function installationIdOf(rows: readonly { installation_id: unknown }[]): string | null {
    const row = rows[0];
    if (row === undefined) throw new Error('the organization row could not be read');
    if (row.installation_id === null) return null;
    if (typeof row.installation_id !== 'string' || row.installation_id === '') {
        throw new Error('the organization row holds a malformed installation id');
    }
    return row.installation_id;
}

export interface GatewayMintOptions {
    github: FetchingGitHubConfig;
    /** The organization's installation id; null when it has none. A throw is an unconfirmed read. */
    installationOf(orgId: string): Promise<string | null>;
    providerOf?(installationId: string): InstallationTokenProvider;
    now?(): number;
}

/**
 * One installation token per (installation, repository), narrowed by the provider, kept inside the gateway
 * and reused until `REFRESH_MARGIN_MS` before its expiry. The token never leaves this process.
 */
export function createGatewayGithubMint(options: GatewayMintOptions): GatewayGithubMint {
    const { github, installationOf, now = Date.now } = options;
    const providerOf =
        options.providerOf ??
        ((installationId: string) =>
            github.mode === 'pat' ? patTokenProvider(github) : installationTokenProvider({ github, installationId }));
    const providers = new Map<string, InstallationTokenProvider>();
    const cache = new Map<string, { token: MintedToken; expiresAt: number }>();
    return async (orgId, repo) => {
        // A PAT board has one credential and no installations: every organization mints from the PAT itself.
        const installationId = github.mode === 'pat' ? PAT_INSTALLATION_ID : await installationOf(orgId);
        if (installationId === null) return null;
        const key = `${installationId}/${repo}`;
        const held = cache.get(key);
        if (held && now() < held.expiresAt - REFRESH_MARGIN_MS) return held.token;
        let provider = providers.get(installationId);
        if (!provider) {
            provider = providerOf(installationId);
            providers.set(installationId, provider);
        }
        const token = await provider.fresh(repo);
        if (cache.size >= MAX_CACHED_TOKENS) cache.delete(cache.keys().next().value as string);
        cache.set(key, { token, expiresAt: Date.parse(token.expiresAt) });
        return token;
    };
}
