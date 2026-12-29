# Orchestration

How a task that started other tasks is linked to them, capped, and woken when they settle.

| Concern | Code | Test |
| --- | --- | --- |
| The parent link and the depth and fan-out caps | `server/migrations/188_job_orchestrator.sql`, `server/src/db/jobs/job-store-orchestration.ts` | `server/test-db/job-store.base-branch.test.ts` |
| A task caller's create, follow-up, retry and stop hold its own claim in the writing transaction | `server/src/db/jobs/caller-claim.ts`, `server/src/error-handler.ts` (403, or a retryable 503) | `server/test-db/job-store.caller-claim.test.ts`, `server/test-db/mcp.tools-write.test.ts` |
| What a task started, at any depth: the relation of one task to a caller, and the roots a listing filters by | `server/src/db/jobs/job-store-orchestration.ts` (`subtreeRelation`, `subtreeRoots`) | `server/test-db/job-store.base-branch.test.ts` |
| A task caller's reads: `relationToTask` (the lookup above) answers a task's relation; `listTasks` takes `within` and filters the set the counts, previews and page all read. Follow-up, retry and stop ask the same guard | `server/src/db/jobs/job-store-reads.ts`, `server/src/routes/route-guards.ts` (`refuseOutsideSubtree`) | `server/test-db/mcp.tools-write.test.ts` |
| The wake emitted when a child run settles | `server/migrations/189_orchestration_wake.sql` | `server/test-db/agent-reply-delivery.test.ts` |
| The follow-up a parent is woken with | `server/src/orchestration/wake-command.ts` | `server/test/follow-up-recap.test.ts` |
| The stop fence (`task_stop`): a stop of a task, written in the transaction that stops its run, covers every run below created at or before it. The claim settles a covered run `stopped`, a task caller's write above a stop refuses | `server/migrations/200_task_stop.sql`, `server/src/db/jobs/task-stop-fence.ts`, `server/src/db/jobs/job-store-run-control.ts` (`recordStopFence`), `server/src/db/jobs/job-store-claim-fence.ts`, `server/src/db/jobs/caller-claim.ts` | `server/test-db/job-store.stop-below.test.ts`, `server/test-db/job-store.caller-claim.test.ts` |
| The stop cascade: every unfinished run and review below a fence is stopped, its PR waits cancelled, the fence closed; after a stop commits and in every wake pass | `server/src/orchestration/stop-cascade.ts`, `server/src/orchestration/wake-loop.ts`, `server/src/routes/jobs/job-handlers-actions.ts` | `server/test-db/stop-cascade.test.ts`, `server/test/wake-loop.test.ts` |
| Delivery and the loop on every replica | `server/src/orchestration/wake-store.ts`, `server/src/orchestration/wake-loop.ts` | `server/test-db/agent-reply-delivery.test.ts` |

## Invariants

- A wake is written in the settle transaction by a deferred constraint trigger, one per (run, claim sequence) — `server/migrations/189_orchestration_wake.sql`, guarded by `server/test-db/agent-reply-delivery.test.ts`.
- A stop or a takeover of a coordinator and a write it asked for never interleave: the write commits first, or sees the change and writes nothing — `server/src/db/jobs/caller-claim.ts`, guarded by `server/test-db/job-store.caller-claim.test.ts`.
- One follow-up per pass per parent, delivered in the transaction that queues it, so a lost replica loses nothing and two racing passes never queue two — `server/src/orchestration/wake-store.ts:deliverParent`, guarded by `server/test-db/agent-reply-delivery.test.ts`.
- A busy parent keeps its wakes pending; `forbidden`, a throw or an unread parent never drops one — `server/src/orchestration/wake-store.ts:deliverParent`, guarded by `server/test-db/agent-reply-delivery.test.ts`.
- A task caller reads only its own thread and its subtree: a stranger is 403, another organization or none 404, a failed lookup the guard's 503 — never a refusal or an empty list; the judgment runs before the read or the wait — `server/src/routes/route-guards.ts:refuseOutsideSubtree`, guarded by `server/test-db/mcp.tools-write.test.ts`.
- A task caller steers only its subtree, never its own thread, and a refusal is the same for every state of the task — `server/src/routes/route-guards.ts:refuseOutsideSubtree`, guarded by `server/test-db/mcp.tools-write.test.ts`.
- A wake continues the request of the parent run it follows; every other follow-up starts a request and records the thread of the task that asked — `server/src/db/jobs/job-store-thread-actions.ts:followUpInTx`, guarded by `server/test-db/agent-reply-delivery.test.ts` and `server/test-db/job-store.caller-claim.test.ts`.
- A stop reaches every unfinished run and review below the stopped task, at any depth. A run created after the stop is never covered; a task that ends on its own writes no fence and stops nothing below — `server/src/db/jobs/task-stop-fence.ts:coveredRun`, guarded by `server/test-db/stop-cascade.test.ts`.
- The cascade closes a fence only when a fresh read finds nothing left and the revision is unchanged; a failed read stops nothing and leaves it open for the next pass — `server/src/orchestration/stop-cascade.ts`, guarded by `server/test-db/stop-cascade.test.ts`.
- A wake of a child created at or before a stop of its coordinator, or of a task above it, is dropped as `task_stopped`, so a stop is never answered by a follow-up — `server/src/orchestration/wake-store.ts:dropStoppedWakes`, guarded by `server/test-db/agent-reply-delivery.test.ts`.
- Rollout: an older replica writes no fence, claims covered runs and delivers their wakes; the cascade of a newer one still stops what it finds.
- A durable wait keeps the rules `specs/durable-wait` checks: registering and reconciling read the recorded results, never the notifications; a commit re-checks `pending` and the absence of a stop in its own step; a claim and a consume check the stop and the newest claim sequence; a resolved wait never changes — `specs/durable-wait/DurableWait.tla`, guarded by `core/test/tla-specs.test.ts`.
