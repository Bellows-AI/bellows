/** The author a task's commits carry, as the board sends it on the claim (`BoardJob.gitIdentity`). */
export interface GitIdentity {
    name: string;
    email: string;
}

/**
 * The identity when the board sends none (no GitHub App, or its bot unresolved). Its address lies under
 * the reserved `.invalid` TLD, so GitHub can attribute it to no account. Baked into both executor images'
 * `/etc/gitconfig` and the sync/probe scripts as literals; mirrored at the board (server/src/github/git-identity.ts).
 */
export const FALLBACK_GIT_IDENTITY: GitIdentity = { name: 'Bellows', email: 'bellows@users.noreply.invalid' };

/** The env names git reads for author and committer: the claim sets them so every commit in the runner carries the identity. */
export function gitIdentityEnv({ name, email }: GitIdentity): Record<string, string> {
    return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}
