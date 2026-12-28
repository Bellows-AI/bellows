/**
 * Where the visitor steps go (docs/configuration.md), or null: no token, nothing is read or sent. The chart's
 * `dashboard.posthog` values render to exactly these variables.
 */
export type PostHogConfig = { readonly token: string; readonly host: string } | null;

/** A project token is public and names the visitor's cookie; a personal API key (`phx_`) is a secret and is refused. */
const PROJECT_TOKEN = /^phc_\w{1,100}$/;

export function loadPostHogConfig(env: NodeJS.ProcessEnv): PostHogConfig {
    const token = env.POSTHOG_PROJECT_TOKEN?.trim();
    if (!token) return null;
    if (!PROJECT_TOKEN.test(token)) throw new Error('POSTHOG_PROJECT_TOKEN must be a project token (phc_…)');

    const url = URL.parse(env.POSTHOG_HOST?.trim() ?? '');
    if (url?.protocol !== 'https:' && url?.protocol !== 'http:') {
        throw new Error('POSTHOG_HOST must be an http(s) URL when POSTHOG_PROJECT_TOKEN is set');
    }
    return { token, host: url.origin };
}
