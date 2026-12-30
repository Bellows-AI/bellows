# Specs

TLA+ models of the board/driver protocols, checked in-process by the `tla` package on every `npm test`.

| Concern | Code | Test |
| --- | --- | --- |
| Claim, lease, takeover, the driver's own lease clock: one live holder per row | `specs/lease/Lease.tla` models `driver/src/loop/loop-lease.ts`, `driver/src/loop/loop-run.ts`, `server/src/db/jobs/job-store-claim.ts`, `job-store-worker.ts`, `job-store-run-control.ts` | `core/test/tla-specs.test.ts` |
| Task volumes: adopt, restore, checkpoint and the reaper's delete: the newest work stays on a volume or in the checkpoint | `specs/task-volume/TaskVolume.tla` models `driver/src/reaper.ts`, `driver/src/transcript/reaper-export.ts`, `driver/src/task-restore.ts`, `driver/src/k8s/k8s-reaper.ts`, `k8s-task-volume.ts`, `server/src/db/jobs/job-store-reads.ts` | `core/test/tla-specs.test.ts` |
| OAuth refresh lineage: a spent token is never presented again, a working grant never revoked | `specs/grant-lineage/GrantLineage.tla` models `server/src/integrations/grant-lineage.ts`, `lineage-claims.ts`, `lineage-commit.ts`, `lineage-recovery.ts`, `lineage-destroy.ts`, `operation-fence.ts`, `server/src/db/connection-revocation.ts` | `core/test/tla-specs.test.ts` |
| The task branch: a push never discards a commit its checkout never held | `specs/publish/Publish.tla` models `driver/src/publish/publish-pr.ts`, `publish-stale.ts`, `publish-reconcile.ts` | `core/test/tla-specs.test.ts` |
| Takeover of a running group: one agent per checkout, no run swept unread, questions reach the new holder | `specs/takeover/Takeover.tla` models `driver/src/scripts/supervisor.cjs`, `driver/src/supervisor/supervisor-plan.ts`, `driver/src/loop/loop-adopt.ts`, `loop-conclusion.ts`, `driver/src/k8s/k8s-adopt.ts`, `k8s-reaper.ts`, `driver/src/reaper.ts` | `core/test/tla-specs.test.ts` |
| Requirements contract for task volume ownership: sources, inputs, events, actions, assumptions, guarantees, the decision table and the open questions | `specs/task-volume/requirements.yaml`, checked by `scripts/spec-requirements.mjs` | `core/test/spec-requirements.test.ts` |
| Requirements contract for task delegation: which running task the board admits, what a coordinator or a task may start, steer and read, what a subtask may not, and what a stop, an archive or a removal takes with it | `specs/task-delegation/requirements.yaml`, checked by `scripts/spec-requirements.mjs` | `core/test/spec-requirements.test.ts` |
| The decision table of every contract, asked of Z3: no input without a row, no two rows that disagree, no row out of reach, no row against a guarantee or a scenario | `scripts/spec-solve.mjs` | `core/test/spec-solve.test.ts` |
| The task volume contract's `eventually` (R7) as a game against the environment: which assumptions the deletion needs, and a play that avoids it without each | `scripts/spec-realize.mjs` | `core/test/spec-realize.test.ts` |
| Durable wait (built, 210): one continuation per wait, no early wake of "all", no claim or resume after a stop, a due wait eventually resolved under fair reconcile | `specs/durable-wait/DurableWait.tla` models `server/src/orchestration/wake-store.ts`, `wake-loop.ts`, `wait-pass.ts`, `continue-parent.ts`, `server/src/db/task-wait-store.ts`, `caller-claim.ts`, `job-store-claim.ts`, `job-store-run-control.ts` | `core/test/tla-specs.test.ts` |
| Spec registry: every `specs/<name>/` directory, its mutants and the code it models | `core/test/tla-specs.test.ts` (`SPECS`) | `core/test/tla-specs.test.ts` |

## Invariants

- Each spec has a `Safe.cfg` that must pass and mutant configs that each switch one known-bad code path on and
  must break a named invariant; a mutant that passes means the spec lost its teeth — `core/test/tla-specs.test.ts`.
- A spec names the code it models by path in `SPECS`, so `npm run test:changed` selects the suite when that code
  changes — `scripts/test-changed.mjs` (tests that read a changed file by path).
- The rule a safe config checks is the rule the code runs (the lease renews from a beat's send time) —
  `core/test/tla-specs.test.ts`.
- A counterexample trace is reproduced as a fast integration test before a fix, never fixed from the trace alone
  (AGENTS.md: integration tests first).
- A contract quotes its sources word for word, so rewording a quoted sentence fails the suite until the contract is
  read again; a `then` beside `open` is today's behaviour, not a decision; a question with `decided` binds even where
  the code is behind; `review: pending` means the owner has not approved the table —
  `node scripts/spec-requirements.mjs specs/task-volume/requirements.yaml` lists all three.
- The checker refuses duplicate ids, dangling references and any condition but `input: value`; conflicting or missing
  rules are the solver's, `node scripts/spec-solve.mjs specs/task-volume/requirements.yaml` — `core/test/spec-requirements.test.ts`.
- The solver exits 0 only when every question is answered: 1 is a finding with its input and rule ids, 2 an invalid
  contract, 3 a solver that gave up. A row with several actions is a choice left open on purpose; a combination that
  cannot occur is an assumption with `excludes`, never a missing row — `core/test/spec-solve.test.ts`.
- `node scripts/spec-realize.mjs specs/task-volume/requirements.yaml` exits 0 only when the decision table reaches the
  deletion under the assumptions R7 names. It is written for that contract: a reworded assumption or another
  `eventually` exits 2 until the game is read again — `core/test/spec-realize.test.ts`.
- The game holds R7's `when` for the whole play: a queued follow-up makes the thread live, so R3 keeps the volume and R7
  promises nothing until that job ends — `scripts/spec-realize.mjs`.
- No script checks a scenario's `after`, the order of listing, stamp and delete (A1, A5, A6; the TLA+ model has it), or
  how long anything takes. While the game stays this small and its solver is checked independently, the pilot needs no
  dedicated realizability checker; playing another contract's `eventually`, or one that spans the reaper and a claim,
  calls for a new look at one — `scripts/spec-realize.mjs`, `core/test/spec-realize.test.ts`.
- `z3-solver` is pinned to one exact version, and its work is capped in solver steps, not seconds —
  `core/test/spec-solve.test.ts`.
- `tla` pulls `@typescript/typescript6`, whose `@typescript/old` alias would take `node_modules/.bin/tsc`; the
  root `overrides` pins it to the repo's TypeScript — `package.json`.
- A passing check covers only the bounds in its config (`MaxT`, `MaxClaims`, two drivers): bigger bounds are a
  manual run, `npx tla specs/<name>/<Module>.tla -config <cfg> -workers auto`.
- `specs/durable-wait` is the one spec that checks a temporal property: `Fair.cfg` (`PROPERTY Eventually`) holds under weak
  fairness of reconcile, and `DropsEarlyFair.cfg` must end in a `liveness-violation`. Fairness is an assumption of the
  model, never checked against the code; `NotStuck` is the same condition as an invariant — `core/test/tla-specs.test.ts`.
