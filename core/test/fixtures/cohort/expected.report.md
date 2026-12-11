# Cohort report

Metrics v1, report v1. Evidence schema versions: v1 (23). Rubric versions: unrecorded (23).
Window: by finish, 2030-01-01T00:00:00.000Z to 2030-02-01T00:00:00.000Z (to exclusive).
Strata by complexity; minimum n 5; bootstrap seed 20300101, 1000 resamples, level 0.95.

## Cohort

Documents 23: rejected 0, duplicates 0, outside window 1, no window stamp 1, rubric mismatch 0, in cohort 21, in scope 17.
Excluded from code-delivery metrics: archived 1, kind_plan 1, kind_spike 1, not_delivered_by_design 1.

## Autonomy horizon

Largest estimated human-time bucket whose autonomous delivery rate is at least 0.5: none (unmeasured). Tasks without a bucket: 17.

| Bucket | n | Unmeasured | Autonomous | Rate | 95% interval | Status |
| --- | --- | --- | --- | --- | --- | --- |
| <15m | 0 | 0 | 0 | – | – | no_data |
| 15-60m | 0 | 0 | 0 | – | – | no_data |
| 1-4h | 0 | 0 | 0 | – | – | no_data |
| >4h | 0 | 0 | 0 | – | – | no_data |

## overall

In scope 17 of 21. Excluded: archived 1, kind_plan 1, kind_spike 1, not_delivered_by_design 1.

| Metric | n | Unmeasured | Estimate | 95% interval | Status |
| --- | --- | --- | --- | --- | --- |
| delivery_rate | 15 | 2 | 0.7333 | [0.4805, 0.891] | ok |
| first_pass_yield | 15 | 2 | 0.5333 | [0.3012, 0.7519] | ok |
| autonomous_delivery_rate | 15 | 2 | 0.3333 | [0.1518, 0.5829] | ok |
| human_touch_time | 0 | 17 | – | – | unmeasured |
| cost_per_delivered_wall_clock_ms | 14 | 3 | between 12092307.6923 (lower bound) and unbounded | – | unmeasured |
| cost_per_delivered_tokens | 14 | 3 | between 18230.7692 (lower bound) and unbounded | – | unmeasured |
| rework | 11 | 2 | mean 0.3636, median 0 | mean [0, 0.8182], median [0, 1] | ok |
| escaped_defects | 0 | 17 | – | – | unmeasured |
| autonomous_throughput | 15 | 2 | 0.1613 | [0.0323, 0.2903] | ok |
| delivered_per_engineering_hour | 0 | 17 | – | – | unmeasured |

## large

In scope 6 of 9. Excluded: archived 1, kind_plan 1, not_delivered_by_design 1.

| Metric | n | Unmeasured | Estimate | 95% interval | Status |
| --- | --- | --- | --- | --- | --- |
| delivery_rate | 4 | 2 | – | – | n_below_min |
| first_pass_yield | 4 | 2 | – | – | n_below_min |
| autonomous_delivery_rate | 4 | 2 | – | – | n_below_min |
| human_touch_time | 0 | 6 | – | – | unmeasured |
| cost_per_delivered_wall_clock_ms | 4 | 2 | between 20460000 (lower bound) and 34100000 | – | unmeasured |
| cost_per_delivered_tokens | 4 | 2 | between 31875 (lower bound) and 53125 | – | unmeasured |
| rework | 3 | 2 | – | – | n_below_min |
| escaped_defects | 0 | 6 | – | – | unmeasured |
| autonomous_throughput | 4 | 2 | – | – | n_below_min |
| delivered_per_engineering_hour | 0 | 6 | – | – | unmeasured |

## medium

In scope 2 of 2 (n below 5: flagged). Excluded: none.

| Metric | n | Unmeasured | Estimate | 95% interval | Status |
| --- | --- | --- | --- | --- | --- |
| delivery_rate | 2 | 0 | – | – | n_below_min |
| first_pass_yield | 2 | 0 | – | – | n_below_min |
| autonomous_delivery_rate | 2 | 0 | – | – | n_below_min |
| human_touch_time | 0 | 2 | – | – | unmeasured |
| cost_per_delivered_wall_clock_ms | 2 | 0 | – | – | n_below_min |
| cost_per_delivered_tokens | 2 | 0 | – | – | n_below_min |
| rework | 1 | 0 | – | – | n_below_min |
| escaped_defects | 0 | 2 | – | – | unmeasured |
| autonomous_throughput | 2 | 0 | – | – | n_below_min |
| delivered_per_engineering_hour | 0 | 2 | – | – | unmeasured |

## small

In scope 9 of 10. Excluded: kind_spike 1.

| Metric | n | Unmeasured | Estimate | 95% interval | Status |
| --- | --- | --- | --- | --- | --- |
| delivery_rate | 9 | 0 | 0.7778 | [0.4526, 0.9368] | ok |
| first_pass_yield | 9 | 0 | 0.6667 | [0.3542, 0.8794] | ok |
| autonomous_delivery_rate | 9 | 0 | 0.3333 | [0.1206, 0.6458] | ok |
| human_touch_time | 0 | 9 | – | – | unmeasured |
| cost_per_delivered_wall_clock_ms | 8 | 1 | between 6300000 (lower bound) and unbounded | – | unmeasured |
| cost_per_delivered_tokens | 8 | 1 | between 8625 (lower bound) and unbounded | – | unmeasured |
| rework | 7 | 0 | mean 0.1429, median 0 | mean [0, 0.4286], median [0, 0] | ok |
| escaped_defects | 0 | 9 | – | – | unmeasured |
| autonomous_throughput | 9 | 0 | 0.0968 | [0, 0.1935] | ok |
| delivered_per_engineering_hour | 0 | 9 | – | – | unmeasured |
