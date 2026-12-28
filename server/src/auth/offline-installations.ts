import type { AppConfig } from '../config.js';
import { GitHubAuthError, type InstallationAccount, type ReachableInstallations } from './github.js';

/**
 * The offline entry's membership decision: the installations the stub identity provider lists
 * (`e2e/stub-idp.mjs`), beside the `/user` endpoint sign-in is pointed at. No credential is sent, so the real
 * GitHub answers 401 and the sign-in fails. Only `server/src/offline.ts` passes it.
 */
export const offlineInstallations =
    (auth: Extract<AppConfig['auth'], { mode: 'github' }>, fetchFn: typeof fetch = fetch): ReachableInstallations =>
    async () => {
        const response = await fetchFn(`${auth.userUrl}/installations`);
        if (!response.ok) throw new GitHubAuthError(`stub installation lookup failed with ${response.status}`);
        const body = (await response.json()) as { installations: { id: number; account: { login: string } }[] };
        return body.installations.map(
            ({ id, account }): InstallationAccount => ({
                id: String(id),
                account: account.login,
            })
        );
    };
