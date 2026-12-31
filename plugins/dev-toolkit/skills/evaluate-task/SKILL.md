---
name: evaluate-task
description: Score one finished coding task against a fixed rubric — did it deliver, how many times a person had to come back to it (follow-ups, failed runs, answered questions) and how long it worked — and print a scorecard whose every penalty names its evidence. Takes a Bellows task (id or URL), a local agent session, or a pull request. Across many tasks, also classes what review rounds (Codex, reviewer agents, named reviewers, GitHub comments) keep finding. Read-only, stores nothing. Use for "/dt:evaluate-task", "review patterns", "what do reviews keep finding", "evaluate this task", "score this task", "how well did this task go", "score this session" or "rate this pull request".
metadata:
  requires-tools: jq
---

# evaluate-task

Score one finished task. RUBRIC is `${CLAUDE_PLUGIN_ROOT}/skills/evaluate-task/rubric.md`: read it
first, whole. Every penalty, cap, threshold and band comes from RUBRIC, never from memory or from
this file.

The skill is read-only: it never posts, comments, edits, re-runs or stores anything, and prints the
scorecard in the conversation only.

The semantic judge reads a per-task bundle (the evidence chain, the linked spec, a transcript digest, the PR) assembled by `judge/bundle.mjs`; its brief is `${CLAUDE_PLUGIN_ROOT}/skills/evaluate-task/judge/README.md`.

## Rules

- **An unanswered count is `unmeasured`, never zero.** A failed, empty, timed-out or unreadable
  read, a missing field, or a record that does not reach back to the task's start leaves that count
  `unmeasured`. An unmeasured count adds no penalty, and the score is marked `provisional`.
- **An unconfirmed read never decides the result.** A task is `not-delivered` or `excluded` only on
  evidence that shows it; a read that failed leaves the result resting on what was read, with the
  failed read named on the scorecard and the score `provisional`.
- **Every penalty line names its evidence**: the run, the message, the question, the timestamps.
- **Infrastructure is never a come-back.** A run lost to infrastructure and its rerun count toward
  the `infra-loss` flag only.

## 1. Resolve the task

The argument is one of:

| Argument | Source |
| --- | --- |
| A task id or a task URL (the id is its last path segment) | Hosted task (section 2) |
| Nothing, `this session`, or a session id | Local session (section 3), that one session |
| A pull request (`#<n>`, its number, or its URL) | Local session (section 3), every session linked to it |

A task that is still running or waiting is not finished: say so and stop.

## 2. Hosted task — collect the counts

Read the task with the `bellows` CLI, saved to a file, never printed whole:

```bash
bellows job investigate <id> --json > <scratchpad>/task-<id>.json
```

Exit non-zero, or no `data.thread` array in the answer: STOP and report the command's stderr —
nothing about the task is known. The answer's `data.thread` holds every run of the task; order them
by `createdAt`. Per run read `status`, `command`, `wallClockMs`, `failureKind`,
`failureCause`, `summary`, `gates`, `questions` and `interruptions`; `publication` names the pull
request, if any.

A run **failed by infrastructure** is one with status `dead`, a `failureKind` of `timeout`,
`cache_lost`, `services` or `runner_error`, or a `failureCause` of `transport` or `environment`.

- **Result.** Read the head run (the newest) and, when the task has a pull request,
  `gh pr view <prUrl> --json state,mergedAt,statusCheckRollup`.
  - `excluded`: the head run is `stopped` (a person cancelled it), or failed by infrastructure with
    no later run.
  - `not-delivered`: the head run `failed` (not by infrastructure); its summary says it gave up or
    is blocked; the pull request is closed unmerged; or its final checks are red.
  - Otherwise the task delivered and is scored.
- **B1 follow-ups.** Each run after the first, except one that directly follows a run failed by
  infrastructure (that is a rerun). Evidence: the run's position and the first line of its
  `command`.
- **B2 failed runs.** Each run with status `failed` or `stopped` not failed by infrastructure.
- **B3 questions.** Each entry of every run's `questions` with `answeredAt` set. `answeredBy` is
  evidence when present; a null one (a deployment without sign-in records no answerer) is still a
  person's answer, unless `answeredByTask` names a task: that answer is an agent's, no person's, and B3 does not count it.
- **B4 working time.** The sum over runs of `wallClockMs`: each run's executed time, every attempt
  of it included, without queue time or waits on an answer. A run whose `wallClockMs` is null makes
  B4 `unmeasured` — never fall back to `finishedAt − startedAt`, which restarts at each claim and
  counts answer waits.
- **infra-loss.** The number of `interruptions` entries over all runs, plus the runs failed by
  infrastructure that a later run reran.
- **Observations.** Gate runs with a failed status, review rounds named in the run summaries, red
  checks in the pull request's `statusCheckRollup`.

