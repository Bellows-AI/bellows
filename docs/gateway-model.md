# Gateway model routes

The gateway routes that carry a model call (Anthropic and the OpenAI-wire providers): which credential a request resolves, and which runners hold none. The token, the process and the delivery are in [gateway.md](gateway.md).

| Concern | Code | Test |
| --- | --- | --- |
| The organization model key and the resolution order member, organization, platform | `server/src/gateway/model-credential.ts`, `server/src/db/provider-connection-store.ts`, `core/src/provider-connections.ts` (`connectionSelectionRefusal`) | `server/test-db/gateway.org-model-key.test.ts` |
| The `/anthropic/*` route and its resolution order: member, organization key seam, platform | `server/src/gateway/routes/anthropic.ts` | `server/test/gateway.anthropic.test.ts` |
| The attempt's effective env, resolved per request with the claim's own code | `server/src/gateway/model-credential.ts` | `server/test-db/gateway.anthropic.test.ts` |
| The platform credentials and the deployment mode in the gateway's config | `server/src/gateway/gateway-config.ts` | `server/test/gateway.config.test.ts` |

## Invariants

- The organization's model key is an organization provider connection an admin sets in Settings; the gateway reads the connection the task's executor selects from the secret store on every request, so a replaced key applies to the next request and no key is copied per attempt. A task with no executor is refused, never filled from the platform credential in cloud. `server/test-db/gateway.org-model-key.test.ts`.
- An unconfirmed read is a 503, never a refusal: a failed read in `resolveAttemptExecutor` throws to the pipeline — `server/src/gateway/model-credential.ts`, guarded by `server/test-db/gateway.anthropic.test.ts`.
- The anthropic route keeps no state between requests, so a lost gateway is a dropped connection the client retries — `server/src/gateway/routes/anthropic.ts:createAnthropicRoute`, guarded by `server/test/gateway.anthropic.test.ts`.
- A self-hosted subscription token is forwarded as a bearer with the `oauth-2025-04-20` beta flag; cloud refuses it unless the organization is listed — `server/src/gateway/routes/anthropic.ts:anthropicUpstreamOf`, guarded by `server/test/gateway.anthropic.test.ts`.
- The platform credential never fills a name the claim carries empty — `server/src/gateway/routes/anthropic.ts:anthropicUpstreamOf`, guarded by `server/test/gateway.anthropic.test.ts`.
- A model route resolves its credential from the secret store on every request and keeps none between requests.
