# Task rubric

The evaluate-task skill reads every number from this file. Changing the rubric means editing this
file only.

## 1. Result first

A task that did not deliver (acceptance criteria unmet, final checks red, or the agent gave up) is
`not-delivered` and gets no score. A task cancelled by a person, or lost to infrastructure, is
`excluded`.

## 2. Score: 100 minus come-backs and duration

A come-back is any time someone had to act on the task after it started, whatever the reason.

| # | Count | Penalty | Cap |
| -- | -- | -- | -- |
| B1 | Follow-up of any kind: a review round, a CI fix, a ruling, a resume, an added requirement | −8 each | −40 |
| B2 | Run that ended failed or stopped, not caused by infrastructure | −8 each | −15 |
| B3 | Question answered by a person during execution | −3 each | −12 |
| B4 | Working time above 120 minutes, without queue time and waits on a person | −10 | −10 |

The score starts at 100. Each row's penalty is its count times the penalty, never beyond its cap;
B4 applies once when the working time is above its threshold. The score never goes below 0.

| Score | Band |
| -- | -- |
| 95–100 | 1 — one-shot |
| 85–94 | 2 — clean, minor rework |
| 60–84 | 3 — delivered, costly to supervise |
| 0–59 | 4 — delivered, rework-heavy |

## 3. Where each count comes from

| Count | Local session | Hosted task |
| -- | -- | -- |
| B1 | A user message after the agent's done report | A follow-up run on the thread |
| B2 | A session that ended without a done report, or was interrupted | A run with status failed or stopped |
| B3 | A question tool call | A question on the thread |
| B4 | Active session time | Start to finish of each run, summed, minus waits on an answer |

## 4. Flags and observations (shown, never scored)

- `planning: external | in-task | none` — where the plan came from. Planning quality is not judged.
- `infra-loss: n` — runs interrupted by infrastructure and recovered; their reruns are not
  come-backs.
- Observations, one line each when the record has them: full test suite runs, red CI commits,
  review rounds, self-corrections.
- A count the record cannot answer is `unmeasured`, never zero, and the score is then marked
  `provisional`.
