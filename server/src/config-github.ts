/**
 * The GitHub credential configuration (docs/configuration.md): the code-only `none` arm, the App and the PAT demo
 * mode. Environment only, parsed by `loadConfig`; `config.ts` re-exports every name here.
 */

/**
 * The credential the repo-read path uses, and the source of the repo list itself.
 *
 * A union for the same reason AuthConfig is one: "half-configured App" is unrepresentable rather
 * than merely rejected. The environment produces the `app` arm, or the `pat` arm when
 * GITHUB_PAT is set — `loadGitHub` requires one of them — so a deployment cannot arrive at "fetches nothing", by
 * forgetting a variable or by any variable at all.
 *
 * This replaced a personal access token. The App is not just a different credential: an installation
 * also *reports* which repositories it can see, which is what removed ORG_REPOS. There is no longer
 * an operator-maintained repo list to drift from what the credential can actually reach.
 */
export type GitHubConfig =
    | {
          /**
           * Nothing is fetched from GitHub and nothing is cloned; whatever is already in the
           * database still renders.
           *
           * Reachable ONLY IN CODE, never from the environment: the offline tooling constructs it
           * directly, because there is no offline way to obtain an App private key. `npm run seed`
           * and the admin CLIs pass it to `resolveConfig`, the route-test harness builds it into
           * its own `AppConfig`, and the env-booted harnesses (`npm run verify:ui`,
           * `npm run test:jobs`) run the compiled offline entry, `server/dist/offline.js`.
           */
          readonly mode: 'none';
          /**
           * The git origin the offline board reads a repo's `.bellows.yaml` plan from, as
           * `<originBase>/<owner>/<name>.git` (REPO_CLONE_BASE, the base the driver clones from).
           * Absent, the board reads no plan. Ignored under the App, which reads through the API.
           */
          readonly originBase?: string;
      }
    | {
          readonly mode: 'app';
          /**
           * A string, not a number. GitHub now issues client ids of the form `Iv23li…` that are
           * accepted as the JWT `iss`, and the numeric form has to survive being one too.
           */
          readonly appId: string;
          /**
           * The PEM itself, never a path — `loadConfig` does no I/O. `GITHUB_APP_PRIVATE_KEY_FILE`
           * is read by `resolveConfig`, which already does every byte of I/O in this system, and
           * merged in before this validator sees it.
           *
           * Only the shape is checked here. `createPrivateKey()` runs when the token provider is
           * constructed, so a well-shaped but invalid key is still fatal at boot rather than at the
           * first fetch.
           */
          readonly privateKeyPem: string;
          readonly apiUrl: string;
      }
    | {
          /**
           * The PAT demo mode (docs/configuration.md): a GitHub personal access token instead of the App, for one
           * local organization under AUTH_MODE=none. Every read, clone and push acts as the token's owner.
           */
          readonly mode: 'pat';
          readonly token: string;
          readonly apiUrl: string;
      };

/** The arms that reach GitHub: what every client, token provider and the gateway mint take. */
export type FetchingGitHubConfig = Extract<GitHubConfig, { mode: 'app' | 'pat' }>;
