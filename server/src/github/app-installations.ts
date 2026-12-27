import type { InstallationAccount } from '../auth/github.js';
import type { GitHubConfig } from '../config.js';
import { appJwt, GitHubAppError, json, signingKey } from './app-token.js';

const PAGE_SIZE = 100;
/** 10,000 installations, then a loud failure: a truncated list would end memberships at sign-in. */
const MAX_PAGES = 100;
/** The whole walk's budget: the browser's sign-in callback waits on it. */
const LIST_TIMEOUT_MS = 10_000;

export interface AppInstallationListerOptions {
    readonly github: Extract<GitHubConfig, { mode: 'app' }>;
    readonly fetchFn?: typeof fetch;
    readonly now?: () => number;
    readonly timeoutMs?: number;
}

interface InstallationPayload {
    id?: unknown;
    account?: { login?: unknown; type?: unknown; id?: unknown } | null;
}

/** One listed installation. A row without a numeric id makes the list unconfirmed, so it throws. */
function toInstallationAccount(row: InstallationPayload | null): InstallationAccount {
    if (typeof row?.id !== 'number') throw new GitHubAppError('installation list carried a row without a numeric id');
    const { login, type, id } = row.account ?? {};
    return {
        id: String(row.id),
        account: typeof login === 'string' ? login : null,
        ...(typeof type === 'string' && typeof id === 'number' ? { accountType: type, accountId: id } : {}),
    };
}

/**
 * Every installation of the App (`GET /app/installations`, authenticated with the App JWT). All pages or a throw,
 * never a prefix: sign-in removes the memberships this list does not support.
 */
export function createAppInstallationLister(
    options: AppInstallationListerOptions
): () => Promise<InstallationAccount[]> {
    const { github, fetchFn = fetch, now = Date.now, timeoutMs = LIST_TIMEOUT_MS } = options;
    const key = signingKey(github.privateKeyPem);

    return async () => {
        const signal = AbortSignal.timeout(timeoutMs);
        const jwt = appJwt(github.appId, key, now());
        const out: InstallationAccount[] = [];
        for (let page = 1; page <= MAX_PAGES; page += 1) {
            const response = await fetchFn(`${github.apiUrl}/app/installations?per_page=${PAGE_SIZE}&page=${page}`, {
                headers: {
                    authorization: `Bearer ${jwt}`,
                    accept: 'application/vnd.github+json',
                    'user-agent': 'factory-ai',
                },
                signal,
            });
            const body = await json(response, 'installation list');
            if (!Array.isArray(body)) throw new GitHubAppError('installation list is not an array');
            out.push(...body.map(toInstallationAccount));
            if (body.length < PAGE_SIZE) return out;
        }
        throw new GitHubAppError(`more than ${MAX_PAGES * PAGE_SIZE} installations: refusing a truncated list`);
    };
}
