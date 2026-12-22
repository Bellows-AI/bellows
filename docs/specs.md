# Specs

TLA+ models of the board/driver protocols, checked in-process by the `tla` package on every `npm test`.

| Concern | Code | Test |
| --- | --- | --- |
| Claim, lease, takeover, the driver's own lease clock: one live holder per row | `specs/lease/Lease.tla` models `driver/src/loop/loop-lease.ts`, `driver/src/loop/loop-run.ts`, `server/src/db/jobs/job-store-claim.ts`, `job-store-worker.ts`, `job-store-run-control.ts` | `core/test/tla-specs.test.ts` |
| Task volumes: adopt, restore, checkpoint and the reaper's delete: the newest work stays on a volume or in the checkpoint | `specs/task-volume/TaskVolume.tla` models `driver/src/reaper.ts`, `driver/src/transcript/reaper-export.ts`, `driver/src/task-restore.ts`, `driver/src/k8s/k8s-reaper.ts`, `k8s-task-volume.ts`, `server/src/db/jobs/job-store-reads.ts` | `core/test/tla-specs.test.ts` |
| OAuth refresh lineage: a spent token is never presented again, a working grant never revoked | `specs/grant-lineage/GrantLineage.tla` models `server/src/integrations/grant-lineage.ts`, `lineage-claims.ts`, `lineage-commit.ts`, `lineage-recovery.ts`, `lineage-destroy.ts`, `operation-fence.ts`, `server/src/db/connection-revocation.ts` | `core/test/tla-specs.test.ts` |
| The task branch: a push never discards a commit its checkout never held | `specs/publish/Publish.tla` models `driver/src/publish/publish-pr.ts`, `publish-stale.ts`, `publish-reconcile.ts` | `core/test/tla-specs.test.ts` |
| Takeover of a running group: one agent per checkout, no run swept unread, questions reach the new holder | `specs/takeover/Takeover.tla` models `driver/src/scripts/supervisor.cjs`, `driver/src/supervisor/supervisor-plan.ts`, `driver/src/loop/loop-adopt.ts`, `loop-conclusion.ts`, `driver/src/k8s/k8s-adopt.ts`, `k8s-reaper.ts`, `driver/src/reaper.ts` | `core/test/tla-specs.test.ts` |
| Spec registry: every `specs/<name>/` directory, its mutants and the code it models | `core/test/tla-specs.test.ts` (`SPECS`) | `core/test/tla-specs.test.ts` |

## Invariants

- Each spec has a `Safe.cfg` that must pass and mutant configs that each switch one known-bad code path on and
  must break a named invariant; a mutant that passes means the spec lost its teeth — `core/test/tla-specs.test.ts`.
- A spec names the code it models by path in `SPECS`, so `npm run test:changed` selects the suite when that code
  changes — `scripts/test-changed.mjs` (tests that read a changed file by path).
- The rule a safe config checks is the rule the code runs (the lease renews from a beat's send time) —
  `core/test/tla-specs.test.ts`.
- **Exceptions, open: three safe configs are stricter than the code.** Each of these mutants is what the code does
  today; the fix closes the gap and removes its line here:
  - `specs/task-volume/StaleRestore.cfg` (BEL-931): `planTaskVolume` in `driver/src/task-restore.ts` replaces an
    unschedulable volume from any complete checkpoint, even one older than the work on it.
  - `specs/task-volume/LateDelete.cfg` (BEL-932): `deleteNamed` in `driver/src/k8s/k8s-reaper.ts` checks the uid, not
    whether a claim adopted the volume since the last read.
  - `specs/grant-lineage/DropKeepsActive.cfg` (BEL-933): `dropped` in `server/src/integrations/lineage-commit.ts`
    leaves the grant active on a token the refresh spent.
  - `specs/grant-lineage/StaleRevoke.cfg` (BEL-934): `revokeRefused` in `server/src/integrations/grant-lineage.ts`
    revokes without checking its claim.
  - `specs/publish/BareLease.cfg` (BEL-935): `pushRecorded` in `driver/src/publish/publish-pr.ts` trusts a tracking ref
    any fetch moves.
- A counterexample trace is reproduced as a fast integration test before a fix, never fixed from the trace alone
  (AGENTS.md: integration tests first).
- `tla` pulls `@typescript/typescript6`, whose `@typescript/old` alias would take `node_modules/.bin/tsc`; the
  root `overrides` pins it to the repo's TypeScript — `package.json`.
- A passing check covers only the bounds in its config (`MaxT`, `MaxClaims`, two drivers): bigger bounds are a
  manual run, `npx tla specs/<name>/<Module>.tla -config <cfg> -workers auto`.
