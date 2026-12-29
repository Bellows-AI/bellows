# Agents

An Agent is a saved task configuration (prompt template, optional workflow, repos, executor, skills, model) the board
starts from outside events through `invokeAgent()` and the invoke API.

| Concern | Code | Test |
| --- | --- | --- |
| Tables and constraints | `server/migrations/180_agents.sql`, `server/src/db/org-tables.ts` | `server/test-db/agent-store.test.ts` |
| Store and `snapshotOf` | `server/src/db/agents/agent-store.ts` | `server/test-db/agent-store.test.ts`, `server/test-db/job-store.agent.test.ts` |
| Write-body parser, placeholders `{{param.name}}`, parameter declaration `{ name, type: string\|integer\|boolean\|enum, required, untrusted, description?, maxLength?, pattern?, values? }`, parameter map | `server/src/routes/agent-input.ts` | `server/test/agent-input.test.ts` |
| Input check and prompt renderer with the fenced untrusted section | `core/src/agents.ts` | `core/test/agent-prompt.test.ts` |
| Routes: `GET /api/agents`, `GET /api/agents/:id` for members; `POST`, `PUT`, `PATCH` (`{ enabled }` only), `DELETE` for admins; `:id` is a uuid or a slug; launch-validation reuse | `server/src/routes/agents.ts` | `server/test/routes.agents.test.ts` |
| Invoke funnel: lock, replay, checks, one transaction; `invokeDepsOf(rt, checks)` is the entry of every channel | `server/src/agents/invoke-agent.ts`, `server/src/db/agents/agent-invoke.ts` | `server/test-db/agent-invoke.test.ts`, `server/test-db/agent-invoke-flow.test.ts` |
| Invoke and read routes, token reach | `server/src/routes/agent-invoke.ts`, `server/src/routes/agent-invoke-input.ts`, `server/src/areas/agents.ts` | `server/test/routes.agent-invoke.test.ts`, `server/test/auth.agent-invoke.test.ts`, `server/test/agent-invoke-input.test.ts` |
| Source link | `server/migrations/184_agent_invoke.sql` | `server/test-db/agent-invoke.test.ts` |
| Job columns `agent_id`, `agent_snapshot` | `server/src/db/jobs/job-store-thread-actions.ts`, `server/src/db/jobs/job-store-rows.ts` | `server/test-db/job-store.agent.test.ts` |
| Shared vocabulary and error codes; each refusal's status is in the route | `core/src/agents.ts`, `core/src/error-codes/agents.ts` | `server/test/routes.agents.test.ts` |
| Route classes | `server/src/route-class.ts` | `server/test/auth.route-class.test.ts` |
| Dashboard: Settings → Agents list and create/edit form, client-side preview | `web/src/pages/SettingsAgentPage.tsx`, `web/src/panels/AgentForm.tsx`, `web/src/agents/agent-draft.ts` | `web/test/agents-page.dom.test.tsx`, `e2e/agents.spec.ts` |
| Dashboard operate tabs: tokens, triggers, delegated connections, invocation history, Run now; task header provenance and member follow-up on agent threads | `web/src/pages/SettingsAgentTabPage.tsx`, `web/src/panels/AgentDetailHeader.tsx`, `server/src/db/jobs/job-store-thread-agent.ts` (`Job.agent`) | `web/test/agent-operate.dom.test.tsx`, `server/test-db/job-store.agent-provenance.test.ts`, `e2e/agents-operate.spec.ts` |
| Bot identity: an `app_user` of kind `agent` per agent, its membership role `agent`, credential refusal triggers, roster and removal exclusions; the actor/execution split (`executionUserOf`) and member follow-up of an agent thread | `server/migrations/181_agent_bot_identity.sql`, `server/src/db/agents/agent-bot.ts`, `server/src/db/jobs/job-store-thread-actions.ts`, `server/src/db/jobs/job-store-sql-fragments.ts` | `server/test-db/agent-bot.test.ts`, `server/test-db/job-store.agent-bot.test.ts` |
| Connection delegation: `GET/PUT/DELETE /api/agents/:id/connections[/:connectionId]` (admins write, members read), the bind rule, the claim read and the broker check | `server/src/routes/agent-connections.ts`, `server/src/db/connection-bindings.ts`, `server/src/integrations/credential-resolver.ts` | `server/test-db/agent-bot.test.ts`, `server/test/routes.agents.test.ts` |
| Read-only runs: `agent.access`, `job.access`, the claim built from nothing, what the board refuses | `server/migrations/199_read_only_runs.sql`, `server/src/db/jobs/job-store-read-only.ts` | `server/test-db/job-store.read-only.test.ts` |
| The pin of a read-only thread: which claims check out, which continue, and the record before the agent starts | `driver/src/start-pin.ts`, `driver/src/loop/loop-start-commit.ts`, `server/src/db/jobs/job-store-start-revision.ts` | `driver/test/base-branch-executors.test.ts`, `driver/test/loop-run.test.ts` |

## Invariants

