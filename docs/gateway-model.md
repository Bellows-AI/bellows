# Gateway model routes

The gateway routes that carry a model call (Anthropic and the OpenAI-wire providers): which credential a request resolves, and which runners hold none. The token, the process and the delivery are in [gateway.md](gateway.md).

| Concern | Code | Test |
| --- | --- | --- |
| An OpenCode review claim is key-free and its step config is pointed at the gateway under the review's own token by the driver; no container the driver starts receives a model name | `driver/src/runner-plan/review-gateway.ts`, `server/src/db/jobs/job-store-reviews.ts`, `driver/src/claim.ts` | `driver/test/review-gateway.test.ts`, `server/test-db/job-store.credential-redirect.test.ts` |
| A Claude Code review step carries the review's own gateway pair (one pair per step): the driver names it in the step env, gateway-client.cjs answers it to the entrypoint; the review claim carries no model route | `driver/src/runner-plan/review-gateway.ts`, `driver/src/runner-plan/review-step.ts`, `docker/executor-common/gateway-client.cjs`, `server/src/routes/jobs/job-handlers-reviews.ts` | `driver/test/review-gateway.test.ts`, `driver/test/gateway-client.test.ts`, `server/test/routes.jobs.test.ts` |
| The OpenCode task through the gateway on kind: the stub starts the relay, the gateway pods and the runner pod are lost | `scripts/lanes/k8s/opencode-gateway.sh`, `scripts/lane-opencode-call.cjs`, `scripts/k8s-stub.sh` | `driver/test/lane-opencode-call.test.ts`, `driver/test/lane-stubs.test.ts` |
| The OpenCode runner relay: `127.0.0.1:18788/openai/...` forwarded with the current gateway token | `docker/executor-common/model-relay.cjs`, `docker/opencode-executor/entrypoint.sh`, `driver/src/claim.ts` | `driver/test/model-relay.test.ts`, `driver/test/run-control.test.ts` |
| The `openai` route: `/openai/<provider id>/<rest>` resolved per request from the attempt's own executor resolution; credential order block key, model env name, organization key, gateway platform key | `server/src/gateway/routes/openai.ts`, `server/src/gateway/model-credential.ts` | `server/test/gateway.openai.test.ts`, `server/test-db/gateway.openai.test.ts` |
| The organization model key and the resolution order member, organization, platform | `server/src/gateway/model-credential.ts`, `server/src/db/provider-connection-store.ts`, `core/src/provider-connections.ts` (`connectionSelectionRefusal`) | `server/test-db/gateway.org-model-key.test.ts` |
| The claim route strips model names from a Claude Code agent claim that carries a gateway token | `server/src/routes/jobs/claim-model-route.ts` | `server/test/claim-model-route.test.ts` |
| The driver forwards no Claude Code model name from `RUNNER_ENV` to the agent and reviewer container | `driver/src/claim.ts` | `driver/test/gateway-claude-env.test.ts` |
| The entrypoint's gateway block and the settings keys that point Claude Code at the gateway | `docker/claude-executor/entrypoint.sh` | `driver/test/claude-settings-merge.test.ts` |
| An OpenCode claim is key-free: provider blocks with a key and the model's built-in provider go through the relay URL with the placeholder key, the four model env names travel empty; the gateway re-runs the executor resolution per request | `core/src/gateway-model-route.ts`, `server/src/db/jobs/job-store-claim-executor.ts` › `routeExecutorThroughGateway`, `server/src/db/jobs/job-store-claim.ts` | `core/test/gateway-model-route.test.ts`, `server/test-db/job-store.provider-connections.test.ts` |
| The `/anthropic/*` route and its resolution order: member, organization key seam, platform | `server/src/gateway/routes/anthropic.ts` | `server/test/gateway.anthropic.test.ts` |
| The attempt's effective env, resolved per request with the claim's own code | `server/src/gateway/model-credential.ts` | `server/test-db/gateway.anthropic.test.ts` |
| The platform credentials and the deployment mode in the gateway's config | `server/src/gateway/gateway-config.ts` | `server/test/gateway.config.test.ts` |
| The platform credentials reach the gateway from its own environment: compose passes them from `.env`, the chart reads them by `secretKeyRef` from a Secret the runner never references | `docker-compose.yml`, `charts/factory/values.yaml` › `credentialsExistingSecret`, `charts/factory/templates/gateway-deployment.yaml` | `driver/test/compose.test.ts`, `scripts/test-k8s.sh` |
| Claude Code through the gateway, and a gateway restarted or deleted mid-call, in the docker and kind lanes | `scripts/lanes/jobs/claude-gateway.sh`, `scripts/lanes/k8s/claude-gateway.sh` | `server/test/test-jobs.changed.test.ts`, `driver/test/fake-model-endpoint.test.ts` |

