# AGENTS.md

What applies to every task: the commands, the build coupling, and the map to `docs/`. The code and
the tests are the source of truth — `docs/` is an index to them, one file per concern, each a table
of concern → code → test. Read the matching file before you touch the code it covers.

Under initial construction: **no backward compatibility.** No deprecation shims, no migration
aliases, no preserved payload or config shapes. Update the callers and delete the old path in the
same change.

**Bellows is a platform: it provides primitives, infrastructure and security, and does not prescribe how
to work.** Approvals, review rounds, required roles, fixed stages and what an answer has to look like
belong to the skills a repository defines and to the agent harness (Claude Code, OpenCode). Never build
them into the board, the driver or a tool: add the primitive a skill needs instead. Avoid restrictions.
One belongs in the product only when security needs it (credentials, access, isolation between tasks and
organizations) or the infrastructure does (no lost work, shared capacity), and the change that adds it
says which.

**Kubernetes is the primary executor; docker is for development and a dedicated single-tenant VM
([docs/docker-vm-runbook.md](docs/docker-vm-runbook.md)).** Anything built for the docker executor — runner
behavior, gates, services, publish/sync, env forwarding, any `RUNNER_*` feature — lands its kubernetes
counterpart in the same change. A capability that genuinely cannot be ported is stated as a limit in
`docs/kubernetes-limits.md` and pinned by `driver/test/k8s-docs.test.ts`, never left as a refusal message.
Touching `driver/`? Ask what it does to `EXECUTOR=kubernetes`.

**Infrastructure loss interrupts a task; it never loses one.** Nodes are reclaimed (spot
interruptions, drains, consolidation, rebalancing), and the driver, a runner or a service pod can
vanish at any step. Every runtime change answers how the task recovers from that: the next claim
adopts what survived under a new claim sequence instead of sweeping it, a lost runner resumes its
session and checkout rather than restarting, a lost service is recreated, and an infrastructure
loss is recorded apart from a run failure, never ending a task `dead` while recoverable state
exists. Avoiding disruption (node pinning, do-not-disrupt) is a mitigation, not the recovery.

**An unconfirmed read never licenses a delete or a negative verdict.** A failed, timed-out, empty, null
or malformed answer is inconclusive: the caller leaves the run alone instead of sweeping it, ending it
or reporting it gone. `lint/no-silent-empty-read.grit`, `driver/test/k8s-read-faults.test.ts`,
`driver/test/docker-read-faults.test.ts`.

**A task reaches a credentialed service only through the credential gateway.** A new integration or
agent tool is a gateway route authenticated by the attempt's gateway token: never a board route the
runner calls with its lease token, never a credential handed to the runner. Environment secrets are the
one exception. [docs/gateway.md](docs/gateway.md), `server/src/gateway/gateway-route.ts`.

**Prototype, debug and fix against integration tests; the real lanes are the final touch.** Reproduce
a bug, and iterate on a fix, in a seconds-long test that runs the real modules together with only the
outermost boundary faked and its timers compressed — the real supervisor against a fake driver
endpoint (`driver/test/supervisor.test.ts`), the real store against a disposable database
(`server/test-db/`). A failure first seen in `scripts/test-jobs.sh` or `scripts/test-k8s.sh` gets
such a test before the next lane run; a lane is rerun to confirm a fix, never to search for a cause.

**Every UI change follows the `antislop` skill** (`.claude/skills/antislop/SKILL.md`): its ten checks apply to the
plan or mockup and again to the finished screenshots, and the PR body reports them under `## Antislop`.

**Touching the frontend means running the e2e suite.** A change under `web/src` — a component,
panel, page, style, label or `aria-*` name — or to a payload a panel renders runs
`npm run verify:ui` before it ships, and every failure is fixed in the same change: the app if it
regressed, the spec if the UI changed on purpose. CI runs the e2e job only after merge to `main`
(`.github/workflows/ci.yml`), so a PR never catches it. Inside a Bellows task the agent's image has
no browser: run it through the on-demand `ui` gate, filtered to the specs the change touches
(`scripts/gate-ui.sh`).

