# Evaluating tasks

`evaluate-task` says how well a finished task went, by one fixed measure: how often a person had to come back to it. It only
reads. It never posts, edits or reruns anything.

## Score one task

```
/dt:evaluate-task                 this session
/dt:evaluate-task #12             the sessions behind a pull request
/dt:evaluate-task 3f9c2a7e-…      a Bellows task, or a session id
```

A Bellows task needs the `bellows` CLI. Sessions are read from Claude Code's own transcripts on this machine.

A task that did not deliver gets no score. One that did starts at 100:

| Count | Penalty | At most |
| --- | --- | --- |
| Follow-up by a person, for any reason | −8 each | −40 |
| Failed or stopped run, unless infrastructure was the cause | −8 each | −15 |
| Question a person had to answer | −3 each | −12 |
| More than 120 minutes of working time | −10 | −10 |

| Score | Band |
| --- | --- |
| 95–100 | One-shot |
| 85–94 | Clean, minor rework |
| 60–84 | Delivered, costly to supervise |
| 0–59 | Delivered, rework-heavy |

The numbers live in [`rubric.md`](../skills/evaluate-task/rubric.md). Edit them there only.

## Read the scorecard

- **Every penalty names its evidence.** Check it when a score surprises you.
- **`unmeasured` is not zero.** The record could not answer, so the score is `provisional`.
- **`infra-loss` costs nothing.** Lost machines are not the task's fault.
- A question is not a mistake. A task that asked about a real ambiguity loses 3 points and saved you more.

Do not compare single scores of very different tasks. Look at several of one kind.

## Across many tasks

### What reviews keep finding

Ask in plain words: `/dt:evaluate-task what do reviews keep finding in these tasks?`, and name the tasks. It groups the
findings into patterns and says where to fix each one.

### Compare models, executors or skill versions

A script does this, from one evidence file per task. For Bellows tasks:

```bash
EVAL=/tmp/dt-toolkit/plugins/dev-toolkit/skills/evaluate-task   # a clone of the toolkit
mkdir -p evidence
for id in <task id> <task id>; do
    bellows job investigate "$id" --json > "$id.json"
    node "$EVAL/evidence/extract.mjs" --board "$id.json" > "evidence/$id.json"
done
node "$EVAL/cohort/report.mjs" evidence --by model   # or executor, or skill-version
```

It prints rates and cost with their uncertainty. It holds back an estimate for a group of fewer than 5 tasks, and it never
ranks people. The [cohort notes](../skills/evaluate-task/cohort/README.md) define each number.

A pattern that comes back belongs in `AGENTS.md`, a lint rule or a test, not in the next prompt.
