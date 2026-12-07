# dev-toolkit overlay — this repository

## Issue tracker

Issue tracker: linear

## Heavy commands

- Heavy commands run as `sh HEAVY <command>`: `npm test`, `npm run typecheck`, `npm run build`, a
  directory-wide `npx vitest run <dir>`, `npx vitest run --changed`, `npm run test:changed`,
  `docker build`, `make runners` and `codex exec`. A single-file `npx vitest run <path>` and
  `npm run lint:changed` run bare.
- Lanes with fixed ports or project names run as `sh HEAVY --exclusive <command>`:
  `npm run test:jobs`, `npm run test:k8s`, `npm run verify:ui`.

The suite commands here are the focused suite (below) and `npm run typecheck`. Single file:
`npx vitest run <path>`.

`sh HEAVY npm run test:changed -- $BASE` runs all three of the following in one go: it builds core
when `core/src` changed, and maps a changed non-TypeScript file to the suites that name it.
Spawn-tier suites (`vitest.spawn-tests.json`) run only when a file they import or name changed. To
iterate on one package, `npx vitest run --project <pkg>`.

- `sh HEAVY npx vitest run --changed $BASE` — each test file whose import graph reaches a file
  changed since BASE, uncommitted work included.
- The diff touches `core/src`: `npm run build -w core`, then also
  `sh HEAVY npx vitest run server/test web/test` — they import `@factory-ai/core` from
  `core/dist`, which the graph does not follow back to `core/src`.

## Worktree proof

Prove the worktree can actually run tests before moving on: `npm run build -w core`, then one
file, `npx vitest run core/test/core-index.test.ts`. The full suite waits for the Phase 5 gate.

Build coupling to remember: `server` and `web` resolve `@factory-ai/core` to `core/dist` — if
type errors point into core, run `npm run build -w core` before hunting source bugs.

## Lanes

- `test:jobs` lanes: iterate and check a PR with `npm run test:jobs -- --changed origin/main` (or
  `--phase a,b` for a hand-picked pair); it prints the phases it chose and why, and runs the full lane
  itself when a shared file changed. The full default `npm run test:jobs` runs once at the end of a PR
  series and on `main`, not per PR. Within one slice no lane runs between commits; a runtime or
  protocol slice runs its covering `test:jobs --phase` once, before review. The kind lane
  (`test:k8s --cluster`) runs once at the end of a series, never per slice.
- **A failed lane is not rerun to find its cause.** After `test:jobs`, `test:k8s` or `verify:ui`
  fails, that lane runs again only once the plan file records one of two things. Either a test
  outside the lane that reproduces the failure — red before the fix, green after (Phase 3, RED) —
  or an environmental verdict quoting its evidence (exit 137/143, `fork: Resource temporarily
  unavailable`, an out-of-memory kill, host load far above the core count), which allows one rerun.
  The same case failing twice is never environmental: reproduce it.

In a series of slice commits, each slice runs `sh HEAVY npm run test:changed -- HEAD` — the same
mapping, limited to that slice's uncommitted work — plus `npm run typecheck`,
`npm run lint:changed` and the slice's own lane or `test:db` when the plan names one. The
branch-wide `sh HEAVY npm run test:changed -- $BASE` runs once per issue, after the last slice and
before the first review round.

When the plan touches `docker/`, `driver/src/scripts/` or anything a lane copies into a runner
image, run `sh HEAVY make runners` in WORKTREE before the first slice that runs `test:jobs` or
`test:k8s --cluster`, and again after a merge of the default branch that changed those paths.

A failure a lane (`test:jobs`, `test:k8s`) reports is reproduced this way before the lane runs
again; the lane only confirms the fix.

## Ship gate

The full `npm test` runs once, as the Phase 5 gate — never per iteration.

Style is enforced by biome — run `npm run lint:changed` before
committing (only the files the branch touched, at low CPU priority; never the whole-repo
`npm run lint`, which CI runs), and `npm run lint:changed -- --write` (or `npm run format` for pure
format drift) to settle what it flags.

- The gate: the full `sh HEAVY npm test`, `npm run typecheck` and `npm run lint:changed`, once,
  here. A failure is fixed and the gate re-run before anything is committed.

- After every merge that brought commits in — clean, fast-forward or conflict-resolved —
  re-run the full gate: `npm test`, `npm run typecheck` and `npm run lint:changed`.

## Review fixes

This repo runs CI on every PR to `main` (`.github/workflows/ci.yml`: `validate` and `test-db`);
no review bots are installed, so never wait for bot comments.

- **PR-level comments and review-summary bodies** (the skill covers line comments only): judge
  each point yourself. Fix what is real with the full Phase 3 discipline — RED test first,
  minimal fix, the focused suite + `npm run typecheck` + `npm run lint:changed` — and run one Phase 4
  reviewer round on the new diff before pushing.