## 3. Local session — collect the counts

Claude Code keeps each session as a JSON-lines transcript under `~/.claude/projects/<dir>/`, where
`<dir>` is the session's working directory with every `/` and `.` replaced by `-`; the file name is
the session id. Read it with `jq`, never whole into the conversation.

- **This session**: the newest `*.jsonl` in the working directory's `<dir>`. Score it up to the
  request that invoked this skill, never past it.
- **A session id**: that file, found with `ls ~/.claude/projects/*/<id>.jsonl`.
- **A pull request**: every transcript with a `"type":"pr-link"` entry whose `prUrl` is the pull
  request's URL (`grep -l` over `~/.claude/projects/*/*.jsonl`). Each session is one run, ordered
  by its first `timestamp`. None found: STOP and say no local session is linked to it.

Entries are one JSON object per line with `type`, `timestamp` and `message`. Skip every entry with
`"isSidechain": true` (a subagent's) and every entry whose `type` is neither `user` nor `assistant`.

A **person message** is a `type: "user"` entry that is neither `"isMeta": true` nor `"isCompactSummary": true` (a
compaction's summary), whose `message.content`
is a string or holds a `text` block, holds no `tool_result` block, and does not start with an
injected wrapper (`<command-name>`, `<command-message>`, `<local-command-`, `<system-reminder>`,
`<task-notification>`, `[SYSTEM NOTIFICATION`). `[Request interrupted by user]` is not a person
message; it marks an interruption.

A **done report** is an assistant text that reports the task finished — the change shipped, the
pull request opened, the question answered. Quote the line you judged a done report.

- **Result.** With a pull request: `gh pr view <url> --json state,mergedAt,statusCheckRollup` as
  in section 2. Without one: the last session's last done report is the delivery; none, or a done
  report that says it gave up or is blocked, is `not-delivered`. A session the person ended to drop
  the task is `excluded`.
- **B1 follow-ups.** Each person message after the first done report, and each session after the
  first one linked to the pull request (a resume). A session that follows a session ended by an
  API or connection error (an entry with `"isApiErrorMessage": true` as its last assistant entry)
  is a rerun, not a follow-up.
- **B2 failed runs.** Each session that ended without a done report or holds an interruption marker,
  counted once per session, except one ended by an API or connection error.
- **B3 questions.** Each assistant `tool_use` block named `AskUserQuestion` whose `tool_result`
  came back with an answer.
- **B4 working time.** Per session: for each person message, from its timestamp to the last
  entry's timestamp before the next person message; minus, inside that span, each
  `AskUserQuestion` from its `tool_use` entry to the entry holding its `tool_result`. Sum over the
  sessions.
- **infra-loss.** The sessions ended by an API or connection error that a later session resumed.
- **Observations.** Full test suite runs and red CI fixes in the `Bash` tool calls, review rounds,
  and self-corrections (the agent reverting or redoing its own change unprompted).

## 4. Score and print

The `planning` flag: `external` when the task started from a written plan or spec (an issue body
that is a spec, a plan file named in the first request), `in-task` when the agent wrote its own
plan, `none` otherwise.

Apply RUBRIC section 2 to the counts: each row's count times its penalty, clamped to its cap, B4
once above its threshold, the score floored at the rubric's minimum, the band from the rubric's
band table. A `not-delivered` or `excluded` task prints its result line and the evidence for it,
and no score, no band and no count lines.

Print exactly this shape, every `<…>` filled; a penalty line with a count above zero names its
evidence after the penalty, an unmeasured one reads `unmeasured` in place of count and penalty:

```
Result: <scored | scored, provisional | not-delivered | excluded>      Score: <score>      Band: <band>
B1 follow-ups   <n>   <penalty>   <evidence per follow-up>
B2 failed runs  <n>   <penalty>   <evidence per run>
B3 questions    <n>   <penalty>   <evidence per question>
B4 duration   <minutes>m  <penalty>
Flags: planning <external | in-task | none>, infra-loss <n>
Observed: <one item per observation the record has, or none>
Unmeasured: <each unmeasured count and the read that failed, or omit the line>
```

## 5. Review findings across tasks

When asked what reviews keep finding ("review patterns", "what do reviewers flag", or from a
recap), follow `${CLAUDE_PLUGIN_ROOT}/skills/evaluate-task/reviews/README.md` over every task in
scope: `collect.mjs` per task (Codex rounds, `reviewer` subagents, named reviewers, GitHub
comments), one judge per batch of tasks with the brief in that README, then `aggregate.mjs`. Report
each pattern with its task count, blockers, where the taxonomy says to address it and its examples;
then the reviewer noise per source and every `unmeasured` source. A single task's scorecard (section
4) does not change.
