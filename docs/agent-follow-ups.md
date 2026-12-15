# Agent linked follow-ups

A comment on an issue or pull request that has an open agent link steers the same task: the follow-up is one more row of the thread, run as the agent's bot, and the reply goes where the comment was made.

| Concern | Code | Test |
| --- | --- | --- |
| The published pull request joins the thread's links in the verdict transaction | `server/src/db/agents/agent-thread-link.ts`, `server/src/db/jobs/job-store-worker.ts` | `server/test-db/agent-thread-link.test.ts` |
| Link release: the trigger on `job`, and the merge of a pull request | `server/migrations/186_agent_thread_follow_up.sql`, `server/src/db/jobs/job-store-merge.ts` | `server/test-db/agent-thread-link.test.ts` |
| The follow-up transaction: link, admission, row, invocation | `server/src/db/agents/agent-thread.ts` | `server/test-db/agent-follow-up.test.ts` |
| Routing, the permission, the busy reply | `server/src/agents/follow-up.ts`, `server/src/agents/comment-trigger.ts` | `server/test/webhook.agent-follow-up.test.ts`, `server/test-db/agent-follow-up-flow.test.ts` |
| The follow-up grammar | `core/src/agent-trigger.ts` | `core/test/agent-trigger.test.ts` |
| Merge reconciliation by the PR follower | `server/src/db/pr-follow-store.ts` | `server/test-db/pr-follow.test.ts` |

## Invariants

- A link closes in the transaction that first stamps done or archive on any thread member, and at the merge of its pull request; a closed link never reopens (a republished pull request is not linked again), a stop keeps it — `server/migrations/186_agent_thread_follow_up.sql`, `server/test-db/agent-thread-link.test.ts`.
- Routing order: a word naming an agent (slug, else trigger command), else no word with exactly one linked agent, else silence; a word naming an unlinked agent is a new invocation — `server/src/agents/follow-up.ts`, `server/test/webhook.agent-follow-up.test.ts`.
- A follow-up is `followUpInTx` with `createdBy` null under the agent row lock, one invocation per comment keyed `comment-<comment id>` with `root_job_id` the thread root — `server/src/db/agents/agent-thread.ts`, `server/test-db/agent-follow-up.test.ts`.
- The reply sink answers the newest invocation of a thread — `server/migrations/183_agent_reply.sql`, `server/test-db/agent-follow-up-flow.test.ts`.
- The busy reply is posted once per comment, after the permission is confirmed, marker lookup first; a comment answered busy never runs later — `server/src/agents/follow-up.ts`, `server/test/webhook.agent-follow-up.test.ts`.
- A failed or unconfirmed read never releases a link, denies a commenter or posts a reply — `server/src/agents/follow-up.ts`, `server/test-db/pr-follow.test.ts`.
- A failed link, agent or trigger read after a comment parsed as a mention leaves it claimed for the retry loop, which repeats the routing — `server/src/agents/comment-trigger.ts`, `server/test/webhook.agent-follow-up.test.ts`.
