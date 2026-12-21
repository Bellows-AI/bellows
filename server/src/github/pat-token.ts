import type { GitHubConfig } from '../config.js';
import type { InstallationTokenProvider } from './app-token.js';

/**
 * The PAT demo mode's credential (docs/configuration.md): the operator's personal access token, served as is.
 *
 * It satisfies the installation provider every GitHub caller already takes, so the client, the comment clients
 * and the gateway mint run unchanged. What it cannot do is what an App installation adds: no per-repository
 * narrowing (`fresh` ignores the repository), no expiry the board knows (GitHub decides), and no revocation —
 * revoking would delete the operator's own token.
 */

/** The installation id a PAT board reports: a PAT has no installation, and no row is keyed on this value. */
export const PAT_INSTALLATION_ID = 'pat';

/** The expiry `fresh` reports: later than any cache window, so the gateway asks once per repository. */
export const PAT_EXPIRES_AT = '9999-12-31T23:59:59.000Z';

/** The boot warning a PAT board logs, naming what the mode gives up. */
export const PAT_MODE_WARNING =
    "GitHub PAT demo mode: every repository read, clone, push and pull request acts as the token's owner, with no per-repository narrowing, no token renewal, no webhooks and one user's rate limit (docs/configuration.md)";

export function patTokenProvider(github: Extract<GitHubConfig, { mode: 'pat' }>): InstallationTokenProvider {
    return {
        get: async () => github.token,
        fresh: async () => ({ token: github.token, expiresAt: PAT_EXPIRES_AT, permissions: {}, repositories: [] }),
        revoke: async () => 'failed',
        installationId: async () => PAT_INSTALLATION_ID,
    };
}
