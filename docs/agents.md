# Agents

An Agent is a saved task configuration (prompt template, optional workflow, repos, executor, skills, model) the board
starts from outside events; later slices add its bot identity, `invokeAgent()` and the invoke API.

| Concern | Code | Test |
| --- | --- | --- |
| Tables and constraints | `server/migrations/180_agents.sql`, `server/src/db/org-tables.ts` | `server/test-db/agent-store.test.ts` |
| Store and `snapshotOf` | `server/src/db/agents/agent-store.ts` | `server/test-db/agent-store.test.ts`, `server/test-db/job-store.agent.test.ts` |
| Write-body parser, placeholders `{{param.name}}`, parameter declaration `{ name, type: string\|integer\|boolean\|enum, required, untrusted, description?, maxLength?, pattern?, values? }`, parameter map | `server/src/routes/agent-input.ts` | `server/test/agent-input.test.ts` |
| Input check and prompt renderer with the fenced untrusted section | `core/src/agents.ts` | `core/test/agent-prompt.test.ts` |
| Routes: `GET /api/agents`, `GET /api/agents/:id` for members; `POST`, `PUT`, `PATCH` (`{ enabled }` only), `DELETE` for admins; `:id` is a uuid or a slug; launch-validation reuse | `server/src/routes/agents.ts` | `server/test/routes.agents.test.ts` |
| Job columns `agent_id`, `agent_snapshot` | `server/src/db/jobs/job-store-thread-actions.ts`, `server/src/db/jobs/job-store-rows.ts` | `server/test-db/job-store.agent.test.ts` |
| Shared vocabulary and error codes; each refusal's status is in the route | `core/src/agents.ts`, `core/src/error-codes/agents.ts` | `server/test/routes.agents.test.ts` |
| Route classes | `server/src/route-class.ts` | `server/test/auth.route-class.test.ts` |
| Dashboard: Settings → Agents list and create/edit form, client-side preview | `web/src/pages/SettingsAgentPage.tsx`, `web/src/panels/AgentForm.tsx`, `web/src/agents/agent-draft.ts` | `web/test/agents-page.dom.test.tsx`, `e2e/agents.spec.ts` |

## Invariants

- `agent_invocation` is created here and written by the invoke slice — `server/migrations/180_agents.sql`.
- `agent_thread_link` is created by the invoke slice and references `agent (org_id, id)` and `job (org_id, id)` — `server/migrations/180_agents.sql`.
- `bot_user_id` has no foreign key until the bot-identity slice — `server/migrations/180_agents.sql`.
- `job.agent_id` and `job.agent_snapshot` are null together and copied by follow-up, retry and workflow successor, never by a takeover — `server/test-db/job-store.agent.test.ts`.
- The snapshot is versioned (`AGENT_SNAPSHOT_VERSION`) — `server/src/db/agents/agent-store.ts`.
- The workflow of an agent is organization level and the invoke path re-validates it at invoke time — `server/src/routes/agents.ts`.
- An agent with tasks or invocations is disabled (`PATCH`), not deleted — `server/src/db/agents/agent-store.ts`.
- Several invocations may name one root job — `server/migrations/180_agents.sql`.
- Untrusted parameters reach the prompt only inside the fenced section, never a workflow parameter — `core/src/agents.ts`, `core/test/agent-prompt.test.ts`.
