# Specs

TLA+ models of the board/driver protocols, checked in-process by the `tla` package on every `npm test`.

| Concern | Code | Test |
| --- | --- | --- |
| Claim, lease, takeover, the driver's own lease clock: one live holder per row | `specs/lease/Lease.tla` models `driver/src/loop/loop-lease.ts`, `driver/src/loop/loop-run.ts`, `server/src/db/jobs/job-store-claim.ts`, `job-store-worker.ts`, `job-store-run-control.ts` | `core/test/tla-specs.test.ts` |
| Spec registry: every `specs/<name>/` directory, its mutants and the code it models | `core/test/tla-specs.test.ts` (`SPECS`) | `core/test/tla-specs.test.ts` |

## Invariants

- Each spec has a `Safe.cfg` that must pass and mutant configs that each switch one known-bad code path on and
  must break a named invariant; a mutant that passes means the spec lost its teeth — `core/test/tla-specs.test.ts`.
- A spec names the code it models by path in `SPECS`, so `npm run test:changed` selects the suite when that code
  changes — `scripts/test-changed.mjs` (tests that read a changed file by path).
- Constants a config takes from code are pinned to the code (the lease stall rule to `STALL_DIVISOR` and
  `STALL_BEATS`) — `core/test/tla-specs.test.ts`.
- A counterexample trace is reproduced as a fast integration test before a fix, never fixed from the trace alone
  (AGENTS.md: integration tests first).
- `tla` pulls `@typescript/typescript6`, whose `@typescript/old` alias would take `node_modules/.bin/tsc`; the
  root `overrides` pins it to the repo's TypeScript — `package.json`.
- A passing check covers only the bounds in its config (`MaxT`, `MaxClaims`, two drivers): bigger bounds are a
  manual run, `npx tla specs/<name>/<Module>.tla -config <cfg> -workers auto`.
