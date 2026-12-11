# Engineering loop dimensions v2

Five independent readings of one finished task, refining the v1 rubric (`../rubric.md`) rather than
replacing it. `spec.v2.json` is the definition; `score.mjs` reads one evidence document
(`../evidence/schema.v1.json`) and never the raw board or transcript.

```
node score.mjs <evidence.json> [judgments.json]         # the vector of five, plus the v1 counts
node validate.mjs <labels-dir> <score-output.json>...   # agreement with human labels, and bands that break their rule
```

| Dimension | Reads | v1 term | Deterministic | Semantic (judge) |
| --- | --- | --- | --- | --- |
| outcome | `delivery`, last run | result gate | delivery state; context: last run failed, delivered despite it | acceptance met (primary: the band) |
| autonomy | `runs`, `questions`, `interruptions`, `events` | B1, B2, B3 | rework runs, clarifications apart, human touch (unmeasured); context: `interruptRate`, `stopReasons`, `longestUnattendedMs` | intervention kind, safe escalation (positive) |
| efficiency | `cost`, `gates`, `questions` | B4 | gate vs agent vs waiting, turns, tokens | wait avoidable |
| discipline | `gates`, `trace` | observations | gates ran, failed, final green; context: `recoveryAttempts`, `repeatedFailureStreak`, `testsRanAfterLastEdit`, `testFilesEditedAfterFailure` | verification quality, scope adherence, test-first; context: `planFidelity` |
| inputReadiness | task | flag `planning` | planning time (unmeasured) | spec clarity, complexity (a stratum: estimated human time, `<15m`, `15-60m`, `1-4h`, `>4h`) |

## Invariants

- No composite: five bands, no total, no rank. Their causes differ (a slow gate is not rework, a
  healthy question is not a fault), so a sum hides the one an owner can fix and ranks tasks on a blend.
- A band is 1 (best) to 4, or a state: `unmeasured`, never 0, or `needs_judge` with a protocol.
- Gate time is not charged to the agent: `agentAndSetupMs` is wall clock minus gate time.
- A run after a gate failure with no new commit is a gate retry, not rework; so is an infrastructure rerun.
- A question is a clarification, counted apart from rework; its wait is efficiency `waitingMs`, never agent time.
- Gate time unmeasured keeps its lower bound; agent time, gate share and the efficiency band are unmeasured.
- The eight context sub-measures (`context: true` in the spec) are printed beside the bands and move none; a band rule change is a new spec version. Each is `unmeasured` when its input is: a board task has no `trace`, a local session no gates, no turn count no `interruptRate`.
- `longestUnattendedMs` runs from a human input to the agent's next question, turn end, run end, interruption or interrupt, and restarts at a recorded resume (an interruption with no recorded resume, followed by later agent work, leaves it `unmeasured` with a `lowerBoundMs`); a later human input never closes a stretch, and one arriving first leaves it `unmeasured`, so idle time is not agent work. `testFilesEditedAfterFailure` is `unmeasured` (with a `lowerBound`) when a test file edit follows a run whose outcome is unknown; it is a hint for an `integrity-failed` judgement, never a verdict. Abstention quality is `safe-escalation`, not repeated here; auto-approve rate does not apply (runners have no per-tool approval).
- When gate-interaction events land at the source, `recoveryAttempts`, `repeatedFailureStreak` and `testsRanAfterLastEdit` should read them instead of the order of `gates[]` and `trace[]`.
- Complexity is a stratum to compare within, never a score.
- A judge writes its band as `{state:"measured", value, basis:"judge"}` into the output; `validate.mjs` compares it.
- Labels: `{task, labeler, bands}` per task, one band or `"unmeasured"` per dimension; real labels stay private.
- Outcome is acceptance, then delivery: the table in `spec.v2.json` (`bandTable`) maps a judged `acceptanceMet` (met, partly, not_met) and the delivery state to a band; closed unmerged is 4. No judged `acceptanceMet` is `needs_judge`, an unmeasured one an unmeasured band. A failed last run moves no band.
- Discipline's `suggestedBand` is computed from `verificationQuality` (1-4), `scopeAdherence` (1-4) and `testFirst` once all three are judged: 1 all best; 2 one step down; 3 weak verification, major creep or two steps; 4 no verification or the change contradicts the task. A judge override needs a `rationale`; `validate.mjs` lists a band that departs without one under `ruleViolations`, as it does an outcome band the table does not give.
- A judge's answers reach the scorer as the optional `judgments.json`: `{outcome:{acceptanceMet}, discipline:{verificationQuality, scopeAdherence, testFirst, override:{value, rationale}}}`.
- A spec the judge cannot see (a task that only references a tracker issue, no resolved spec in the bundle) is `unmeasured` for `specClarity`, the input-readiness band and `acceptanceMet`, never `vague` or `not_met`.
- Versioned: `spec.v2.json` `version`, printed by `score.mjs` as `specVersion` so results of two versions are told apart; a change to a scale or rule is a new version. v2: the `complexity-stratum` scale is an estimated human-time bucket (was S/M/L/XL), so `inputReadiness` is version 2; the other four dimensions are unchanged at 1.
- Code: `score.mjs`, `validate.mjs`. Test: `core/test/evaluate-task-dimensions.test.ts`.
