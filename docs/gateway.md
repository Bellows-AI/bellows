# Credential gateway

The gateway holds every upstream credential; a runner holds only an attempt-scoped gateway token, never a key.

| Concern | Code | Test |
| --- | --- | --- |
| The token table and its registry entries (org table, export omission of the hash) | `server/migrations/187_gateway_token.sql`, `server/src/db/org-tables.ts`, `server/src/db/org-export.ts` | `server/test-db/gateway-token.test.ts`, `server/test-db/org-tables.test.ts`, `server/test-db/org-export.test.ts` |
| The token's shape, derivation, hash and mint | `server/src/db/gateway-token.ts` | `server/test/gateway-token.test.ts`, `server/test-db/gateway-token.test.ts` |
| The claim's `gatewayToken` field: the task claim and the review claim both pass through one function | `server/src/db/jobs/job-store-claim-row.ts` (`withClaimAttachments`) | `server/test-db/gateway-token.test.ts`, `server/test-db/job-store.reviews.test.ts` |
| The verifier: a token resolves to its live attempt or is refused | `server/src/db/attempt-of-gateway-token.ts` | `server/test/attempt-of-gateway-token.test.ts`, `server/test-db/gateway-token.test.ts` |

## Invariants

- Only the sha-256 of a token is stored; the token is derived from the claim's lease token, so a claim asked for again returns the same token — `server/src/db/gateway-token.ts`, guarded by `server/test-db/job-store.reviews.test.ts`.
- Validity is derived from the job row at lookup (current claim, running, unfinished, no stop request, live lease); there is no revoke write — `server/src/db/attempt-of-gateway-token.ts`, guarded by `server/test-db/gateway-token.test.ts`.
- A claim of a new sequence supersedes the older token — `server/test-db/gateway-token.test.ts`.
- A lookup that fails or answers a non-boolean is a throw the caller answers as 503, never a refusal — `server/test/attempt-of-gateway-token.test.ts`.
