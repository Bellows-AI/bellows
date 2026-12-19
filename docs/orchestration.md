# Orchestration

How a task that started other tasks is linked to them, capped, and woken when they settle.

| Concern | Code | Test |
| --- | --- | --- |
| The parent link and the depth and fan-out caps | `server/migrations/188_job_orchestrator.sql`, `server/src/db/jobs/job-store-orchestration.ts` | `server/test-db/job-store.base-branch.test.ts` |
| The wake emitted when a child run settles | `server/migrations/189_orchestration_wake.sql` | `server/test-db/orchestration-wake.test.ts` |
| The follow-up a parent is woken with | `server/src/orchestration/wake-command.ts` | `server/test/orchestration-wake-command.test.ts` |
| Delivery and the loop on every replica | `server/src/orchestration/wake-store.ts`, `server/src/orchestration/wake-loop.ts` | `server/test-db/orchestration-wake.test.ts` |

## Invariants

- A wake is written in the settle transaction by a deferred constraint trigger, one per (run, claim sequence) — `server/migrations/189_orchestration_wake.sql`, guarded by `server/test-db/orchestration-wake.test.ts`.
- One follow-up per pass per parent, delivered in the transaction that queues it, so a lost replica loses nothing and two racing passes never queue two — `server/src/orchestration/wake-store.ts:deliverParent`, guarded by `server/test-db/orchestration-wake.test.ts`.
- A busy parent keeps its wakes pending; `forbidden`, a throw or an unread parent never drops one — `server/src/orchestration/wake-store.ts:deliverParent`, guarded by `server/test-db/orchestration-wake.test.ts`.
