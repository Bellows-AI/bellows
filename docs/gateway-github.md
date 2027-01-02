# Gateway GitHub routes

The gateway routes that carry GitHub traffic (git over HTTPS and the GitHub API) and the credential a runner, a step and a gate use for them. The token, the process and the delivery are in [gateway.md](gateway.md).

| Concern | Code | Test |
| --- | --- | --- |
| gh's transport: a per-call unix socket gh reaches through `http_unix_socket`, mapped to `/github/api/{graphql,v3}`; gh's `git` (`gh-git.sh`) shows `git remote` the remotes as configured, the rewrite aside, so a github.com origin resolves | `docker/executor-common/gh-relay.cjs`, `docker/executor-common/gh-git.sh` | `driver/test/gh-relay.test.ts` |
| gh in a supervised step: the supervisor hands a github step (publish, github-writing helper) the gateway pair in `FACTORY_GH_GATEWAY_URL` and `FACTORY_GH_GATEWAY_TOKEN`, and `gh-relay.cjs` forwards with it when the control socket has none | `driver/src/scripts/supervisor.cjs`, `driver/src/supervisor/supervised-steps.ts`, `docker/executor-common/gh-relay.cjs` | `driver/test/supervisor-gate-token.test.ts`, `driver/test/gh-relay.test.ts` |
| A step's and a gate's git: the supervisor adds the rewrite and the Basic header to the environment | `driver/src/scripts/supervisor.cjs` (`gatewayGitEnv`), `driver/src/scripts/gate-shell.sh` | `driver/test/supervisor-gate-token.test.ts`, `driver/test/scripts-gate-shell.test.ts` |
| The runner's git: the rewrite, the credential helper and the entrypoint step | `docker/executor-common/git-gateway-credential.cjs`, `docker/claude-executor/entrypoint.sh`, `docker/opencode-executor/entrypoint.sh` | `driver/test/git-gateway-credential.test.ts`, `driver/test/entrypoint-helper-race.test.ts` |
| gh in a gate | `driver/src/scripts/gate-github.sh`, `driver/src/scripts/supervisor.cjs`, `docker/executor-common/gh-wrapper.sh` | `driver/test/scripts-gate-github.test.ts`, `driver/test/supervisor-gate-token.test.ts` |
| The git route and its path layout | `server/src/gateway/routes/git.ts` › `gitRoute` | `server/test/gateway.git.test.ts` |
| The GitHub API route: REST under `/repos/<own repo>/`, GraphQL `POST`, `GET /meta`, with the repository-narrowed token | `server/src/gateway/routes/github.ts` › `githubRoute` | `server/test/gateway.github-route.test.ts` |
| `publish_pull_request`: the board opens the task branch's PR, or rewrites the open one, with the App token; classified errors; the runner pre-approves only this tool (`mcp__bellows__publish_pull_request`) | `server/src/github/pull-request-write.ts`, `server/src/routes/jobs/pull-request-publish.ts`, `docker/claude-executor/managed-settings.json`, `driver/src/telemetry-config.ts` | `server/test/routes.pull-request-publish.test.ts`, `driver/test/executor-images.test.ts`, `driver/test/publish-reconcile.test.ts` |
| The mint and its cache | `server/src/gateway/github-mint.ts` | `server/test/gateway.github-mint.test.ts` |
| The push policy and the body guard | `server/src/gateway/git-pkt.ts`, `server/src/gateway/gateway-proxy.ts` | `server/test/gateway.git-refs.test.ts` |
| The Basic challenge on a 401 | `server/src/gateway/gateway-app.ts` | `server/test/gateway.pipeline.test.ts` |
| A real git client end to end | `server/test/helpers-git-http.ts` | `server/test/gateway.git-real.test.ts` |
| How the lanes prove the git route end to end: a smart-HTTP origin with a stand-in mint | `scripts/lane-git-origin.mjs` | `driver/test/lane-git-origin.test.ts` |
| The App settings and `GATEWAY_GIT_BASE_URL` | `server/src/gateway/gateway-config.ts` | `server/test/gateway.config.test.ts`, `scripts/test-k8s.sh` |

## Invariants

- A publish try asks the board for no GitHub token: the step's `gh` and git carry the gateway pair, and a failed try is retried only on a rejected credential or a GitHub 5xx message. `driver/src/loop/loop-publish-retry.ts`, `driver/test/loop-run.test.ts`.
- A step's pair is fixed at spawn; a takeover during one step fails that step's gateway call, never reads a stale token as a credential of its own. `driver/src/scripts/supervisor.cjs`, `driver/test/supervisor-gate-token.test.ts`.
- A gate's `gh` carries the gateway pair for one call and never a GitHub token; the supervisor answers from its own binding and asks nobody. `driver/src/scripts/gate-github.sh`, `driver/test/scripts-gate-github.test.ts`.
- **A step or gate holds no GitHub token for git**: the supervisor gives it the gateway token, never to a tokenless exec or a review. `driver/test/supervisor-gate-token.test.ts`
- **gh stays on github.com behind the rewrite**: its API calls go to the relay's socket and its `git remote` reads the remotes as configured, while fetch and push keep the gateway rewrite. `driver/test/gh-relay.test.ts`
- **A runner holds no GitHub token for git**: github.com is rewritten to the gateway and the helper answers the gateway token for its origin only. `driver/test/git-gateway-credential.test.ts`
- A GitHub route mints its upstream credential inside the gateway and never returns it to a client.
- **The gateway's GitHub token never leaves the gateway**: it is minted per installation and repository (on a `GITHUB_PAT` board it is the PAT itself), sent upstream only, and scrubbed from an error body. `server/test/gateway.git.test.ts`
- **A push is checked before upstream sees it**: branch creates and updates only; a delete, tag, certificate, compressed or malformed command list, and the push of a review, a replay or a read-only run are refused. `server/test/gateway.git-refs.test.ts`
- **A review, a replay and a read-only run only read the GitHub API**: GET and HEAD are served; every other method and all of GraphQL are refused before a token is minted. `server/test/gateway.github-route.test.ts`
- Stated limit: any branch of the own repository is pushable, force and default branch included; branch protection is GitHub's — `server/src/gateway/git-pkt.ts`.
- **The lanes' git reaches GitHub only through the gateway**: the lane origin logs a minted credential only for a request the gateway forwarded. `server/test/test-jobs.harness.test.ts`
- **`publish_pull_request` names no target**: repository and base come from the thread root's record, the head is `factory/<root task id>`, an unknown field is refused, and a GitHub answer is never relayed, only its classified kind.
- **An unconfirmed lookup creates nothing**: a failed, timed-out or malformed search for an open PR is an error; a create whose answer is lost looks the branch up again and never opens a second. The end-of-run publish reuses that PR and leaves its title and body alone.
