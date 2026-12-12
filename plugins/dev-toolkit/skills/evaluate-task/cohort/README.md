# Cohort metrics v1

Rates and costs over a cohort of finished tasks, from evidence documents (`../evidence/schema.v1.json`).
`metrics.v1.json` defines each metric (numerator, denominator, exclusions, missingness, window, strata,
uncertainty); `report.mjs` computes them. No rankings: strata are complexity, executor or kind, never a person.

```
node report.mjs <evidence-dir> [--manifest m.json] [--defects d.json] [--format md|json] [--min-n 5] [--by executor|model|skill-version]
```

Local run: `bellows job investigate <id> --json` → `../evidence/extract.mjs --board` → one file per task in a
directory → `report.mjs`. Deterministic: no clock, no network, stable order. Exit 2 on bad input.

| Concern | Code | Test |
| --- | --- | --- |
| Metric definitions, constants | `metrics.v1.json` | `core/test/evaluate-task-cohort.test.ts` |
| Per-task facts (delivered, corrections, touches) | `report.mjs` `analyse` | same |
| Wilson interval, seeded bootstrap | `report.mjs` `wilson`, `bootstrap` | same |
| Cohort accounting, exclusions, strata, small n | `report.mjs` `buildReport` | same |
| Autonomy horizon per human-time bucket | `report.mjs` `autonomyHorizon` | same |
| Variants per complexity stratum: goal-met rate, median and p90 system time and total USD, Pareto | `report.mjs` `variantStrata`, `variantRows`; `../dimensions/primary.mjs`; `../cost/prices.v1.json` | same |
| Expected report, fixtures | `core/test/fixtures/cohort/` | same |

## Manifest

`{window:{by:"finish"|"start",from,to}, strata:["complexity"], minN, rubricVersion, tasks:{<id>:{complexity,
acceptanceMet, executor, kind, humanTime, archived, notDeliveredByDesign, rubricVersion}}}`. `acceptanceMet` (`met`, `partly`, `not_met`, `unmeasured`) is the judge's answer; without it a task's goal met is `needs_judge`. `<id>` is `source.id`, or the file name
without `.json` when null (local). The evidence document carries none of these, so the manifest does.

## Invariants

- Window: by finish (`task.endedAt`) unless the manifest says start (`task.startedAt`, the first run's creation, not a resumed claim); `from` inclusive, `to` exclusive, UTC. A task with no stamp is `unwindowed`.
- Scope: archived, not-delivered-by-design and kind spike or plan tasks are out of every metric; counted per stratum.
- Missing is never 0: a task whose input is unmeasured leaves that metric's denominator and is counted in `unmeasured`.
- Correction: a `follow_up` or `rerun` run, or a `retry` with a new commit. A gate-only retry, a resumption after an infrastructure failure and a question are not.
- Human touch: a non-first run, a question answer, a `stop` or `review_comment` by a human. The merge is not.
- Cost: all in-scope tasks, failed and abandoned included, over delivered; wall clock and tokens. One in-scope task with that cost unmeasured, whatever its delivery, makes the ratio `unmeasured`, with a `lowerBound` (measured cost over every delivery) labelled as such; never a partial sum.
- Human touch time and delivered per engineering hour are unmeasured: no document field carries human active time.
- Escaped defects need `{defectsVersion:1, observedThrough, observationDays, defects:[{id, fixesTask}]}`; without it, unmeasured.
- Intervals: Wilson (z 1.96) for rates; percentile bootstrap, seed and resamples fixed in `metrics.v1.json`, for means, medians, ratios.
- An estimate with n below the minimum (default 5) is withheld (`n_below_min`) and its stratum flagged `smallN`.
- Autonomy horizon: the largest `humanTime` bucket (`<15m`, `15-60m`, `1-4h`, `>4h`, the `complexity-stratum` answer, in the manifest) whose autonomous delivery rate is at least 50%. A bucket with n below the minimum has no rate and is reported "cohort too small"; a task with no bucket is counted, never placed. No sized bucket reaching 50% gives no horizon.
- `--by` groups in-scope tasks by `variant.<key>` of the evidence; a missing field is the variant `unknown`, not dropped. Variants are compared only within one complexity stratum (`manifest.tasks[].complexity`, else `unassigned`): each stratum has its own rows and front. Per variant: the goal-met rate (`met` over the tasks with a goal-met value, `partly` and `not_met` counted apart; `needs_judge` and unmeasured left out and counted), median and nearest-rank p90 of `systemMs` and `totalUsd` (`../dimensions/primary.mjs`, the same as `score.mjs`), and Pareto membership on the medians of `systemMs` and `totalUsd` over its goal-met tasks that have both (no other variant is at least as low on both and lower on one). An unmeasured value is left out of a median and counted in `unmeasured`, never 0; a task with no `totalUsd` because a part is unmeasured stays out of the dollar median. An estimate below the minimum n is withheld. Variants are never ranked or summed; one with fewer than the minimum goal-met tasks gets no Pareto verdict. The report states the price table version and date, the rates (a baseline) and the versions its documents were priced with.
- The report names no person, author or task.
