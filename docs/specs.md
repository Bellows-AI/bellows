# Specs

TLA+ models of the board/driver protocols, checked in-process by the `tla` package on every `npm test`. The
requirements contracts beside them: [requirements-contracts.md](requirements-contracts.md).

| Concern | Code | Test |
| --- | --- | --- |
| Claim, lease, takeover, the driver's own lease clock: one live holder per row | `specs/lease/Lease.tla` models `driver/src/loop/loop-lease.ts`, `driver/src/loop/loop-run.ts`, `server/src/db/jobs/job-store-claim.ts`, `job-store-worker.ts`, `job-store-run-control.ts` | `core/test/tla-specs.test.ts` |
| Task volumes: adopt, restore, checkpoint and the reaper's delete: the newest work stays on a volume or in the checkpoint | `specs/task-volume/TaskVolume.tla` models `driver/src/reaper.ts`, `driver/src/transcript/reaper-export.ts`, `driver/src/task-restore.ts`, `driver/src/k8s/k8s-reaper.ts`, `k8s-task-volume.ts`, `server/src/db/jobs/job-store-reads.ts` | `core/test/tla-specs.test.ts` |
| OAuth refresh lineage: a spent token is never presented again, a working grant never revoked | `specs/grant-lineage/GrantLineage.tla` models `server/src/integrations/grant-lineage.ts`, `lineage-claims.ts`, `lineage-commit.ts`, `lineage-recovery.ts`, `lineage-destroy.ts`, `operation-fence.ts`, `server/src/db/connection-revocation.ts` | `core/test/tla-specs.test.ts` |
| The task branch: a push never discards a commit its checkout never held | `specs/publish/Publish.tla` models `driver/src/publish/publish-pr.ts`, `publish-stale.ts`, `publish-reconcile.ts` | `core/test/tla-specs.test.ts` |
| Takeover of a running group: one agent per checkout, no run swept unread, questions reach the new holder | `specs/takeover/Takeover.tla` models `driver/src/scripts/supervisor.cjs`, `driver/src/supervisor/supervisor-plan.ts`, `driver/src/loop/loop-adopt.ts`, `loop-conclusion.ts`, `driver/src/k8s/k8s-adopt.ts`, `k8s-reaper.ts`, `driver/src/reaper.ts` | `core/test/tla-specs.test.ts` |
| Durable wait (built, 210): one continuation per wait, no early wake of "all", no claim or resume after a stop, a due wait eventually resolved under fair reconcile | `specs/durable-wait/DurableWait.tla` models `server/src/orchestration/wake-store.ts`, `wake-loop.ts`, `wait-pass.ts`, `continue-parent.ts`, `server/src/db/task-wait-store.ts`, `caller-claim.ts`, `job-store-claim.ts`, `job-store-run-control.ts` | `core/test/tla-specs.test.ts` |
| Mutants of the task volume model: each must break a rule or lose a scenario of the contract, or be proved equivalent | `plugins/dev-toolkit/skills/spec-contract/scripts/spec-mutants.mjs`, `specs/task-volume/mutants.yaml` | `core/test/spec-mutants.test.ts` |
| Spec registry: every `specs/<name>/` directory, its mutants and the code it models | `core/test/tla-specs.test.ts` (`SPECS`) | `core/test/tla-specs.test.ts` |

## Invariants

- Each spec has a `Safe.cfg` that must pass and mutant configs that each switch one known-bad code path on and
  must break a named invariant; a mutant that passes means the spec lost its teeth — `core/test/tla-specs.test.ts`.
- `specs/task-volume/README.md` has the race the model replays, its state counts, limits and gaps to the code; the
  cleanup of an unused thread is a temporal property under stated fairness — `core/test/tla-specs.test.ts`.
- A spec names the code it models by path in `SPECS`, so `npm run test:changed` selects the suite when that code
  changes — `scripts/test-changed.mjs` (tests that read a changed file by path).
- The rule a safe config checks is the rule the code runs (the lease renews from a beat's send time) —
  `core/test/tla-specs.test.ts`.
- A counterexample trace is reproduced as a fast integration test before a fix, never fixed from the trace alone
  (AGENTS.md: integration tests first).
- An expectation in `mutants.yaml` cites the contract and uses no definition of the model. A mutant that survives means
  a missing expectation or an equivalent edit, which the runner proves by comparing definitions; never fit an
  expectation to a mutant — `plugins/dev-toolkit/skills/spec-contract/scripts/spec-mutants.mjs`, `core/test/spec-mutants.test.ts`.
- `tla` pulls `@typescript/typescript6`, whose `@typescript/old` alias would take `node_modules/.bin/tsc`; the
  root `overrides` pins it to the repo's TypeScript — `package.json`.
- A passing check covers only the bounds in its config (`MaxT`, `MaxClaims`, two drivers): bigger bounds are a
  manual run, `npx tla specs/<name>/<Module>.tla -config <cfg> -workers auto`.
- `specs/durable-wait` checks a temporal property too: `Fair.cfg` (`PROPERTY Eventually`) holds under weak
  fairness of reconcile, and `DropsEarlyFair.cfg` must end in a `liveness-violation`. Fairness is an assumption of the
  model, never checked against the code; `NotStuck` is the same condition as an invariant — `core/test/tla-specs.test.ts`.
