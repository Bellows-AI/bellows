# Primary measures and diagnostic dimensions (spec v3)

Three primary measures answer what a finished task needs answered: was the goal met, how long did the
system take, what did it cost in dollars. Three dimensions (autonomy, discipline, input readiness)
explain why time or cost was high and are never totalled. `spec.v3.json` is the definition;
`score.mjs` reads one evidence document (`../evidence/schema.v1.json`) and never the raw board or
transcript; `primary.mjs` computes the three measures.

```
node score.mjs <evidence.json> [judgments.json]         # goalMet, time, cost, the three dimensions, plus the v1 counts
node validate.mjs <labels-dir> <score-output.json>...   # agreement with human labels, and outputs that break their rule
```

| Measure | Reads | v1 term | Deterministic | Semantic (judge) |
| --- | --- | --- | --- | --- |
| goalMet (`met`, `partly`, `not_met`) | `delivery`, last run | result gate | delivery state; context: last run failed, delivered despite it | acceptance met (the other input of the table) |
| time | `cost`, `gates`, `questions`, `runs`, `delivery` | B4 | `systemMs` = the banked wall clock; beside it `humanWaitMs` (question waits, run gaps, PR wait), `elapsedMs` and the remainder `otherMs`; breakdown: setup, agent, gates (lower bound kept), turns, tokens | wait avoidable |
| cost | `cost.usd`, `cost.wallClockMs`, `questions`, `runs`, `events`, `delivery` | (new) | `modelUsd`, `computeUsd`, `humanUsd`, `totalUsd`, raw touch counts; rates from `../cost/prices.v1.json` | (none) |

| Diagnostic | Reads | v1 term | Deterministic | Semantic (judge) |
| --- | --- | --- | --- | --- |
| autonomy | `runs`, `questions`, `interruptions`, `events` | B1, B2, B3 | rework runs, clarifications apart, human touch (unmeasured); context: `interruptRate`, `stopReasons`, `longestUnattendedMs` | intervention kind, safe escalation (positive) |
| discipline | `gates`, `trace` | observations | gates ran, failed, final green; context: `recoveryAttempts`, `repeatedFailureStreak`, `testsRanAfterLastEdit`, `testFilesEditedAfterFailure` | verification quality, scope adherence, test-first; context: `planFidelity` |
| inputReadiness | task | flag `planning` | planning time (unmeasured) | spec clarity, complexity (a stratum: estimated human time, `<15m`, `15-60m`, `1-4h`, `>4h`) |

## Invariants

