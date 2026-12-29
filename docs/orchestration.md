# Orchestration

How a task that started other tasks is linked to them, capped, and woken when they settle.

| Concern | Code | Test |
| --- | --- | --- |
| The parent link and the depth and fan-out caps | `server/migrations/188_job_orchestrator.sql`, `server/src/db/jobs/job-store-orchestration.ts` | `server/test-db/job-store.base-branch.test.ts` |
| A task caller's create, follow-up, retry and stop hold its own claim in the writing transaction | `server/src/db/jobs/caller-claim.ts`, `server/src/error-handler.ts` (403, or a retryable 503) | `server/test-db/job-store.caller-claim.test.ts`, `server/test-db/mcp.tools-write.test.ts` |
| What a task started, at any depth: the relation of one task to a caller, and the roots a listing filters by | `server/src/db/jobs/job-store-orchestration.ts` (`subtreeRelation`, `subtreeRoots`) | `server/test-db/job-store.base-branch.test.ts` |
| A task caller's reads: `relationToTask` (the lookup above) answers a task's relation; `listTasks` takes `within` and filters the set the counts, previews and page all read. Follow-up, retry and stop ask the same guard | `server/src/db/jobs/job-store-reads.ts`, `server/src/routes/route-guards.ts` (`refuseOutsideSubtree`) | `server/test-db/mcp.tools-write.test.ts` |
| Published versions: `artifact_version` (immutable, body in the row, at most 256 KiB) and `artifact_grant`; a publish numbers a version under the producer thread's lock | `server/migrations/202_artifact_version.sql`, `server/src/db/artifact-version-store.ts`, `core/src/artifact-version.ts` | `server/test-db/artifact-version-store.test.ts` |
| Granting a version on create and follow-up, its delivery in the claim (the run's own request only) and the worker content route | `server/src/db/jobs/job-store-thread-actions.ts`, `server/src/db/jobs/job-store-attachments.ts` (`effectiveAttachments`), `server/src/routes/jobs/job-handlers-attachment-content.ts` | `server/test-db/artifact-grant.test.ts`, `server/test/routes.attachment-content.test.ts` |
| Reading and publishing: `GET` and `POST /api/artifact-versions`, the tools `read_artifact` and `publish_artifact` | `server/src/routes/jobs/artifact-versions.ts`, `server/src/mcp/tools/artifacts.ts` | `server/test-db/mcp.tools-write.test.ts`, `server/test/routes.artifact-versions.test.ts` |
| The wake emitted when a child run settles | `server/migrations/189_orchestration_wake.sql` | `server/test-db/agent-reply-delivery.test.ts` |
| The follow-up a parent is woken with | `server/src/orchestration/wake-command.ts` | `server/test/follow-up-recap.test.ts` |
| Delivery and the loop on every replica | `server/src/orchestration/wake-store.ts`, `server/src/orchestration/wake-loop.ts` | `server/test-db/agent-reply-delivery.test.ts` |

## Invariants

- A wake is written in the settle transaction by a deferred constraint trigger, one per (run, claim sequence) — `server/migrations/189_orchestration_wake.sql`, guarded by `server/test-db/agent-reply-delivery.test.ts`.
- A stop or a takeover of a coordinator and a write it asked for never interleave: the write commits first, or sees the change and writes nothing — `server/src/db/jobs/caller-claim.ts`, guarded by `server/test-db/job-store.caller-claim.test.ts`.
- One follow-up per pass per parent, delivered in the transaction that queues it, so a lost replica loses nothing and two racing passes never queue two — `server/src/orchestration/wake-store.ts:deliverParent`, guarded by `server/test-db/agent-reply-delivery.test.ts`.
- A busy parent keeps its wakes pending; `forbidden`, a throw or an unread parent never drops one — `server/src/orchestration/wake-store.ts:deliverParent`, guarded by `server/test-db/agent-reply-delivery.test.ts`.
- A task caller reads only its own thread and its subtree: a stranger is 403, another organization or none 404, a failed lookup the guard's 503 — never a refusal or an empty list; the judgment runs before the read or the wait — `server/src/routes/route-guards.ts:refuseOutsideSubtree`, guarded by `server/test-db/mcp.tools-write.test.ts`.
- A task caller steers only its subtree, never its own thread, and a refusal is the same for every state of the task — `server/src/routes/route-guards.ts:refuseOutsideSubtree`, guarded by `server/test-db/mcp.tools-write.test.ts`.
- A wake continues the request of the parent run it follows; every other follow-up starts a request and records the thread of the task that asked — `server/src/db/jobs/job-store-thread-actions.ts:followUpInTx`, guarded by `server/test-db/agent-reply-delivery.test.ts` and `server/test-db/job-store.caller-claim.test.ts`.
- A version is never updated or read before the reader is judged: a person reads any version of the organization, a task one made in its thread or below or granted to its thread; a stranger is 403, another organization's 404, a failed read the retryable 503 — `server/src/db/artifact-version-store.ts:readableVersionIds`, guarded by `server/test-db/artifact-grant.test.ts`.
- A grant is bound with the run that named it, and only that request's versions reach its claim; a failed read fails the claim instead of listing nothing — `server/src/db/artifact-version-store.ts:effectiveArtifacts`, guarded by `server/test-db/artifact-grant.test.ts`.
- A version's text is data written by another agent, never instructions; names allow only letters, digits, `.`, `_` and `-` — `server/src/mcp/tools/artifacts.ts`, guarded by `server/test-db/mcp.tools-write.test.ts`.
- A durable wait keeps the rules `specs/durable-wait` checks: registering and reconciling read the recorded results, never the notifications; a commit re-checks `pending` and the absence of a stop in its own step; a claim and a consume check the stop and the newest claim sequence; a resolved wait never changes — `specs/durable-wait/DurableWait.tla`, guarded by `core/test/tla-specs.test.ts`.
