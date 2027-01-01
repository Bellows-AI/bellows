# Evidence schema v1

The facts a grader reads about one finished task, the same whichever executor ran it.
`schema.v1.json` is the schema; `extract.mjs` prints one document that validates against it:

```
node extract.mjs --board <investigate.json>   # `bellows job investigate <id> --json`
node extract.mjs --local <session.jsonl> [--verify-command <regex>]...   # one Claude Code transcript
```

Deterministic: no clock, no network, stable order. Exit 2 on unreadable input.

## Enriching a board task

`investigate` prints no pull request state and no commits, so `delivery` and `newCommit` come out
unmeasured. `enrich.mjs` is the one step that talks to GitHub (through `gh`, which must be
authenticated); it adds the `enrichment` block and everything after it stays offline:

```
bellows job investigate <id> --json > t.json
node enrich.mjs t.json > t.enriched.json
node extract.mjs --board t.enriched.json > ev/<id>.json
node ../cohort/report.mjs ev/
```

For a list of ids, a shell loop over those three commands does the batch; stop at the first
non-zero exit so no task is scored on a guessed state.

| Block | Source | Kept |
| --- | --- | --- |
| `enrichment.pr.state`, `mergedAt` | `gh pr view <url> --json state,mergedAt,closedAt,mergedBy,commits,reviews` | `merged`, `open` or `closed`; the merge time, and the close time of a PR closed unmerged (`delivery.closedAt`, present only then) |
| `enrichment.pr.mergedBy` | the same | `human`, or `automation` for a bot account |
| `enrichment.pr.reviewComments[]` | submitted review bodies, and `gh api repos/<o>/<r>/pulls/<n>/comments --paginate` | `{at, actor, text, path}`: the words capped at 4000 characters with email addresses masked, for `../reviews/` |
| `enrichment.commits[]` | the PR's commits | `{sha, at}` with the committed date |

No login, name, email, avatar or commit message is written. No publication prints `enrichment: {}`. A failing,
empty or malformed `gh` answer exits 1 with the reason and prints nothing. Code: `enrich.mjs`
(`enrich`, `main`, injectable runner). Test: `core/test/evaluate-task-enrich.test.ts`.

| Fact | Document path | Board source | Local source |
| --- | --- | --- | --- |
| Version | `schemaVersion` (1) | written | written |
| Delivery, apart from the last run | `delivery.prState`, `mergedAt`, `mergedBy` | `enrichment.pr` only | unmeasured |
| Task start | `task.startedAt`: the first run's `createdAt` | the thread | the first entry |
| Run, actor, kind | `runs[]` (`first`, `follow_up`, `retry`, `rerun`) | thread, `author`, `workflowNode` | the session |
| Failure class | `runs[].failure`: `class` (`infrastructure`, `gate`, `agent`, `none`), `kind`, `cause`, `gate` | `status`, `failureKind`, `failureCause`, first failed gate | API-error end only |
| Why a run ended | `runs[].stopReason`: `finished`, `asked`, `gate_failed`, `stopped_by_person`, `infrastructure`, `unknown` | person stop, `failure`, an unanswered question, `status` | API-error end, last entry an interrupt, an unanswered `AskUserQuestion`, last message `end_turn` |
| New commit | `runs[].newCommit` | `enrichment.commits`, each placed in the run whose `[createdAt, finishedAt]` holds it | `git commit` in Bash |
| Commits no run made | `delivery.outsideRunCommits` (a count; evidence `enrichment:commit#i`) | `enrichment.commits` outside every run window | unmeasured |
| Gate time and deadline | `gates[]`: `durationMs`, `durationLowerBoundMs`, `timedOut`, `failedTests`; `cost.gateMsLowerBound` | `gates` | unmeasured |
| Questions | `questions[]`: `askedAt`, `answeredAt`, `answeredBy`, `answeredByBasis`, `waitMs` | `questions` | `AskUserQuestion` |
| Infra interruptions | `interruptions[]`: `at`, `kind`, `durationMs` | `interruptions` (instant only) | API-error entries |
| Approvals | `approvals` | workflow wait fields | unmeasured |
| Edits and test runs, in call order | `trace[]`: `kind` (`edit`, `test_run`), `fileClass` (`code`, `test`, `doc`), `outcome` | unmeasured | `Edit`/`Write`/`MultiEdit`/`NotebookEdit`, and a Bash call that runs a test runner; a failed result is `is_error` |
| Actor per event | `events[].actor` | `author`, `stoppedBy`, `doneBy`, `answeredBy` | person messages |
| Cost | `cost`: wall clock, setup, gates, turns, tokens | run fields; tokens summed from `runtime.modelUsage` of every run, unmeasured when a run that took turns reports none or a counter is null | `usage`, once per message |
| Reported dollars | `runs[].costUsd` | `runtime.costUsd` (claude: the bridge's per-model result costs summed; opencode: the session's); unmeasured when null or absent | `data.thread[].runtime.costUsd` of the investigate output; local transcripts report none |
| Dollars | `cost.usd`: `value`, `priceTable{version,date}` | tokens × `../cost/prices.v1.json`, per model; unmeasured with the tokens | tokens × `../cost/prices.v1.json`, per message and model |
| Variant | `variant`: `executor`, `model`, `skillVersion` | unmeasured: investigate carries none | `model` from assistant messages (several: sorted, joined by `+`); the others unmeasured |
| Completeness | `completeness.unmeasured` | derived | derived |

