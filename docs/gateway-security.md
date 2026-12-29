# Gateway security

The credential gateway's threat model: each threat a task's code poses to an upstream credential, the control that stops it, and the code and test that hold it. User doc: `site/self-host/gateway.mdx`; the process and token are in [gateway.md](gateway.md).

| Threat | Control | Code | Test |
| --- | --- | --- | --- |
| A runner reads a model, GitHub, Jira or Linear key from its env, files or helper memory | No runner is handed one; the canary plants a value per class and fails on any exposure the ratchet does not list (the ratchet is empty) | `scripts/credential-canary.mjs`, `scripts/credential-canary.ratchet`, `scripts/lanes/jobs/credential-canary.sh`, `scripts/lanes/k8s/credential-canary.sh` | `driver/test/credential-canary.test.ts`, `driver/test/credential-canary-memory.test.ts` |
| A member-set `runner.env` or `RUNNER_ENV` carries a model credential into a runner | Every model credential name is refused | `driver/src/config.ts` (`RUNNER_ENV_REFUSED_MODEL`) | `driver/test/no-model-credential.test.ts` |
| A claim carries a key or model endpoint to the runner | Claude Code agent claims drop the model route; OpenCode claims are rewritten key-free | `server/src/routes/jobs/claim-model-route.ts`, `core/src/gateway-model-route.ts` | `server/test/claim-model-route.test.ts`, `core/test/gateway-model-route.test.ts` |
| An OpenCode config smuggles a key in a model `apiKey` or a custom header | Refused, naming the header, never its value | `core/src/gateway-model-route.ts` (`unroutedKeyOf`) | `core/test/gateway-model-route.test.ts` |
| The gateway token leaks from an agent or tool process | Only the supervisor holds it; helpers ask per call | `driver/src/supervisor/supervisor-plan.ts`, `docker/executor-common/gateway-client.cjs` | `driver/test/gateway-client.test.ts`, `driver/test/gateway-delivery.test.ts` |
| A leaked token is replayed later or from elsewhere | Validity derived per request from the job row: current claim, running, no stop, live lease, owner still a member | `server/src/db/attempt-of-gateway-token.ts` | `server/test-db/gateway-token.test.ts` |
| A takeover leaves the old holder's token working | A new claim sequence derives a new token; the old one is superseded | `server/src/db/gateway-token.ts`, `driver/src/loop/loop-adopt.ts` | `server/test-db/gateway-token.test.ts`, `driver/test/loop-adopt.test.ts` |
| A database read leaks usable tokens | Only the sha-256 is stored; the export omits the hash | `server/src/db/gateway-token.ts`, `server/src/db/org-export.ts` | `server/test-db/org-export.test.ts` |
| A request steers the upstream host or escapes the route base (`..`, encoded `%2e`, backslash) | Upstream URL built from the route's fixed base; path decoded until stable and refused on a climb | `server/src/gateway/gateway-route.ts` (`upstreamUrl`) | `server/test/gateway.credentials.test.ts` |
| A look-alike URL, a smuggled header or an encoded climb passes a hand-rolled check | Per-route header allowlist over a credential denylist; paths decoded until stable; origins compared parsed | `server/src/gateway/forward-rules.ts`, `docker/executor-common/forward-rules.cjs`, `lint/no-origin-prefix-match.grit` | `server/test/gateway.forward-rules.test.ts`, `driver/test/relay-origin-scan.test.ts` |
| An upstream redirect carries the credential elsewhere | Redirects are never followed | `server/src/gateway/gateway-proxy.ts` | `server/test/gateway.pipeline.test.ts` |
| A credential echoes back in a header or an error body | Credential, forwarding and hop-by-hop headers stripped both ways; error bodies scrubbed to `[redacted]` | `server/src/gateway/gateway-credentials.ts` | `server/test/gateway.credentials.test.ts`, `server/test/gateway.pipeline.test.ts` |
| A task uses GitHub for another repository | git and API routes compare the path to the attempt's repo; the minted token is narrowed to it, except on a `GITHUB_PAT` board, where it is the PAT and a GraphQL call carries its full reach ([configuration.md](configuration.md)) | `server/src/gateway/routes/git.ts`, `server/src/gateway/routes/github.ts`, `server/src/gateway/github-mint.ts` | `server/test/gateway.git.test.ts`, `server/test/gateway.github-route.test.ts`, `server/test/gateway.github-mint.test.ts` |
| A task deletes refs, pushes tags, or a review pushes | The push command list is judged before upstream sees a byte | `server/src/gateway/git-pkt.ts` | `server/test/gateway.git-refs.test.ts` |
| A review or a replay writes to GitHub through the API | GET and HEAD only; other methods and GraphQL are refused before a token is minted | `server/src/gateway/routes/github.ts` | `server/test/gateway.github-route.test.ts` |
| A task calls a GitHub API path outside its repository | REST only under `/repos/<own repo>/`, GraphQL `POST`, `GET /meta`; else 403 | `server/src/gateway/routes/github.ts` | `server/test/gateway.github-route.test.ts` |
| A task uses an unbound Jira or Linear connection, or an operation beyond its scopes | Thread binding checked; `x-factory-operation` scopes checked; Jira narrowed to the bound site | `server/src/gateway/routes/connection-route.ts`, `server/src/gateway/routes/jira.ts` | `server/test/gateway.connection-routes.test.ts`, `server/test-db/gateway-connections.test.ts` |
| A cloud member points a model base URL at an internal address | Cloud requires https and refuses a literal special-use address | `server/src/gateway/routes/anthropic.ts` (`cloudEndpointAllowed`) | `server/test/gateway.openai.test.ts` |
| A cloud task runs on the platform credential or an unlisted subscription | No executor is refused; a subscription token needs a listed org | `server/src/gateway/model-credential.ts`, `server/src/gateway/routes/anthropic.ts` | `server/test-db/gateway.org-model-key.test.ts`, `server/test/gateway.anthropic.test.ts` |
| A non-runner pod dials the gateway | Ingress policy admits runner pods on the gateway port only | `charts/factory/templates/gateway-networkpolicy.yaml` | `scripts/test-k8s.sh` |
| A runner Deployment spec exposes the platform credentials | The gateway reads them by `secretKeyRef` from a Secret no runner references | `charts/factory/templates/gateway-deployment.yaml` | `scripts/test-k8s.sh` |
| A read-only run writes anything outside its checkout | Push, GitHub writes and GraphQL, every connection operation and every board call are refused; a model call must be in the operation table | `server/src/db/attempt-of-gateway-token.ts` (`sealedRunOf`) | `server/test/gateway.model-operations.test.ts`, `server/test/gateway.git-real.test.ts` |
| A gateway of an older release serves a read-only run as an ordinary one | Its token opens with `gwt_ro_`, which the older shape does not match | `server/src/db/gateway-token.ts` | `server/test/gateway-token.test.ts` |

