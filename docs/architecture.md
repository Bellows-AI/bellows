# Architecture

The hub: what each package is, how a measurement reaches a panel, and where the detail lives.

| Package | Role |
| --- | --- |
| `core/` | Telemetry aggregation, ranges, shared types. No I/O, no dependencies. |
| `server/` | Fastify API: telemetry store, GitHub App credential and repo list, job/workspace/env/auth stores, static SPA hosting. |
| `web/` | Vite + React 19 SPA, polls `/api/stats` and `/api/tasks`. |
| `plugins/agent-telemetry/` | Installable Claude Code plugin; reports `session -> (repo, branch)`. |
| `plugins/dev-toolkit/` | Installable Claude Code plugin: the environment-agnostic fix practice both runner images bake and the `factory-fix` wrapper routes to. |
| `driver/` | Claims jobs from the board over HTTP and runs one runner per job. |
| `cli/` | Board CLI: HTTP client that queues and inspects tasks. |

Data flow: agent → OTEL collector → `POST /api/otlp/v1/metrics` → `flattenMetrics()` → PostgreSQL
(`metric_point`, `session_branch`) → `createPostgresTelemetryClient()` → `TelemetryInput` →
`filterTelemetryInput()` → `telemetryStats()` → `{ telemetry, tasks, meta }` → panels.

| Concern | Code | Test |
| --- | --- | --- |
| Boot wiring, start order; `buildApp` = `createBaseApp` + `areas/*` | `server/src/main.ts`, `app-base.ts`, `areas/` | `harness-app.ts` drives `buildApp`, `harness-area.ts` one area |
| Graceful shutdown: `start()` returns `{ close }`; SIGTERM/SIGINT run it under one 10 s deadline (abort the long-polls via `request.closing`, `app.close()`, settle every loop's pass, end both pools) and exit 0, or 1 on overrun | `server/src/shutdown.ts`, `interval-loop.ts`, `app.ts`, `index.ts` | `server/test-db/shutdown.test.ts`, `server/test/shutdown.test.ts`, `server/test/interval-loop.test.ts` |
| Per-org runtimes (repo source, telemetry, stats cache, stores) | `server/src/orgs.ts`, `server/src/areas/stores/` | `server/test/orgs.test.ts` |
| `JobStore` is the intersection of one interface per concern, each beside its implementation; a handler asks `storeFor<keyof JobQuestionStore>` for the slice it calls; the value-import edges that keep `vitest related` narrow | `server/src/db/jobs/job-store-types.ts`, `server/src/routes/jobs/job-context.ts`, `server/src/routes/route-guards.ts` | `server/test/job-store-slices.test.ts`, `server/test/import-boundaries.test.ts` |
| Test reach per package and the area cycles stay under a ceiling that only moves down; a lower area never imports the area built on it | `scripts/import-graph-budget.json`, `scripts/import-graph.mjs`, `server/test/helpers-reach.ts` | `core/test/blast-radius.test.ts`, `server/test/import-boundaries.test.ts` |
| Read-time aggregation and the cache slot | `server/src/stats-service.ts`, `server/src/cache.ts` | `server/test/routes.stats.get.test.ts` |
| Telemetry sources (`postgres`/`fixture`/`off`) | `server/src/telemetry/client.ts` | `server/test/telemetry.fixture-client.test.ts` |
| Installation token, repo listing, repo source | `server/src/github/app-token.ts`, `app-client.ts`, `repo-source.ts` | `server/test/github.app-token.test.ts`, `server/test/repo-source.test.ts` |
| Range parsing, filtering, bucketing | `core/src/range.ts` (`parseRange` lives in `server/src/routes/stats.ts`) | `core/test/range.test.ts` |
| The shared payload contract the SPA imports | `core/src/types.ts` | `core/test/metrics.invariants.test.ts` |
| The SPA's request layer: every `web/src/api` fetch is `request()` (401 to the gate once, refusal parsed, a non-JSON or mis-shaped body an error, a throw a message); every poll is `usePoll` (abortable chain, URL-keyed answer, visibility refetch); no query library | `web/src/api/request.ts`, `web/src/api/usePoll.ts`, `web/src/api/unauthenticated.ts` | `web/test/request.dom.test.tsx`, `web/test/usePoll.dom.test.tsx` |

Then: [api.md](api.md) · [auth.md](auth.md) · [organizations.md](organizations.md) ·
[repos.md](repos.md) · [configuration.md](configuration.md) · [date-range.md](date-range.md) ·
[jobs.md](jobs.md) · [metrics.md](metrics.md) · [persistence.md](persistence.md) ·
[telemetry.md](telemetry.md) · [workspace.md](workspace.md) · [limits.md](limits.md).

## Invariants

- **Aggregation is read-time, over one read.** The cache slot holds the whole fetched
  `TelemetryInput`; every range and scope re-filters it, so no cache key names a range and a scope
  switch never refetches. `server/test/routes.stats.scope.test.ts`.
- **`buildApp` does not `listen`** — that is what lets `server/test/` drive the whole app
  in-process with `app.inject()` and stubbed clients.
- **Every module in `core/src` is exported by exactly one `core/src/entries/<x>.ts`** (`contract`, `batch`, `usage`,
  `integrations`), and consumers import `@factory-ai/core/<x>`; a file in no entry is "no exported member".
  `core/test/core-index.test.ts`.
- **The session id is the only join key** between a metric and a checkout:
  `OTEL_METRICS_INCLUDE_SESSION_ID` must stay true, or every session reads as hook-less. A session
  counts only when its repo (the hook's report, else the board execution's) is in the list; the other outcomes are named buckets,
  never drops ([repos.md](repos.md)).
- **Polling is the authority; no notification is load-bearing.** A webhook, a kick or a heartbeat answer
  only makes convergence faster; each has a periodic read behind it, and the source holds no
  `pg_notify`, `LISTEN` or Kubernetes watch. `core/test/polling-authority.test.ts`,
  `server/test-db/pr-follow.test.ts`, `server/test/batch-reconciler.test.ts`,
  `server/test-db/job-store.settle.test.ts`, `driver/test/loop/`.
- Metric definitions live in `../factory-stats/SPEC.md`, outside this repo.
- **`driver/src` areas depend one way**: `board`, `publish`, `review`, `services` (root leaf modules only), then `gates`,
  `supervisor`, `transcript`, `runner-plan`, then `docker`, `k8s`, `loop` (never importing one another); an upward value
  import fails lint — `lint/no-cross-package-imports.grit`, `core/test/blast-radius.test.ts`.
