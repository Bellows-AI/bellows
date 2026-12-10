# Evidence schema v1

The facts a grader reads about one finished task, the same whichever executor ran it.
`schema.v1.json` is the schema; `extract.mjs` prints one document that validates against it:

```
node extract.mjs --board <investigate.json>   # `bellows job investigate <id> --json`
node extract.mjs --local <session.jsonl>      # one Claude Code transcript
```

Deterministic: no clock, no network, stable order. Exit 2 on unreadable input.

| Fact | Document path | Board source | Local source |
| --- | --- | --- | --- |
| Version | `schemaVersion` (1) | written | written |
| Delivery, apart from the last run | `delivery.prState`, `mergedAt`, `mergedBy` | `enrichment.pr` only | unmeasured |
| Run, actor, kind | `runs[]` (`first`, `follow_up`, `retry`, `rerun`) | thread, `author`, `workflowNode` | the session |
| Failure class | `runs[].failure.class` (`infrastructure`, `agent`, `none`) | `status`, `failureKind`, `failureCause` | API-error end only |
| New commit | `runs[].newCommit` | `enrichment.headShas` | `git commit` in Bash |
| Gate time and deadline | `gates[]`: `durationMs`, `timedOut`, `failedTests`, `attempt` | `gates` | unmeasured |
| Questions | `questions[]`: `askedAt`, `answeredAt`, `answeredBy`, `waitMs` | `questions` | `AskUserQuestion` |
| Infra interruptions | `interruptions[]`: `at`, `kind`, `durationMs` | `interruptions` (instant only) | API-error entries |
| Approvals | `approvals` | workflow wait fields | unmeasured |
| Actor per event | `events[].actor` | `author`, `stoppedBy`, `doneBy`, `answeredBy` | person messages |
| Cost | `cost`: wall clock, setup, gates, turns, tokens | run fields; no tokens | `usage`, once per message |
| Completeness | `completeness.unmeasured` | derived | derived |

## Invariants

- A fact the source does not carry is `{"state":"unmeasured","reason":…}`, never 0.
- Every fact has `evidence` pointers: `run:<id>`, `run:<id>/gate:<name>#<i>`, `line:<n>`.
- Actor is `human`, `automation`, `agent`, `system` or `unknown`; a null board answerer is still `human`.
- `enrichment` (`headShas`, `pr`) is optional input beside the investigate JSON; `investigate` does not print it.
- A gate timeout is the executor's `timedOut` flag, not inferred; a gate with no test failures reads `failedTests` 0.
- Code: `extract.mjs`. Test: `core/test/evaluate-task-evidence.test.ts`.

## Harbor ATIF

Compared with the public ATIF page (docs.harborframework.com/agents/atif, `ATIF-v1.8`); no dependency.
The page lists no field types for `metrics`, `final_metrics` or `timestamp`, so none are mapped.

| Our fact | ATIF field |
| --- | --- |
| `events[]` | `steps[]` (`step_id`, `source`, `message`) |
| `events[].actor` | `source`, coarser: `user` / `agent` / system |
| `runs[]` | `session_id`, `subagent_trajectories` |
| `cost.tokens` | `final_metrics` (fields not listed) |
| `source.kind`, schema version | `schema_version`, `agent`, `extra` |
| Delivery, gates, questions, interruptions, approvals, `unmeasured` | no equivalent |