**A change to user-facing behaviour updates `site/` in the same PR.** UI labels, CLI commands and
flags, MCP tools, `.bellows.yaml` and limits are documented there by hand; `server/test/site-docs.test.ts`
fails when a CLI command, an MCP tool, a `.bellows.yaml` example or the navigation drifts.

**This repo is public: anonymize every real case.** Issues, PRs, commit messages, code comments,
docs and test fixtures never name a real deployment, customer, organization, repository, ticket key,
task id, hostname or person. Describe the case in the abstract — "a multi-package node monorepo",
"a production deployment", "a task" — keeping only the evidence that matters (exit codes, timings,
error text with names stripped). Scrub before posting: GitHub keeps edit history, and a pushed
commit message needs a force-push to fix.

## Read before you touch

| Touching | Read |
| --- | --- |
| Data flow, `server/src/main.ts` wiring, fixtures | [docs/architecture.md](docs/architecture.md) |
| `core/src/telemetry.ts`, `metrics.ts`, cache/TTL constants | [docs/metrics.md](docs/metrics.md) |
| `org_id`, `005_organizations.sql`, the org selector | [docs/organizations.md](docs/organizations.md) |
| `server/src/auth/*`, `server/src/route-class.ts`, `010_auth.sql`, session cookie, worker token, route credentials | [docs/auth.md](docs/auth.md) |
| `server/src/db/connection-store.ts`, `routes/connections.ts`, `054_connections.sql`, `100_legacy_jira_tokens.sql`, `docker/skills/factory-jira/`, `web/src/panels/JiraConnections*` | [docs/connections.md](docs/connections.md), [docs/jira-app-runbook.md](docs/jira-app-runbook.md) |
| `server/src/db/connection-revocation.ts`, `server/src/integrations/account-recheck.ts`, `background-lease.ts`, `171_connection_revocation.sql` | [docs/connection-revocation.md](docs/connection-revocation.md) |
| `config.ts`, `.env.example`, compose env blocks, `server/src/github/app-*`, `offline.ts` | [docs/configuration.md](docs/configuration.md) |
| The repo list, `repo-source.ts`, `db/stored-repos.ts`, session scoping | [docs/repos.md](docs/repos.md) |
| `server/src/workspace/*`, `server/src/routes/workspace.ts`, executor profiles, task volumes | [docs/workspace.md](docs/workspace.md) |
| `driver/src/k8s/`, `EXECUTOR`, `charts/`, `scripts/test-k8s.sh` | [docs/kubernetes.md](docs/kubernetes.md), [docs/kubernetes-limits.md](docs/kubernetes-limits.md) |
| EKS installs, the EFS storage class, the pre-release cloud walk | [docs/eks-runbook.md](docs/eks-runbook.md) |
| The docker executor on a dedicated VM, `GATE_LISTEN_HOST`/`GATE_ADVERTISE_URL`, `RUNNER_NETWORK` | [docs/docker-vm-runbook.md](docs/docker-vm-runbook.md) |
| Executor/runner tests, coverage gates, `scripts/test-jobs.sh` | [docs/executor-testing.md](docs/executor-testing.md) |
| `specs/*/requirements.yaml`, `specs/*/checks.mjs`, `scripts/spec-realize.mjs`, `plugins/dev-toolkit/skills/spec-contract/` | [docs/requirements-contracts.md](docs/requirements-contracts.md) |
| `specs/` (TLA+), or the lease, claim and takeover code a spec models | [docs/specs.md](docs/specs.md) |
| `server/src/telemetry/*`, OTLP routes, SQL views, collector config | [docs/telemetry.md](docs/telemetry.md) |
| `server/src/log.ts`, `server/src/otel*.ts`, `server/src/pg-trace.ts`, `driver/src/otel*.ts`, `driver/src/log.ts` | [docs/observability.md](docs/observability.md) |
| `server/src/routes/jobs/*`, `db/jobs/*`, `006_jobs.sql`, `driver/*`, `cli/*` | [docs/jobs.md](docs/jobs.md) |
| `driver/src/gates/gate-excerpt.ts`, the gate log stream, `--last --full`, `routes/jobs/job-handlers-gate-log.ts` | [docs/gate-output.md](docs/gate-output.md) |
| `server/src/pr-follower.ts`, `db/pr-follow-store.ts`, `db/pr-lifecycle-store.ts`, `server/src/routes/webhook.ts` (merged PR close), `job_pr`, `pr_follow`, `pr_merge` | [docs/pr-follower.md](docs/pr-follower.md) |
| `server/src/db/jobs/job-store-replays.ts`, `is_replay`, `replay_of`, `REPLAY_SOURCE_*` | [docs/replays.md](docs/replays.md) |
| `agent`, `agent_invocation`, `job.access`, `199_read_only_runs.sql`, `180_agents.sql`, `server/src/db/agents/*`, `routes/agents.ts`, `core/src/agents.ts` | [docs/agents.md](docs/agents.md) |
| `env_var`, `routes/env.ts`, the claim's `env`, driver env forwarding | [docs/env.md](docs/env.md) |
| `parseRange`, `filterTelemetryInput()`, the range selector | [docs/date-range.md](docs/date-range.md) |
| `web/src/styles/`, any component, panel or page under `web/src` | [docs/design-system.md](docs/design-system.md) + [lanes](docs/design-system/) |
| `server/src/db/*`, `stats-service.ts`, migrations | [docs/persistence.md](docs/persistence.md) |
| `org_id` policies, `app.org_id`, the cross-org role and pool, `security_invoker` views | [docs/row-level-security.md](docs/row-level-security.md) |
| `server/src/secrets/*`, secret storage, `AppDeps.secrets` | [docs/secrets.md](docs/secrets.md) |
| `server/src/db/gateway-token.ts`, `attempt-of-gateway-token.ts`, `187_gateway_token.sql`, the claim's `gatewayToken`, `server/src/gateway/*`, `server/test/helpers-gateway.ts` | [docs/gateway.md](docs/gateway.md) |
| `server/src/gateway/routes/{anthropic,openai}.ts`, `server/src/gateway/model-credential.ts`, `docker/executor-common/model-relay.cjs`, the claim's model route | [docs/gateway-model.md](docs/gateway-model.md) |
| `server/src/gateway/routes/git.ts`, `server/src/gateway/github-mint.ts`, `docker/executor-common/git-gateway-credential.cjs`, the gateway's GitHub API route | [docs/gateway-github.md](docs/gateway-github.md) |
| `server/src/gateway/routes/{jira,linear}.ts`, `server/src/gateway/gateway-integrations.ts` | [docs/gateway-connections.md](docs/gateway-connections.md) |
| Any gateway control: what a route refuses, token validity, header and error scrubbing, the canary, `site/self-host/gateway.mdx` | [docs/gateway-security.md](docs/gateway-security.md) |
| `core/src/task-results.ts`, `205_request_result.sql`, `server/src/db/request-result-store.ts`, `server/src/orchestration/result-pass.ts`, `routes/jobs/request-results.ts`, `read_result`, `submit_result` | [docs/request-results.md](docs/request-results.md) |
| Plan retention, `retentionDays`, `ARTIFACTS_RETENTION_DAYS`, expiring threads, objects and telemetry | [docs/retention.md](docs/retention.md) |
| Routes, status codes, query parameters | [docs/api.md](docs/api.md) |
| `core/src/skills.ts`, `server/src/skills/*`, `server/src/db/skill-store.ts`, `128_skills.sql`, `routes/skills*.ts`, `server/src/skill-catalog.ts`, `docker/skills/`, `plugins/dev-toolkit/` | [docs/skills.md](docs/skills.md) |
| `server/src/mcp/*`, `POST /api/mcp`, MCP tools | [docs/mcp.md](docs/mcp.md) |
| `.github/workflows/*`, CI triggers, the release image build | [docs/ci.md](docs/ci.md) |
| `server/src/commerce/*`, `server/src/db/commerce-*.ts`, `095_commerce.sql`, `routes/commerce.ts`, `COMMERCE_*` | [docs/commerce.md](docs/commerce.md) |
| `core/src/notifications.ts`, `102_notification_event.sql`, `notification_event` | [docs/notifications.md](docs/notifications.md) |
| `orchestrator_root_job_id`, `orchestration_wake`, `server/src/orchestration/*`, `ORCHESTRATION_MAX_*` | [docs/orchestration.md](docs/orchestration.md), [docs/orchestration-check.md](docs/orchestration-check.md) |
| `server/migrations/204_subtask.sql`, `job.source_root_job_id`, `asked_by_job_id`, `server/src/orchestration/asker-cascade.ts`, `job-store-subtasks.ts`, `job-store-source.ts`, `start_subtask` | [docs/subtasks.md](docs/subtasks.md) |
| `server/src/db/jobs/job-store-tree.ts`, `job-store-task-trees.ts`, `job-store-task-set.ts`, `GET /api/jobs/:id/tree`, `GET /api/tasks?view=tree`, `web/src/panels/InboxTree.tsx`, `web/src/panels/TasksBelow.tsx`, `QuestionsBelow.tsx`, `web/src/api/useTaskTree.ts`, `waitsForTasks`, "Waiting for tasks" | [docs/task-tree.md](docs/task-tree.md) |
| `agent_reply`, `183_agent_reply.sql`, `core/src/agent-reply.ts`, `server/src/agent-replies/*`, `server/src/github/issue-comment.ts` | [docs/agent-replies.md](docs/agent-replies.md) |
| `agent_trigger`, `185_agent_trigger.sql`, `core/src/agent-trigger.ts`, `server/src/agents/comment-trigger.ts`, `server/src/github/trigger-client.ts` | [docs/agent-triggers.md](docs/agent-triggers.md) |
| `server/src/agents/comment-trigger.ts`, `server/src/agents/follow-up.ts`, `server/src/db/agents/agent-thread*.ts`, `agent_thread_link`, `186_agent_thread_follow_up.sql` | [docs/agent-follow-ups.md](docs/agent-follow-ups.md) |
| Bind addresses, container hardening, PAT scopes, `OTEL_LOG_*` | [docs/security.md](docs/security.md) |
| `site/` — the public user docs (Mintlify): CLI commands, MCP tools, `.bellows.yaml` examples, navigation | [site/README.md](site/README.md) |
| Reporting a number as measured | [docs/limits.md](docs/limits.md) |

