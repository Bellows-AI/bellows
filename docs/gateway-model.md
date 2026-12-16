# Gateway model routes

The gateway routes that carry a model call (Anthropic and the OpenAI-wire providers): which credential a request resolves, and which runners hold none. The token, the process and the delivery are in [gateway.md](gateway.md).

| Concern | Code | Test |
| --- | --- | --- |
| An OpenCode claim is key-free: provider blocks with a key and the model's built-in provider go through the relay URL with the placeholder key, the four model env names travel empty; the gateway re-runs the executor resolution per request | `core/src/gateway-model-route.ts`, `server/src/db/jobs/job-store-claim-executor.ts` › `routeExecutorThroughGateway`, `server/src/db/jobs/job-store-claim.ts` | `core/test/gateway-model-route.test.ts`, `server/test-db/job-store.provider-connections.test.ts` |
| The `/anthropic/*` route and its resolution order: member, organization key seam, platform | `server/src/gateway/routes/anthropic.ts` | `server/test/gateway.anthropic.test.ts` |
| The attempt's effective env, resolved per request with the claim's own code | `server/src/gateway/model-credential.ts` | `server/test-db/gateway.anthropic.test.ts` |
| The platform credentials and the deployment mode in the gateway's config | `server/src/gateway/gateway-config.ts` | `server/test/gateway.config.test.ts` |

## Invariants

- `resolveClaimExecutor` keeps returning keys (the gateway needs them); only the claim handed to a non-review OpenCode runner is routed.
- An unconfirmed read is a 503, never a refusal: a failed read in `resolveAttemptExecutor` throws to the pipeline — `server/src/gateway/model-credential.ts`, guarded by `server/test-db/gateway.anthropic.test.ts`.
- The anthropic route keeps no state between requests, so a lost gateway is a dropped connection the client retries — `server/src/gateway/routes/anthropic.ts:createAnthropicRoute`, guarded by `server/test/gateway.anthropic.test.ts`.
- A self-hosted subscription token is forwarded as a bearer with the `oauth-2025-04-20` beta flag; cloud refuses it unless the organization is listed — `server/src/gateway/routes/anthropic.ts:anthropicUpstreamOf`, guarded by `server/test/gateway.anthropic.test.ts`.
- The platform credential never fills a name the claim carries empty — `server/src/gateway/routes/anthropic.ts:anthropicUpstreamOf`, guarded by `server/test/gateway.anthropic.test.ts`.
- A model route resolves its credential from the secret store on every request and keeps none between requests.