## Invariants

- Every claim in `site/self-host/gateway.mdx` and the security page's gateway section is pinned by `server/test/gateway-claim.test.ts`; a change to a control above updates both pages in the same PR.
- An unconfirmed lookup is a 503, never a 401 or 403: a database or secret-store failure must not read as a revoked token — `server/src/gateway/gateway-app.ts`, guarded by `server/test/gateway.pipeline.test.ts`.
- A new route is added to `GATEWAY_ROUTE_IDS` and gets a row here before it ships — `server/src/gateway/gateway-route.ts`.

## Stated limits

- **Read-only runs.** What Bellows hands a read-only run cannot write: not its gateway token, its lease, its environment or its executor configuration. A credential that someone puts into an attachment, the repository or a custom image is outside this guarantee, because the run can still reach the internet directly. `server/src/db/jobs/job-store-read-only.ts`, `server/test-db/job-store.read-only.test.ts`.
- An allowed inference call may make the provider keep a record of that exchange (a stored response, or its messages appended to a stored conversation the call names); the gateway does not inspect request bodies for it — `core/src/read-only-model-operations.ts`.
- The gateway allows a push to any branch of the task's own repository, force and default branch included; branch protection lives in GitHub — `server/src/gateway/git-pkt.ts`.
- No rate or spend limit, and no egress NetworkPolicy on the gateway pod itself — `charts/factory/templates/gateway-networkpolicy.yaml`.
- Runners can dial the upstream hosts directly with a credential they bring; no destination allowlist ships ([kubernetes-limits.md](kubernetes-limits.md)).
- Environment secrets are outside the gateway claim ([env.md](env.md)).