Metric definitions live in `../factory-stats/SPEC.md`, outside this repo.

## Writing documentation

A doc is a map to the code: one sentence of purpose, a `| Concern | Code | Test |` table, then
`## Invariants`, within the line cap. Before editing any doc, skill or agent-home guide, read the
`doc-maintenance` skill (`.claude/skills/doc-maintenance/SKILL.md`). Two rules bind even without it:
a test that pins doc prose is the enforcement, so restore the sentence and never relax the test;
and skills and the runner agent-home guides are prompts, so preserve every directive, command and
step order. `core/test/docs-cap.test.ts` enforces the cap.

## Commands

Booting the board — `npm run dev`, `npm run dev:server`, `npm start` — needs PostgreSQL
(`docker compose up -d postgres`) and the GitHub App (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`);
either missing refuses to boot. Offline tooling boots `server/dist/offline.js`, which is code, not
a flag. `npm install`, `npm test`, `npm run typecheck`, `npm run lint` and `npm run build` need
none of it; the `DATABASE_URL=…` commands below name the database they need.

```bash
npm install
npm run dev                     # core, then API on 127.0.0.1:8080 + Vite on 5173
npm run dev:server              # tsx watch, server only
npm run dev:web                 # vite only
npm run build                   # core -> server -> web -> driver -> cli
npm start                       # server/dist/index.js (requires build)

make runners                    # build both executor images
npm run driver                  # claims jobs; needs a docker daemon and JOB_BOARD_URL
npm run dev -w cli -- job list --limit 5

npm test                        # offline: no token, no quota, no database, no docker
npm run test:changed            # iterate: suites the diff vs origin/main reaches (arg: other base; --db: server/test-db); a PR runs it in CI, main/merge queue/nightly run npm test
npm run test:executors          # focused board/driver/runner/telemetry suites
npx vitest run --project driver   # one package's in-process suites; --project spawn: the spawning files
npm run typecheck               # tsc -b: src, every <pkg>/tsconfig.test.json and e2e/tsconfig.json, then the `// @ts-check` driver scripts
npm run lint                    # biome check; npm run format / lint:fix are the fixers
npm run lint:changed            # biome on the branch's files only (vs origin/main), niced
npm run verify:ui               # real chromium; needs postgres + playwright install chromium
npm run verify:ui:nightly       # @nightly-tagged specs + the specimen; same needs, never gates a merge

DATABASE_URL=…/factory_seed npm run seed        # synthetic sessions, disposable names only
DATABASE_URL=…/factory_test  npm run test:db    # resets every table
npm run test:jobs               # all phases; real containers + scripted model, no quota
npm run test:jobs -- --phase review # focused rerun with its own fixtures; --help lists phases
npm run test:jobs -- --changed origin/main # only the phases the diff maps to (also --phase a,b)
npm run test:k8s                # helm assertions; --cluster installs into kind
npm run release                 # patch-bump VERSION, commit, tag vX.Y.Z, atomic push to main
npm run release -- --rc         # tag HEAD vX.Y.Z-rc (then -rc-2, -rc-3); images + chart, no CLI

docker compose up               # the same npm run dev against the bind-mounted tree
docker compose up -d driver     # mounts the docker socket — see docs/security.md
docker build -f docker/Dockerfile --target runtime -t factory-ai .   # what deploys

npx vitest run core/test/metrics.invariants.test.ts
npx vitest run -t 'matches on each token type'
```

Operational facts behind those:

- **Disposable database names are load-bearing.** `*_test`, `*_seed`, `*_synthetic`, `*_demo`,
  `*_e2e` are wiped without warning; `npm run test:db` refuses anything not ending `_test`, and a
  fetching process refuses a disposable name entirely. `server/test-db/harness.ts`,
  `server/test/config.*.test.ts`.
- **Run the CLI through ONE npm layer** — `npm run dev -w cli -- job …`. A second npm eats
  `--timeout`/`--json`/`--yes` as its own configuration and drops the flag silently.
  `core/test/skills.task-control.test.ts`.
- **Iterate with a job phase, validate with the full lane.** Selected `test:jobs` phases provision
  their own fixtures; standalone CLI phases skip Postgres and TypeScript builds and use at most
  two isolated workers (`--cli-workers 1` selects serial cases). Board/driver phases stay sequential.
  `--phase a,b` shares one fixture; `--changed <base>` runs the phases mapped from the diff and is
  what iteration and per-PR checks use. The full default lane runs at the end of a PR series and on
  `main`, and whenever the harness or a shared runner file changed (the map says so).
  `scripts/test-jobs.sh`, `scripts/test-jobs-changed.mjs`, `docs/executor-testing.md`.
- **Job fixtures are per run; the host is shared.** Keep separate `test:jobs` invocations serial on
  one Docker daemon, and do not recreate Postgres or prune images while a lane is active; the
  isolation rules are in [docs/executor-testing.md](docs/executor-testing.md).
- `verify:ui` needs `factory_e2e` **and** `factory_auth_e2e` to exist; Playwright boots every
  webServer whatever `--project` says. `E2E_PORT_BASE` (default 8123) and `E2E_DB_PREFIX` let two
  worktrees run at once — one checkout cannot, since both write `web/dist` and `artifacts/`.
  Screenshots land in `artifacts/ui/`: read them, a passing assertion only says the DOM was right.
  `e2e/reset-db.mjs` truncates every table but the migration ledger before each run, so a local
  run starts where CI's new database does.
- `AUTH_MODE` defaults to `none` (one local org, every route open, the loopback bind is the access
  control). `docker compose` pins `github`, uncontestable by `.env`.
- Each driver presents its own credential (`DRIVER_CREDENTIAL` or `DRIVER_CREDENTIAL_FILE`, `drv_…`); the dashboard
  stores only hashes, the first recorded from `DRIVER_CREDENTIAL_SHA256` at boot ([docs/auth.md](docs/auth.md)).
- Watch mode is tuned for low idle CPU (`isolate: false`, at most 6 forks, `**/dist/**` excluded in
  `vitest.config.ts`). Do not undo that to chase a flaky-looking failure; prefer
  `npx vitest watch core/test`. Orphaned `node (vitest N)` workers: `pkill -f 'node (vitest'`.

## Lint

`biome.json` at the root covers the five packages, `e2e/` and the root config files;
`core/test/biome.test.ts` pins the style (4-space, single quotes, semicolons, 120 columns, `es5`
trailing commas) and every carve-out. Read the config, not a summary of it — but three things it
cannot tell you:

- **Measure one rule at a time** (`--only`). A whole-config sweep reports false zeros for the
  type-aware rules: `noUnnecessaryConditions` reads 0 in a sweep and 35 under `--only`.
- **A Grit plugin that fails to compile does not fail the run** — it logs `<plugin> errored:` at
  `info` and matches nothing, so a broken ratchet looks clean. `core/test/biome.test.ts` asserts
  that message is absent. Spell paths in a plugin as an `or` of whole regexes; an alternation group
  (`(src|test)`) binds to a variable and fails to compile.
- Every disabled rule in `biome.json` was measured, not assumed. Re-enable one only together with
  the source change that retires its hits; the nursery block is where a Biome upgrade breaks first.

## Build coupling

- **`core` must be built before `server` or `web` can typecheck or run** — both resolve
  `@factory-ai/core` to `core/dist`. A stale `core/dist` reads as a source bug;
  `npm run build -w core`.
- **A new `core/src` file must be re-exported by exactly one `core/src/entries/<x>.ts`**, and `server`, `web` and
  `e2e` import the subpath they use (`@factory-ai/core/pr`, never a bare `@factory-ai/core`), or the server reports
  "module has no exported member". `core/test/core-index.test.ts`.
- **`driver/` and `cli/` import nothing from other packages, `core` included.** They are HTTP clients; a shared type
  is copied, never imported. `driver/` may depend on `@opentelemetry/*`, `@fastify/otel` and `pino`
  only; `cli/` depends on nothing. `lint/no-cross-package-imports.grit`, `driver/test/deps.test.ts`.
- All five packages are ESM with `verbatimModuleSyntax`: relative imports carry `.js`, even in
  `.tsx`.
- **Container scripts are files under `driver/src/scripts/`, never inline strings** — read via
  `import.meta.url` and passed by content, with parameters as env or argv.
  `lint/no-inline-container-scripts.grit`. `driver/package.json` copies the directory into `dist`;
  forgetting that fails only in the container.
- **`.sh` scripts are POSIX, and a script loaded as a VALUE is code** — the runner images ship
  `dash`, and the credential helper is appended to by git, so trailing whitespace matters.
  `driver/test/scripts-*.test.ts` pins the bytes that ship.
- **`server/migrations/*.sql` are not compiled by `tsc`** — `docker/Dockerfile` copies the
  directory. Forgetting that fails only in the container.
- `core/test` imports `core/src` directly, so it needs no build. The web suite renders with
  `react-dom/server`, and its `*.dom.test.tsx` files drive components under jsdom
  (`web/test/dom.tsx`): neither will tell you the SPA looks right. `npm run verify:ui` does.
</content>
