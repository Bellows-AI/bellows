import type { Session } from '../api/useSession.js';
import { DOCS_URL } from '../brand.js';
import { Icon } from './Icon.js';

/** Where the banner sends the member for the mode's limits: the board configuration page, which lists `GITHUB_PAT`. */
export const PAT_MODE_DOCS_URL = `${DOCS_URL}/self-host/configuration`;

/**
 * The standing warning of a board that runs on a GitHub personal access token (demo mode). Shown on every
 * shell page while `/api/auth/me` says `githubCredential: 'pat'`, never dismissible, and never an alert: it is a fact
 * of the deployment, not an event, so it is a named region the member can find rather than an announcement on every
 * navigation. Anything but an explicit `'pat'` — an App board, an offline board, an older server, no session yet —
 * renders nothing.
 */
export function PatModeBanner({ session }: { session: Session | null }) {
    if (session?.githubCredential !== 'pat') return null;
    return (
        <section className="banner-warn" aria-label="Demo mode">
            <Icon name="alert-triangle" size={24} />
            <div>
                <p className="banner-title">This board runs on a GitHub personal access token (demo mode)</p>
                <p>
                    Every GitHub action runs as the token's owner, under one user's rate limit, with no per-repository
                    scoping and no webhooks. There is no sign-in: anyone who can reach this board can use it.{' '}
                    <a href={PAT_MODE_DOCS_URL} target="_blank" rel="noopener noreferrer">
                        Read the limits
                    </a>
                </p>
            </div>
        </section>
    );
}