- Goal met is a gate, not a band: `met` (acceptance met and the PR merged), `partly` (partly met, or met but not merged: open, or no PR), `not_met` (not met, or the PR closed unmerged). The table is `primary.goalMet.table` in the spec. No judged `acceptanceMet` is `needs_judge`; an unmeasured acceptance or delivery is `unmeasured`. A failed last run moves nothing.
- `systemMs` is `cost.wallClockMs`, the sum of the runs' banked wall clocks. That clock is active run time: `extract.mjs` leaves question waits out of it (a board run's clock pauses while a question is pending; a local transcript takes them out of worked time), and the gaps between runs and the PR's wait are never in it. So nothing is subtracted from it.
- Time a person held the task is the operator's issue, shown beside `systemMs` and never charged to it. `humanWaitMs` is the sum of question waits, each gap between a run's `finishedAt` and the next run's `createdAt`, and the PR's wait from the last run's `finishedAt` until merge or close (a PR still open, or closed with no `delivery.closedAt`, has no end: unmeasured).
- `elapsedMs` runs from the first run's `createdAt` to the merge or close time, or to the last run's `finishedAt` when the PR has no end. `systemMs + humanWaitMs + otherMs = elapsedMs`; `otherMs` is the unexplained remainder (queueing before a run starts), measured and never negative. An open PR adds nothing to `elapsedMs`.
- A negative value is a defect in the evidence (a run created before the previous one finished, a PR ended before the last run, a remainder below 0): the part is `unmeasured` with the reason, never clamped to 0. An unmeasured wait part leaves `humanWaitMs` (with a `lowerBoundMs`) and `otherMs` unmeasured; it never blocks `systemMs`, which is unmeasured only when the wall clock is.
- Cost is dollars in three parts. `modelUsd` is the sum of the dollars the runs report (`runs[].costUsd`, from `runtime.costUsd`) when every run has them (basis `reported`), else the priced token cost (`cost.usd`, basis `priced`), else unmeasured; a reported 0 is unmeasured unless the run had no agent turns; `computeUsd` is runner minutes (`cost.wallClockMs`, the runs' own time) times `computePerMinuteUsd`; `humanUsd` is touches times `minutesPerTouch` times `humanHourlyUsd` / 60. Touches, each kind reported raw in `cost.touches`: an answered question, a follow-up or retry run (not an infrastructure rerun, not an automation actor), a human review comment or review, a human merge. The rates are named defaults in `../cost/prices.v1.json`: a baseline, expected to change.
- `totalUsd` is the sum, and `unmeasured` if any part is, listing `measuredParts` and a `lowerBoundUsd`. A touch whose actor the evidence does not record is unmeasured with a `lowerBound`, never counted as 0.
- No composite of the diagnostics: autonomy, discipline and input readiness are three bands, no total, no rank. Their causes differ (a slow gate is not rework, a healthy question is not a fault), so a sum hides the one an owner can fix and ranks tasks on a blend. They explain time and cost; they are not part of them.
- A diagnostic band is 1 (best) to 4, or a state: `unmeasured`, never 0, or `needs_judge` with a protocol.
- Gate time is not charged to the agent: `agentAndSetupMs` is wall clock minus gate time.
- A run after a gate failure with no new commit is a gate retry, not rework; so is an infrastructure rerun.
- A question is a clarification, counted apart from rework; its wait is `humanWaitParts.questionWaitMs`, never agent time.
- The eight context sub-measures (`context: true` in the spec) are printed beside the bands and move none; a band rule change is a new spec version. Each is `unmeasured` when its input is: a board task has no `trace`, a local session no gates, no turn count no `interruptRate`.
- `longestUnattendedMs` runs from a human input to the agent's next question, turn end, run end, interruption or interrupt, and restarts at a recorded resume (an interruption with no recorded resume, followed by later agent work, leaves it `unmeasured` with a `lowerBoundMs`); a later human input never closes a stretch, and one arriving first leaves it `unmeasured`, so idle time is not agent work. `testFilesEditedAfterFailure` is `unmeasured` (with a `lowerBound`) when a test file edit follows a run whose outcome is unknown; it is a hint for an `integrity-failed` judgement, never a verdict. Abstention quality is `safe-escalation`, not repeated here; auto-approve rate does not apply (runners have no per-tool approval).
- When gate-interaction events land at the source, `recoveryAttempts`, `repeatedFailureStreak` and `testsRanAfterLastEdit` should read them instead of the order of `gates[]` and `trace[]`.
- Complexity is a stratum to compare within, never a score.
- A judge writes its band as `{state:"measured", value, basis:"judge"}` into the output; `validate.mjs` compares it.
- Labels: `{task, labeler, bands}` per task, one band or `"unmeasured"` per dimension; real labels stay private.
- Discipline's `suggestedBand` is computed from `verificationQuality` (1-4), `scopeAdherence` (1-4) and `testFirst` once all three are judged: 1 all best; 2 one step down; 3 weak verification, major creep or two steps; 4 no verification or the change contradicts the task. A judge override needs a `rationale`; `validate.mjs` lists a band that departs without one under `ruleViolations`, as it does a goal met the table does not give, an unmeasured `systemMs` or dollar part that carries a value, and a measured total with an unmeasured part.
- A judge's answers reach the scorer as the optional `judgments.json`: `{outcome:{acceptanceMet}, discipline:{verificationQuality, scopeAdherence, testFirst, override:{value, rationale}}}`.
- A spec the judge cannot see (a task that only references a tracker issue, no resolved spec in the bundle) is `unmeasured` for `specClarity`, the input-readiness band and `acceptanceMet` (so goal met), never `vague` or `not_met`.
- Versioned: `spec.v3.json` `version`, printed by `score.mjs` as `specVersion` so results of two versions are told apart; a change to a scale or rule is a new version. v3: the outcome and efficiency bands are gone, replaced by the primary measures `goalMet`, `time` and `cost`; autonomy, discipline and input readiness keep their versions. v2: the `complexity-stratum` scale is an estimated human-time bucket (was S/M/L/XL), so `inputReadiness` is version 2; the other four dimensions are unchanged at 1.
- Code: `score.mjs`, `primary.mjs`, `validate.mjs`. Test: `core/test/evaluate-task-dimensions.test.ts`.
