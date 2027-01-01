# PR follower

The PR follower reads the pull requests a task or agent conversation follows from GitHub on a timer, so a merge whose webhook never arrived still closes the task.

| Concern | Code | Test |
| --- | --- | --- |
| Which PRs are due, the lease, the backoff and the closed-PR slowdown (`pr_follow`, 082) | `server/src/db/pr-follow-store.ts`, `server/migrations/082_pr_follow.sql` | `server/test-db/pr-follow.test.ts` |
| One pass: read, record a merge, mark a closed PR, otherwise `seen` | `server/src/pr-follower.ts`, `server/src/areas/stores/pr-follower.ts`, `server/src/orgs.ts` | `server/test-db/pr-follow.test.ts` |
| The PR facts, read-error kinds and the read backoff | `core/src/pr-observation.ts` | `core/test/pr-observation.test.ts` |
| The reader and its rate-limit pause | `server/src/pr-reader.ts`, `server/src/github/pr-read.ts`, `server/src/github/app-client.ts` | `server/test/github.pr-read.test.ts` |
| The PR a thread published (`job_pr`), written in the verdict's transaction | `server/src/db/pr-lifecycle-store.ts` | `server/test-db/pr-lifecycle-store.test.ts` |
| A merge closes the tasks published to the PR and the agent links on it (`closeMergedPr`, `pr_merge`) | `server/src/db/jobs/job-store-merge.ts` | `server/test-db/job-store.merge-close.test.ts` |
| The webhook's merged close, the only delivery it applies to a PR | `server/src/routes/webhook.ts` | `server/test/webhook.test.ts` |

## Invariants

- The follower applies what the webhook would have, idempotently, under its claim: a merge dedupes on `pr_merge`, and a read taken by an owner whose lease was replaced applies nothing (`server/test-db/pr-follow.test.ts`).
- A failed, unreadable or mismatched read changes nothing and is retried on the backoff; `not_found` and `forbidden` are never read as a closed PR (`server/test-db/pr-follow.test.ts`).
- A PR is followed while a live thread published it or an open agent link names it, and until a merge is recorded; a done thread is forgotten (`server/src/db/pr-follow-store.ts:candidates`, `server/test-db/pr-follow.test.ts`).
- A PR closed unmerged is read less often, never dropped, so a later merge is still caught (`server/test-db/pr-follow.test.ts`).
- A rate limit stops the whole pass until it lifts (`server/src/pr-reader.ts`, `server/test-db/pr-follow.test.ts`).
- The webhook answers 200 to every event it does not apply; only `merged === true` on a closed PR reaches the job store (`server/test/webhook.test.ts`).
