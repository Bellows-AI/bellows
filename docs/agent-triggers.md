# Agent comment triggers

A `@bellows <command>` comment on a pull request or an issue starts an agent: the board matches the command to an enabled trigger, confirms the commenter's repository permission, and starts the task through the invoke funnel.

| Concern | Code | Test |
| --- | --- | --- |
| The grammar, permission ranks and untrusted keys | `core/src/agent-trigger.ts` | `core/test/agent-trigger.test.ts` |
| The tables and the store: triggers, overlap conflicts, the pending queue, lease and settle | `server/migrations/185_agent_trigger.sql`, `server/src/db/agents/agent-trigger-store.ts` | `server/test-db/agent-trigger-store.test.ts` |
| The admin routes `GET\|POST /api/agents/:id/triggers`, `PUT\|DELETE /api/agents/:id/triggers/:triggerId` | `server/src/routes/agent-triggers.ts` | `server/test/routes.agent-triggers.test.ts` |
| The GitHub reads: permission, pull request head and base, the reaction | `server/src/github/trigger-client.ts` | `server/test/github-trigger-client.test.ts` |
| The processor, the webhook entry, the hook `routeLinkedFollowUp` and the loop `agent-trigger-retry` | `server/src/agents/comment-trigger.ts`, `server/src/routes/webhook.ts` | `server/test/webhook.agent-trigger.test.ts`, `server/test-db/agent-trigger-flow.test.ts` |

## Invariants

- A bot author, an unknown command, a disabled trigger, an unauthorized commenter and a refused invocation are silent: no reply, no reaction — `server/src/agents/comment-trigger.ts`, `server/test/webhook.agent-trigger.test.ts`.
- A failed, timed-out, rate-limited, forbidden or malformed GitHub read is retried and never a denial; only a 404 and a below-minimum permission end a command — `server/src/github/trigger-client.ts`, `server/test/github-trigger-client.test.ts`.
- The comment id is claimed once by the unique key of `agent_trigger_pending`, and the invocation dedupe key is `comment-<id>` — `server/src/db/agents/agent-trigger-store.ts`, `server/test-db/agent-trigger-flow.test.ts`.
- A command still unconfirmed after six hours is dropped with one warning, before any read; a settle under a lost lease changes nothing — `server/src/agents/comment-trigger.ts`, `server/test-db/agent-trigger-flow.test.ts`.
- The mention must begin a line outside code and quotes — `core/src/agent-trigger.ts`, `core/test/agent-trigger.test.ts`.
- `title`, `body`, `labels` and `comment` must be declared `untrusted` by the agent, checked at the trigger write and again at run time — `server/src/routes/agent-triggers.ts`, `server/test/routes.agent-triggers.test.ts`.
- The linked-follow-up hook runs before the command is parsed — `server/src/agents/comment-trigger.ts`, `server/test/webhook.agent-trigger.test.ts`.
- Limits: one permission read per command comment, no per-commenter cap; the 👀 reaction is not retried; only `created` comments count; the handle `@bellows` is fixed — `server/src/agents/comment-trigger.ts`, `server/test/webhook.agent-trigger.test.ts`.