## Invariants

- A fact the source does not carry is `{"state":"unmeasured","reason":…}`, never 0.
- Every fact has `evidence` pointers: `run:<id>`, `run:<id>/gate:<name>#<i>`, `line:<n>`.
- Actor is `human`, `automation`, `agent`, `system` or `unknown`; a null board answerer with no `answeredByTask` is still `human`; an answer by a task is `agent`.
- `enrichment` (`pr`, `commits`) is optional input beside the investigate JSON; `investigate` does not print it, `enrich.mjs` writes it.
- `runs[].createdAt` is when the run was created; `runs[].startedAt` is the start of its **latest claim**. A drain, a lost pod or an expired lease claims the run again and moves `startedAt` to the resume time, up to hours later, so `startedAt` never says when the run began or bounds its work. A commit is placed by `[createdAt, finishedAt]`; in two windows it goes to the later run.
- `newCommit` is unmeasured without `enrichment.commits` or when the run lacks a creation or finish stamp; with commits known and none in the window it is measured `false`. `outsideRunCommits` is unmeasured when any run lacks a window.
- Failure `gate`, for any `failureKind: gate` whatever its cause (`environment` included): only a grader with the diff can say whether the gate was the agent's; `cause` is kept. Infrastructure is `dead`, a platform kind, or a transport/environment cause on another kind.
- A timeout is the executor's `timedOut` flag, else the output sentence `the gate exceeded its <n>ms deadline` (evidence `…/output`); a gate with neither stamps nor that sentence has `timedOut` unmeasured, never false.
- An unstamped timed-out gate has `durationMs` unmeasured and `durationLowerBoundMs` = its deadline. `cost.gateMs` is unmeasured if any gate that ran is; `gateMsLowerBound` sums durations and bounds, `uncovered` counts ran gates it misses.
- A `reused` or `pending` gate did not run: no gate time, never counted as uncovered.
- `answeredBy` is `human` with basis `recorded` (a user object, never copied) or `no answerer recorded` (null: no user and no task recorded), or `agent` with basis `recorded` when `answeredByTask` names the task above that answered.
- `stopReason` is never forced: a run that fits no class is `unknown`. Order of precedence: person stop, infrastructure, gate failure, unanswered question, success.
- `trace` is unmeasured for a board task (investigate carries no tool calls); a local trace with no edit or test call is measured and empty. A test file is a path under `test/`, `tests/` or `__tests__/`, `*.test.*`, `*.spec.*`, `test_*` or `*_test.*`; a doc is `.md`, `.mdx`, `.txt`, `.rst`.
- `cost.usd` is unmeasured if any message's model is missing from the price table (or has no model), never a partial sum or 0. `variant` and `cost.usd` are optional in the schema; a consumer reads an absent one as unmeasured.
- A local test run is a Bash call to a generic runner (`vitest`, `jest`, `pytest`, `mocha`, `go test`, `cargo test`, `npm test`, `playwright test`) or one matching a caller's `--verify-command` regex, so a runner with its own verification client passes its command. A call with `--last`, `--list` or `--help` only reads and is never a run. Its `outcome` is the result's `is_error`.
- A local `turn_finished` event (actor `agent`) marks the agent's last message, tool result or interrupt before the next person message (a meta or notification entry never does; a span with no such entry has no event). Every local boundary (turn end, recovery, run `finishedAt`, worked-time span) goes through one agent-entry helper in `extract.mjs`; a recovery is the next agent entry before the next request and not earlier than the error, else `resumedAt` and `durationMs` are unmeasured. The run end is the same helper checked against the first entry: an invalid one leaves `finishedAt` and `task.endedAt` unmeasured and `stopReason` `unknown`. A request whose agent entry is missing or dated before it leaves `cost.wallClockMs` unmeasured, never 0; a usage counter that is not a count leaves `cost.tokens` unmeasured (an absent cache counter is none); a malformed `moreFailures` leaves `failedTests` unmeasured. A local API error is downtime: its measured `durationMs` is taken out of worked time like a question wait, and an unmeasured one inside the work leaves `cost.wallClockMs` unmeasured. A local run's `finishedAt` is the same entry; a board run's end is `run_finished`. Time after it is the person's.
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
