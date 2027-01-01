# Credential gateway

Secrets are injected at the Gateway boundary. Agents get access, never keys. The gateway alone resolves the model-provider, GitHub, Jira and Linear credentials, and a runner holds only an attempt-scoped gateway token; environment secrets are outside the claim (`server/test/gateway-claim.test.ts`, `scripts/credential-canary.ratchet` lists the exposures the canary lanes fail on).

Routes live in one doc per family: [gateway-model.md](gateway-model.md), [gateway-github.md](gateway-github.md) and [gateway-connections.md](gateway-connections.md). The threat model is [gateway-security.md](gateway-security.md); the user doc is `site/self-host/gateway.mdx`.

| Concern | Code | Test |
| --- | --- | --- |
| The chart workload: Deployment, Service, ServiceAccount (annotations inherited from the dashboard's) | `charts/factory/templates/gateway-deployment.yaml`, `charts/factory/templates/gateway-service.yaml`, `charts/factory/templates/gateway-serviceaccount.yaml` | `scripts/test-k8s.sh` |
| The isolation: runner pods alone reach the gateway pods, on the gateway port | `charts/factory/templates/gateway-networkpolicy.yaml`, `charts/factory/templates/runner-networkpolicy.yaml` | `scripts/test-k8s.sh` |
| The bellows route: a coordinator's or a repository task's `POST /bellows/mcp` to the board's `/api/mcp` with its own `gwt_`; `GATEWAY_BOARD_URL` | `server/src/gateway/routes/bellows.ts`, `server/src/gateway/gateway-config.ts`, `docker/executor-common/model-relay.cjs`, `charts/factory/templates/gateway-deployment.yaml` | `server/test/gateway.bellows-route.test.ts`, `driver/test/model-relay.test.ts`, `scripts/test-k8s.sh` |
| The secret-store environment and Vault token volume, shared with the dashboard container | `charts/factory/templates/_helpers.tpl` | `scripts/test-k8s.sh` |
| The driver's `GATEWAY_URL` in the chart | `charts/factory/templates/driver-deployment.yaml` | `scripts/test-k8s.sh` |
| The compose service and the compose driver's `GATEWAY_URL` | `docker-compose.yml` | `driver/test/compose.test.ts` |
| The claim's `gatewayToken` and the driver's `GATEWAY_URL`, read once | `driver/src/board/board-claim.ts`, `driver/src/config.ts` | `driver/test/gateway-delivery.test.ts` |
| The supervisor env, the holder binding and the takeover rebind of the pair | `driver/src/loop/loop-run-control.ts`, `driver/src/loop/loop-adopt.ts`, `driver/src/supervisor/supervisor-plan.ts` | `driver/test/gateway-delivery.test.ts`, `driver/test/loop-adopt.test.ts` |
| The supervisor's `GET /gateway` and the agent proxy route | `driver/src/scripts/supervisor.cjs`, `docker/executor-common/control-proxy.cjs` | `driver/test/supervisor.test.ts`, `driver/test/control-proxy.test.ts` |
| The runner helper that prints the relayed token or URL | `docker/executor-common/gateway-client.cjs` | `driver/test/gateway-client.test.ts` |
| The process and its entry: own config, probes, schema wait, graceful close | `server/src/gateway/index.ts`, `server/src/gateway/gateway-main.ts`, `server/src/gateway/gateway-config.ts`, `server/src/gateway/gateway-ready.ts` | `server/test/gateway.config.test.ts`, `server/test-db/gateway.lifecycle.test.ts` |
| The route interface, the reserved ids and prefixes, and the registry later route issues add to | `server/src/gateway/gateway-route.ts`, `server/src/gateway/gateway-routes.ts` | `server/test/gateway.credentials.test.ts` |
| The token carriers and credential scrubbing | `server/src/gateway/gateway-credentials.ts` | `server/test/gateway.credentials.test.ts` |
| The pipeline and the app: authentication, route lookup, relay, streaming, fixed failure answers | `server/src/gateway/gateway-proxy.ts`, `server/src/gateway/gateway-app.ts` | `server/test/gateway.pipeline.test.ts` |
| The test helpers every gateway slice reuses: a real upstream, an app harness, a stub route | `server/test/helpers-gateway.ts` | `server/test/gateway.pipeline.test.ts` |
| The token table and its registry entries (org table, export omission of the hash) | `server/migrations/187_gateway_token.sql`, `server/src/db/org-tables.ts`, `server/src/db/org-export.ts` | `server/test-db/gateway-token.test.ts`, `server/test-db/org-tables.test.ts`, `server/test-db/org-export.test.ts` |
| The token's shape, derivation, hash and mint | `server/src/db/gateway-token.ts` | `server/test/gateway-token.test.ts`, `server/test-db/gateway-token.test.ts` |
| The claim's `gatewayToken` field: the task claim and the review claim both pass through one function | `server/src/db/jobs/job-store-claim-row.ts` (`withClaimAttachments`) | `server/test-db/gateway-token.test.ts`, `server/test-db/job-store.reviews.test.ts` |
| The verifier: a token resolves to its live attempt or is refused | `server/src/db/attempt-of-gateway-token.ts` | `server/test/attempt-of-gateway-token.test.ts`, `server/test-db/gateway-token.test.ts` |

## Invariants

- A gateway pod lost mid-request fails that request and the client retries; the attempt is untouched, and the Deployment rolls with `maxUnavailable: 0` — `charts/factory/templates/gateway-deployment.yaml`, guarded by `scripts/test-k8s.sh`.
- The gateway ServiceAccount must be bound wherever the dashboard's is: a Pod Identity association or a Vault role bound to the dashboard account's name needs `<release>-factory-gateway` added — `charts/factory/templates/gateway-serviceaccount.yaml`, guarded by `scripts/test-k8s.sh`.
- Stated limit: the docker runner reaches the gateway at `GATEWAY_URL` (compose default `http://host.docker.internal:8081`); a native Linux daemon needs it set to an address its containers reach — `docker-compose.yml`, guarded by `driver/test/compose.test.ts`.
- The gateway token is never in a claim env, an argv, an env file of an aux container or a runner process environment; the supervisor is the only holder and the helper asks it on every call — `driver/src/supervisor/supervisor-plan.ts`, guarded by `driver/test/gateway-client.test.ts`.
- The kubelet refresh delay of a rebind (`docs/kubernetes-limits.md`) applies to the gateway token: a client whose old token is refused asks the helper again — `driver/src/loop/loop-adopt.ts`, guarded by `driver/test/loop-adopt.test.ts`.
- A refused request calls no upstream; a failed token or route lookup is a 503, never a 401 — `server/src/gateway/gateway-app.ts`, guarded by `server/test/gateway.pipeline.test.ts`.
- No redirect is followed, and a credential never reaches a client, a log or an error body — `server/src/gateway/gateway-proxy.ts`, guarded by `server/test/gateway.pipeline.test.ts`.
- The upstream URL is built from the route's base and never from the request's host — `server/src/gateway/gateway-route.ts`, guarded by `server/test/gateway.credentials.test.ts`.
- Only the sha-256 of a token is stored; the token is derived from the claim's lease token, so a claim asked for again returns the same token — `server/src/db/gateway-token.ts`, guarded by `server/test-db/job-store.reviews.test.ts`.
- Validity is derived from the job row at lookup (current claim, running, unfinished, no stop request, live lease); there is no revoke write — `server/src/db/attempt-of-gateway-token.ts`, guarded by `server/test-db/gateway-token.test.ts`.
- A claim of a new sequence supersedes the older token — `server/test-db/gateway-token.test.ts`.
- A lookup that fails or answers a non-boolean is a throw the caller answers as 503, never a refusal — `server/test/attempt-of-gateway-token.test.ts`.
- A replay attempt is sealed at the gateway: no push, no GitHub write (GraphQL included), no connection route; clone, fetch, REST reads and the model routes are served. The scope is `GatewayAttempt.isReplay`, derived from the job rows on every lookup — `server/src/db/attempt-of-gateway-token.ts`, `server/src/gateway/routes/git.ts`, guarded by `server/test/gateway.git-refs.test.ts`, `server/test/gateway.github-route.test.ts`, `server/test/gateway.connection-routes.test.ts`.
- A replay claim is sealed (`publish: false`, no helper plans) and its question is stored answered — `server/src/db/jobs/job-store-claim.ts`, `server/src/db/jobs/job-store-questions.ts`, guarded by `server/test-db/job-store.questions.test.ts`.
- A replay's tree is created at `START_REVISION` and a present one is never fetched, rebased or switched; a missing revision is `missing_start_revision` — `driver/src/scripts/task-checkout.cjs`, guarded by `driver/test/scripts-task-checkout.test.ts`.
- A read-only run is `GatewayAttempt.readOnlyRun`, the thread root's `job.access` read on every request; a missing or non-boolean answer throws, never `write` — `server/src/db/attempt-of-gateway-token.ts`, guarded by `server/test/attempt-of-gateway-token.test.ts`.
- The gateway stays unready until the board's migrations created `gateway_token` and `job.access` — `server/src/gateway/gateway-ready.ts`, guarded by `server/test-db/gateway.lifecycle.test.ts`.