- `agent_invocation` is created here and written by the invoke slice — `server/migrations/180_agents.sql`.
- `agent_thread_link` references `agent (org_id, id)` and `job (org_id, id)`, and one open link exists per agent and thread — `server/migrations/184_agent_invoke.sql`.
- `bot_user_id` names a bot of the same organization, one agent per bot (`agent_bot_fk`, `agent_bot_uk`) — `server/migrations/181_agent_bot_identity.sql`.
- `job.agent_id` and `job.agent_snapshot` are null together and copied by follow-up, retry and workflow successor, never by a takeover — `server/test-db/job-store.agent.test.ts`.
- The snapshot is versioned (`AGENT_SNAPSHOT_VERSION`) — `server/src/db/agents/agent-store.ts`.
- The workflow of an agent is organization level and the invoke path re-validates it at invoke time — `server/src/routes/agents.ts`.
- An agent with tasks or invocations is disabled (`PATCH`), not deleted — `server/src/db/agents/agent-store.ts`.
- An invocation and its task are written in one transaction or not at all — `server/test-db/agent-invoke.test.ts`.
- The source, actor and author come from the credential, never the body — `server/test/routes.agent-invoke.test.ts`.
- A repeated `dedupe_key` with the same request returns the stored invocation; a changed request is 409 — `server/test-db/agent-invoke.test.ts`.
- The HTTP preflight runs as the bot; the route ignores `Idempotency-Key` — `server/test/routes.agent-invoke.test.ts`.
- `server/src/agents/` imports nothing from `routes/`: the route passes its validators in — `core/test/blast-radius.test.ts`.
- Several invocations may name one root job — `server/migrations/180_agents.sql`.
- Untrusted parameters reach the prompt only inside the fenced section, never a workflow parameter — `core/src/agents.ts`, `core/test/agent-prompt.test.ts`.
- The bot is created, renamed and removed with its agent and holds no credential — `server/src/db/agents/agent-store.ts`, `server/test-db/agent-bot.test.ts`.
- An agent task runs as its bot while `created_by` is the actor — `server/test-db/job-store.agent-bot.test.ts`.
- A disabled agent keeps its bot, so its running threads recover — `server/test-db/job-store.agent-bot.test.ts`.
- A delegation lends only the admin's own active OAuth connection and is gone the moment it is revoked — `server/src/db/agents/agent-bot.ts`, `server/test-db/agent-bot.test.ts`.
- A revoked delegation is not a live binding: `bindingsOf`, `unboundProvidersInTx` and the runtime ask read the same check, so the task pauses for a connection. A bot cannot sign in, so an admin binds or dismisses its requirement, and a new delegation satisfies a waiting one — `server/src/db/connection-bindings.ts`, `web/src/panels/TaskConnect.tsx` (`actorOf`), `server/test-db/agent-bot.test.ts`, `web/test/agent-operate.dom.test.tsx`.
- The database decides a run's access, whatever the insert says: a row takes its thread root's, a root its replay source's, its reviewed run's or its agent's, and it never changes — `server/migrations/199_read_only_runs.sql`, `server/test-db/job-store.read-only.test.ts`.
- A read-only run is offered only to a driver that sends `readOnlyRuns: true` when it claims, a takeover included; until one polls, the task stays queued with no attempt spent — `server/src/db/jobs/job-store-claim.ts`, `driver/src/board/board.ts`.
- A write that names no `access` keeps the stored one, so a client that does not know it never makes a read-only agent writable; `read` beside a workflow is refused — `server/src/routes/agent-input.ts`, `server/src/db/agents/agent-store.ts`, `server/test-db/agent-store.test.ts`.
- An invocation's `revision` (read-only agents only) is the root's `start_revision` from creation, and counts in the fingerprint only when named — `server/src/agents/invoke-agent.ts`, `server/src/db/agents/agent-invoke.ts`, `server/test-db/agent-invoke.test.ts`.
- A read-only thread stays on `job.start_revision` of its root: a follow-up, retry, reclaim or replay checks out there or restores the tree, never a newer commit. No recorded commit means no agent of the thread ever started, because setup waits until the board confirms the record — `driver/src/start-pin.ts`, `driver/src/task-restore.ts`, guarded by `driver/test/base-branch-executors.test.ts`.
- Until the agent starts, only a known typed refusal ends a read-only run (`startFaultHalt`, the one decision): a listed `kind`, the board's `BAD_BODY`, a commit that differs from the recorded one, a refused start. Anything else, a throw included, hands the attempt back `deferred`: claimable again after `BLOCKED_RETRY_SECONDS`, inside the interruption budget, so an outage of ten minutes is survived and an endless one ends the task naming the checkout — `driver/src/loop/loop-start-commit.ts`, `driver/test/base-branch-executors.test.ts`.
- A read-only thread's first checkout keeps a tree an interrupted attempt left and reports its commit (`KEEP_TREE`); an empty repository is refused as `empty_repository` — `driver/src/scripts/task-checkout.cjs`, `driver/test/scripts-task-checkout.test.ts`.
