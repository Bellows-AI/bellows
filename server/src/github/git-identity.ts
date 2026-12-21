/** The author a task's commits carry: `name` and the noreply `email` GitHub links to an account. */
export interface GitIdentity {
    readonly name: string;
    readonly email: string;
}

/**
 * The identity when the board has no App or cannot resolve its bot. The address lies under the reserved
 * `.invalid` TLD, so GitHub attributes it to no account. Mirrored in the driver (driver/src/git-identity.ts),
 * which bakes it into the executor images.
 */
export const FALLBACK_GIT_IDENTITY: GitIdentity = { name: 'Bellows', email: 'bellows@users.noreply.invalid' };

const BOT_SUFFIX = '[bot]';
const NOREPLY_HOST = 'users.noreply.github.com';
const LOOKUP_TIMEOUT_MS = 5000;

export interface GitIdentityOptions {
    /** The App's slug (`createAppSlugProvider`); absent when the board runs without an App. */
    readonly slug: (() => Promise<string>) | undefined;
    readonly apiUrl: string;
    readonly fetchFn?: typeof fetch;
}

/**
 * The board's GitHub App bot as a commit author: `<slug>[bot] <<bot user id>+<slug>[bot]@users.noreply.github.com>`.
 * The id is `GET /users/<slug>[bot]` (public, unauthenticated). A resolved bot is cached for the process; any
 * failure answers the fallback uncached, so a claim never waits on or fails for GitHub and the next one retries.
 */
export function createGitIdentityProvider(options: GitIdentityOptions): () => Promise<GitIdentity> {
    const { slug, apiUrl, fetchFn = fetch } = options;
    let cached: GitIdentity | null = null;
    return async () => {
        if (cached) return cached;
        if (!slug) return FALLBACK_GIT_IDENTITY;
        try {
            const login = `${await slug()}${BOT_SUFFIX}`;
            const response = await fetchFn(`${apiUrl}/users/${encodeURIComponent(login)}`, {
                headers: { accept: 'application/vnd.github+json', 'user-agent': 'bellows' },
                signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
            });
            if (!response.ok) return FALLBACK_GIT_IDENTITY;
            const { id } = (await response.json()) as { id?: unknown };
            if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return FALLBACK_GIT_IDENTITY;
            cached = { name: login, email: `${id}+${login}@${NOREPLY_HOST}` };
            return cached;
        } catch {
            return FALLBACK_GIT_IDENTITY;
        }
    };
}

export interface PatIdentityOptions {
    readonly token: string;
    readonly apiUrl: string;
    readonly fetchFn?: typeof fetch;
}

/**
 * The PAT owner as a commit author on a PAT board: the profile name (else the login) and
 * `<id>+<login>@users.noreply.github.com`, from `GET /user` authenticated by the PAT. Cached once resolved; any
 * failure answers the fallback uncached, so a claim never waits on or fails for GitHub and the next one retries.
 */
export function createPatIdentityProvider(options: PatIdentityOptions): () => Promise<GitIdentity> {
    const { token, apiUrl, fetchFn = fetch } = options;
    let cached: GitIdentity | null = null;
    return async () => {
        if (cached) return cached;
        try {
            const response = await fetchFn(`${apiUrl}/user`, {
                headers: {
                    authorization: `Bearer ${token}`,
                    accept: 'application/vnd.github+json',
                    'user-agent': 'bellows',
                },
                signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
            });
            if (!response.ok) return FALLBACK_GIT_IDENTITY;
            const { id, login, name } = (await response.json()) as { id?: unknown; login?: unknown; name?: unknown };
            if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return FALLBACK_GIT_IDENTITY;
            if (typeof login !== 'string' || login === '') return FALLBACK_GIT_IDENTITY;
            const shown = typeof name === 'string' && name.trim() !== '' ? name.trim() : login;
            cached = { name: shown, email: `${id}+${login}@${NOREPLY_HOST}` };
            return cached;
        } catch {
            return FALLBACK_GIT_IDENTITY;
        }
    };
}
