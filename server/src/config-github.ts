/**
 * The GitHub credential configuration (docs/configuration.md): the code-only `none` arm, the App and the PAT demo
 * mode. Environment only, parsed by `loadConfig`; `config.ts` re-exports every name here.
 */
import { readFileSync } from 'node:fs';
import { CLOUD, type DeploymentMode } from '@factory-ai/core/contract';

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

// Environment only, and deliberately not a documented variable, for the same reason the three
// GITHUB_OAUTH_*_URL overrides are: a configurable API host in a file that ships with a deployment
// is somewhere to send a credential. main.ts logs it when it is set.
const apiUrlOf = (env: NodeJS.ProcessEnv): string =>
    (env.GITHUB_API_URL?.trim() || 'https://api.github.com').replace(/\/+$/, '');

/**
 * The one GitHub configuration there is: the App, which is what every process reaching the
 * environment builds.
 *
 * Pure, like the rest of loadConfig. In particular the private key arrives here already read:
 * GITHUB_APP_PRIVATE_KEY_FILE is resolved by resolveConfig, so this validator never learns that a
 * file exists — the same rule that keeps `loadConfig({})` meaning one thing on every machine.
 */
export function loadGitHub(env: NodeJS.ProcessEnv): FetchingGitHubConfig {
    const pat = env.GITHUB_PAT?.trim();
    if (pat) {
        // One credential per board: a PAT beside an App would leave which one a request used to a guess.
        if (env.GITHUB_APP_ID?.trim() || env.GITHUB_APP_PRIVATE_KEY?.trim()) {
            throw new Error(
                'GITHUB_PAT and the GitHub App (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY) are both set: a board runs on one GitHub credential. Remove GITHUB_PAT to use the App, or the GITHUB_APP_* lines for the PAT demo mode. See docs/configuration.md.'
            );
        }
        return Object.freeze({ mode: 'pat' as const, token: pat, apiUrl: apiUrlOf(env) });
    }
    // Named individually rather than as "the App is incomplete": the operator has one key to fix
    // and should not have to diff the example file to find out which.
    const appId = env.GITHUB_APP_ID?.trim();
    const privateKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
    for (const [label, value] of [
        ['GITHUB_APP_ID', appId],
        ['GITHUB_APP_PRIVATE_KEY', privateKey],
    ] as const) {
        if (!value) {
            throw new Error(
                `${label} is not set. Every deployment fetches through the GitHub App, so the id and the private key are required — a process without them would render an empty dashboard that reads as data loss rather than as a missing credential. See docs/configuration.md.`
            );
        }
    }

    // Base64 is accepted because a PEM is multi-line and both `--env-file` and compose handle a
    // one-line value far better. Discriminated by the header rather than by a flag: a value that
    // already looks like a PEM is one, and there is no third thing it could be.
    let pem = privateKey!;
    if (!pem.includes('-----BEGIN')) {
        pem = Buffer.from(pem, 'base64').toString('utf8').trim();
    }
    if (!pem.startsWith('-----BEGIN') || !pem.includes('PRIVATE KEY-----')) {
        throw new Error(
            'GITHUB_APP_PRIVATE_KEY is not a PEM private key. Paste the contents of the .pem GitHub gave you when you generated the key, or its base64, or point GITHUB_APP_PRIVATE_KEY_FILE at the file.'
        );
    }

    return Object.freeze({
        mode: 'app' as const,
        appId: appId!,
        privateKeyPem: pem,
        apiUrl: apiUrlOf(env),
    });
}

/**
 * A PAT acts as one person on every repository it can reach: a cloud board, which serves many organizations,
 * refuses it. The gateway applies the same rule.
 */
export function assertPatAllowed(github: GitHubConfig | null, deploymentMode: DeploymentMode): void {
    if (github?.mode === 'pat' && deploymentMode === CLOUD) {
        throw new Error(
            'GITHUB_PAT is refused with DEPLOYMENT_MODE=cloud: a cloud board serves many organizations, and a PAT acts as one person on every repository it can reach. Use the GitHub App (docs/configuration.md).'
        );
    }
}

/** `env` with `name` filled from `<name>_FILE` when only the file is named; an unreadable file is fatal and says why. */
function envWithFileValue(env: NodeJS.ProcessEnv, name: 'GITHUB_APP_PRIVATE_KEY' | 'GITHUB_PAT'): NodeJS.ProcessEnv {
    const path = env[`${name}_FILE`]?.trim();
    if (!path || env[name]) return env;
    try {
        return { ...env, [name]: readFileSync(path, 'utf8').trim() };
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        throw new Error(`${name}_FILE points at ${path}, which could not be read (${code ?? 'unknown error'})`);
    }
}

/** `env` with `GITHUB_APP_PRIVATE_KEY` filled from `GITHUB_APP_PRIVATE_KEY_FILE` when only the file is named. */
export const envWithPrivateKey = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
    envWithFileValue(env, 'GITHUB_APP_PRIVATE_KEY');

/** `env` with `GITHUB_PAT` filled from `GITHUB_PAT_FILE` when only the file is named. */
export const envWithPat = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => envWithFileValue(env, 'GITHUB_PAT');