## Invariants

- No agent or reviewer container receives a model name from RUNNER_ENV, and no review claim carries a model credential.
- The kind lane runs the stub image, so the OpenCode entrypoint's relay start is pinned by `driver/test/run-control.test.ts` and the docker lane, and the kind phase starts the same relay module itself.
- A Claude Code review claim carries no model credential; the review's own gateway token, never the caller's, authenticates its model calls.
- A self-hosted install sets `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `OPENROUTER_API_KEY` on the gateway for the platform credential; a DNS-resolved private upstream is not refused (`server/src/gateway/routes/anthropic.ts` › `cloudEndpointAllowed`, pinned by `server/test/gateway.openai.test.ts`).
- A Claude Code agent runner never holds the platform Anthropic credentials, and neither does a Claude Code reviewer — `driver/src/claim.ts:passEnvFor`, guarded by `driver/test/gateway-claude-env.test.ts`.
- The gateway reads the platform credentials from its own environment (`secretKeyRef` in the chart, never a value in a Deployment) — `charts/factory/templates/gateway-deployment.yaml`, guarded by `scripts/test-k8s.sh`.
- The organization's model key is an organization provider connection an admin sets in Settings; the gateway reads the connection the task's executor selects from the secret store on every request, so a replaced key applies to the next request and no key is copied per attempt. A task with no executor is refused, never filled from the platform credential in cloud. `server/test-db/gateway.org-model-key.test.ts`.
- A Claude Code agent run holds no model credential or endpoint, only the gateway token the helper returns — `server/src/routes/jobs/claim-model-route.ts:withoutModelRoute`, guarded by `driver/test/gateway-claude-env.test.ts`.
- A driven Claude Code run with no answering gateway ends with exit 78 — `docker/claude-executor/entrypoint.sh`, guarded by `driver/test/claude-settings-merge.test.ts`.
- `resolveClaimExecutor` keeps returning keys (the gateway needs them); only the claim handed to an OpenCode runner or reviewer is routed.
- An unconfirmed read is a 503, never a refusal: a failed read in `resolveAttemptExecutor` throws to the pipeline — `server/src/gateway/model-credential.ts`, guarded by `server/test-db/gateway.anthropic.test.ts`.
- The anthropic route keeps no state between requests, so a lost gateway is a dropped connection the client retries — `server/src/gateway/routes/anthropic.ts:createAnthropicRoute`, guarded by `server/test/gateway.anthropic.test.ts`.
- A self-hosted subscription token is forwarded as a bearer with the `oauth-2025-04-20` beta flag; cloud refuses it unless the organization is listed — `server/src/gateway/routes/anthropic.ts:anthropicUpstreamOf`, guarded by `server/test/gateway.anthropic.test.ts`.
- The platform credential never fills a name the claim carries empty — `server/src/gateway/routes/anthropic.ts:anthropicUpstreamOf`, guarded by `server/test/gateway.anthropic.test.ts`.
- A model route resolves its credential from the secret store on every request and keeps none between requests.
