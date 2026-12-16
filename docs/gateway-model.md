# Gateway model routes

The gateway routes that carry a model call (Anthropic and the OpenAI-wire providers): which credential a request resolves, and which runners hold none. The token, the process and the delivery are in [gateway.md](gateway.md).

| Concern | Code | Test |
| --- | --- | --- |
| The claim route strips model names from a Claude Code agent claim that carries a gateway token | `server/src/routes/jobs/claim-model-route.ts` | `server/test/claim-model-route.test.ts` |
| The driver forwards no Claude Code model name from `RUNNER_ENV` to the agent container | `driver/src/claim.ts` | `driver/test/gateway-claude-env.test.ts` |
| The entrypoint's gateway block and the settings keys that point Claude Code at the gateway | `docker/claude-executor/entrypoint.sh` | `driver/test/claude-settings-merge.test.ts` |
| The `/anthropic/*` route and its resolution order: member, organization key seam, platform | `server/src/gateway/routes/anthropic.ts` | `server/test/gateway.anthropic.test.ts` |
| The attempt's effective env, resolved per request with the claim's own code | `server/src/gateway/model-credential.ts` | `server/test-db/gateway.anthropic.test.ts` |
| The platform credentials and the deployment mode in the gateway's config | `server/src/gateway/gateway-config.ts` | `server/test/gateway.config.test.ts` |

## Invariants

- A Claude Code agent run holds no model credential or endpoint, only the gateway token the helper returns — `server/src/routes/jobs/claim-model-route.ts:withoutModelRoute`, guarded by `driver/test/gateway-claude-env.test.ts`.
- A driven Claude Code run with no answering gateway ends with exit 78 — `docker/claude-executor/entrypoint.sh`, guarded by `driver/test/claude-settings-merge.test.ts`.
- The reviewer still holds its claim env until a relay mount exists — `driver/src/claim.ts:passEnvFor`, guarded by `driver/test/gateway-claude-env.test.ts`.
- An unconfirmed read is a 503, never a refusal: a failed read in `resolveAttemptExecutor` throws to the pipeline — `server/src/gateway/model-credential.ts`, guarded by `server/test-db/gateway.anthropic.test.ts`.
- The anthropic route keeps no state between requests, so a lost gateway is a dropped connection the client retries — `server/src/gateway/routes/anthropic.ts:createAnthropicRoute`, guarded by `server/test/gateway.anthropic.test.ts`.
- A self-hosted subscription token is forwarded as a bearer with the `oauth-2025-04-20` beta flag; cloud refuses it unless the organization is listed — `server/src/gateway/routes/anthropic.ts:anthropicUpstreamOf`, guarded by `server/test/gateway.anthropic.test.ts`.
- The platform credential never fills a name the claim carries empty — `server/src/gateway/routes/anthropic.ts:anthropicUpstreamOf`, guarded by `server/test/gateway.anthropic.test.ts`.
- A model route resolves its credential from the secret store on every request and keeps none between requests.
