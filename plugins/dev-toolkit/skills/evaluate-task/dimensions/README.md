# Engineering loop dimensions v1

Five independent readings of one finished task, refining the v1 rubric (`../rubric.md`) rather than
replacing it. `spec.v1.json` is the definition; `score.mjs` reads one evidence document
(`../evidence/schema.v1.json`) and never the raw board or transcript.

```
node score.mjs <evidence.json>                          # the vector of five, plus the v1 counts
node validate.mjs <labels-dir> <score-output.json>...   # agreement with human labels
```

| Dimension | Reads | v1 term | Deterministic | Semantic (judge) |
| --- | --- | --- | --- | --- |
| outcome | `delivery`, last run | result gate | delivery state, last run failed, delivered despite it | acceptance met |
| autonomy | `runs`, `questions` | B1, B2, B3 | rework runs, clarifications apart, human touch (unmeasured) | intervention kind, safe escalation (positive) |
| efficiency | `cost`, `gates`, `questions` | B4 | gate vs agent vs waiting, turns, tokens | wait avoidable |
| discipline | `gates` | observations | gates ran, failed, final green | verification quality, scope adherence, test-first |
| inputReadiness | task | flag `planning` | planning time (unmeasured) | spec clarity, complexity (a stratum) |

## Invariants

- No composite: five bands, no total, no rank. Their causes differ (a slow gate is not rework, a
  healthy question is not a fault), so a sum hides the one an owner can fix and ranks tasks on a blend.
- A band is 1 (best) to 4, or a state: `unmeasured`, never 0, or `needs_judge` with a protocol.
- Gate time is not charged to the agent: `agentAndSetupMs` is wall clock minus gate time.
- A run after a gate failure with no new commit is a gate retry, not rework; so is an infrastructure rerun.
- A question is a clarification, counted apart from rework; its wait is efficiency `waitingMs`, never agent time.
- Gate time unmeasured keeps its lower bound; agent time, gate share and the efficiency band are unmeasured.
- Complexity is a stratum to compare within, never a score.
- A judge writes its band as `{state:"measured", value, basis:"judge"}` into the output; `validate.mjs` compares it.
- Labels: `{task, labeler, bands}` per task, one band or `"unmeasured"` per dimension; real labels stay private.
- Versioned: `spec.v1.json` `version`; a change to a scale or rule is a new version.
- Code: `score.mjs`, `validate.mjs`. Test: `core/test/evaluate-task-dimensions.test.ts`.
