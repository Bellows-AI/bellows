# Agent replies

An agent invoked from GitHub answers where it was asked: one PR or issue comment per invocation, created when its thread first settles and edited in place as the thread settles again.

| Concern | Code | Test |
| --- | --- | --- |
| Reply target, status derivation, reply body and marker | `core/src/agent-reply.ts` | `core/test/agent-reply.test.ts` |
| The table, the kinds and the enqueue trigger | `server/migrations/183_agent_reply.sql` | `server/test-db/agent-reply-events.test.ts` |
| The store: lease, settle, requeue, thread facts, reply states | `server/src/agent-replies/reply-store.ts` | `server/test-db/agent-reply-store.test.ts` |
| The GitHub issue-comments client | `server/src/github/issue-comment.ts` | `server/test/github-issue-comment.test.ts` |
| The sink and the delivery loop | `server/src/agent-replies/github-sink.ts`, `server/src/agent-replies/delivery-loop.ts` | `server/test-db/agent-reply-delivery.test.ts` |

## Invariants

- One reply row and one comment per invocation: the first settle event creates the row, later ones bump its version and the comment is edited in place; a thread's settle event answers only the newest invocation of that thread — `server/migrations/183_agent_reply.sql`, `server/test-db/agent-reply-events.test.ts`.
- The comment starts with `<!-- bellows:invocation:<id> v=<n> -->`; delivery reads the stored comment, else scans for the marker, before any POST, and never POSTs after an unfinished scan — `server/src/agent-replies/github-sink.ts`, `server/test-db/agent-reply-delivery.test.ts`.
- A delivery that is not newer than the remote version changes nothing — `server/src/agent-replies/github-sink.ts`, `server/test-db/agent-reply-delivery.test.ts`.
- A 404 or 403 parks a reply only when two consecutive deliveries record it; 401, rate limits, 5xx, timeouts and unfinished scans retry and never park — `server/src/agent-replies/reply-store.ts`, `server/test-db/agent-reply-store.test.ts`.
- `invocationStatusOf` is the one status derivation and follows the invoke Action's status vocabulary — `core/src/agent-reply.ts`, `core/test/agent-reply.test.ts`.
- A new reply target kind is one `REPLY_TARGET_KINDS` entry plus one `replySinks` entry — `core/src/agent-reply.ts`, `server/src/agent-replies/github-sink.ts`.
- Limits: no comment while queued or running; a resumed question is not refreshed until the next settle event; a replica frozen between its lease check and its request for longer than 40 s can land a stale write, repaired when it resumes and its settle is refused; a replica lost at that exact moment leaves the older comment until the next settle event — `server/src/agent-replies/delivery-loop.ts`, `server/test-db/agent-reply-delivery.test.ts`.
