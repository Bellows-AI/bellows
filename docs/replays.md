# Replays

A replay is a root job row that re-runs a source task's root turn from the same git state; this page covers the row and the store that creates it.

| Concern | Code | Test |
| --- | --- | --- |
| The replay columns, check, FK and the `is_replay` trigger | `server/migrations/191_job_replay.sql` | `server/test-db/job-store.phase-checkpoints.test.ts` |
| `createReplay`, source validity, copy and overrides | `server/src/db/jobs/job-store-replays.ts` | `server/test-db/job-store.phase-checkpoints.test.ts` |
| `resolveReplayStart` order and `ReplayStartReaders` | `server/src/db/jobs/job-store-replays.ts` | `server/test-db/job-store.phase-checkpoints.test.ts` |
| The insert point (`replayInsert` argument of `insertJobInTx`) | `server/src/db/jobs/job-store-thread-actions.ts` | `server/test-db/job-store.phase-checkpoints.test.ts` |
| The source's files in a replay claim | `server/src/db/jobs/job-store-attachments.ts` | `server/test-db/job-store.attachment-manifest.test.ts` |
| Reviewers spawned by a replay | `server/src/db/jobs/job-store-reviews.ts` | `server/test-db/job-store.attachment-manifest.test.ts` |
| Result bundle: the checkpoint's tree bundled against the start commit (replay start, else root `start_revision`, else first sync head), a second step on its own bound (`SUPERVISOR_RESULT_BUNDLE_MS`): `result_bundle_cap` over 256 MiB, `result_bundle_timeout` past the bound | `driver/src/scripts/checkpoint.cjs`, `driver/src/scripts/supervisor.cjs` (`resultBundleStage`), `driver/src/supervisor/supervisor-plan.ts` | `driver/test/scripts-checkpoint.test.ts`, `driver/test/supervisor-checkpoint.test.ts` |
| Result bundle read: each side's newest result-bundle stream on the comparison; GET /api/replays/:id/bundle answers it whole or refuses | `server/src/routes/jobs/replays.ts`, `cli/src/replay.ts` | `server/test/routes.job-title.test.ts`, `cli/test/commands.test.ts` |
| `ReplayOverrides` and the refusal codes | `core/src/replay.ts`, `core/src/error-codes/replays.ts` | `core/test/error-codes.test.ts` |
| Replay diff at finalize: a claim with `replayStartRevision` uploads the `replay-diff` stream (header, `--stat`, patch of the tree against its start commit; above 512 KiB the patch is dropped, `truncated` `replay_diff_cap`) | `driver/src/scripts/replay-diff.cjs`, `driver/src/scripts/supervisor.cjs` (`replayDiffStage`), `driver/src/supervisor/supervisor-plan.ts` | `driver/test/scripts-replay-diff.test.ts`, `driver/test/supervisor-replay-diff.test.ts`, `driver/test/supervisor-plan-replay-diff.test.ts` |
| A verifier's verdict on a replay: one row per (replay, verifier), upserted by `POST /api/replays/:id/verdicts`, read on `GET /api/replays/:id` and `bellows replay show` | `server/migrations/193_replay_verdict.sql`, `server/src/db/jobs/job-store-replay-reads.ts`, `server/src/routes/jobs/replays.ts`, `cli/src/replay.ts` | `server/test-db/job-store.title.test.ts`, `server/test/routes.job-title.test.ts`, `cli/test/commands.test.ts` |
| Run environment: the launch-observed session report carries the agent image (`Runner.agentImage`) and the claim's gates and services text; the root row keeps the last known value (`run_image_id`, `run_gate_config`); `GET /api/replays/:id` returns both sides' `environment` | `server/migrations/194_run_environment.sql`, `server/src/db/jobs/job-store-provenance.ts`, `driver/src/loop/loop-attempt.ts`, `server/src/routes/jobs/replays.ts` | `server/test-db/job-store.phase-checkpoints.test.ts`, `driver/test/loop-run.test.ts`, `server/test/routes.job-title.test.ts` |
| The finished event: trigger, columns, fan-out, webhook channel | `server/migrations/195_replay_finished_event.sql`, `server/src/notifications/webhook.ts`, `server/src/notifications/outbox-store.ts` | `server/test-db/notification-outbox.test.ts`, `server/test/notifications.discord.test.ts` |

## Invariants

- `is_replay` survives the source's deletion (`server/test-db/job-store.phase-checkpoints.test.ts`).
- Every thread row of a replay carries `is_replay`, set by the insert trigger (`server/migrations/191_job_replay.sql`).
- A store method, function or column never says bare `replay` or `replayed`: that word is idempotent request replay (`server/src/db/jobs/job-store-idempotency.ts`).
- A result bundle is complete or absent with a recorded cause, never partial (`driver/test/scripts-checkpoint.test.ts`).
- A reader that rejects or answers a malformed revision makes `createReplay` throw, never refuse (`server/test-db/job-store.phase-checkpoints.test.ts`).
- An unreported or unreadable environment value is null on the read, never a guess (`server/test/routes.job-title.test.ts`).
- A replay binds no connection, and `createReplay` passes no queued cap or token allowance (`server/test-db/job-store.phase-checkpoints.test.ts`).
- A verdict is written by a member's own credential (cookie, `fat_` or API `mat_`), never an `oat_`, a worker pair or an agent token, and records that member (`server/test/auth.enforcement.test.ts`).
- A failed verdict read is an error, never an empty list: a verifier reads absence as inconclusive, not as a verdict (`server/test/routes.job-title.test.ts`).
- The `replay.finished` event is written once per replay root at its first terminal move; a later `succeeded` to `failed` policy-refusal move writes nothing (`server/test-db/notification-outbox.test.ts`).
- `startExact` is false when the start commit is unrecorded (`server/migrations/195_replay_finished_event.sql`).
- Delivery is at-least-once; `eventId` (header `x-factory-delivery`) is the receiver's dedupe key (`server/test-db/notification-outbox.test.ts`).
- Machine events reach organization `webhook` subscriptions only: the fan-out SQL, `parseSubscriptionFields` and the personal list's `connectorKinds` each enforce it (`server/test-db/notification-subscriptions.routes.test.ts`).
- Private, loopback and link-local destinations are refused at validation and at send (`server/src/net/pinned-request.ts`, `server/test/notifications.discord.test.ts`).
- A replay of a read-only run is read-only, whatever its agent is now: the insert trigger reads the source's access (`server/migrations/199_read_only_runs.sql`, `server/test-db/job-store.read-only.test.ts`).
