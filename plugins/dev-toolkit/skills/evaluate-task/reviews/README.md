# Review findings v1

What reviewers kept finding over many tasks, so a recurring mistake is fixed once upstream (the
agent's instructions, a skill, a lint rule, a test helper) instead of in every review. A script
lists each task's review rounds with their words; a model, the judge, splits them into classed
findings; a script counts the classes and names the ones that recur.

| Step | Code | Test |
| --- | --- | --- |
| Rounds of one task: Codex `.out` reads, `reviewer` subagents, a review service's JSON answer, GitHub comments | `collect.mjs` | `core/test/evaluate-task-reviews.test.ts` |
| Classes, severity, outcome, confidence scale; where each class is addressed | `taxonomy.v1.json` | same |
| Label document and its check | `label.schema.v1.json`, `lib.mjs` (`checkLabelSet`) | same |
| Counts per class, patterns, reviewer noise | `aggregate.mjs <dir>` | same |
| GitHub comment text and path | `../evidence/enrich.mjs` → `review_comment` `detail` in `../evidence/extract.mjs` | `core/test/evaluate-task-enrich.test.ts` |

## Judge protocol

The judge gets one task's `<task>.rounds.json` and `taxonomy.v1.json`, and writes `<task>.labels.json`
(`label.schema.v1.json`) beside it.

- **Split, then class.** One finding per defect a round raises: a numbered item, a line of a named
  reviewer's findings, a comment. "No blockers." with no nitpicks, or a `clean` verdict, lists the
  round under `clean`. Every round with text is clean or has a finding (`checkLabelSet`).
- **Class** from the taxonomy's rules; below confidence 0.4 use `unknown`. **Severity** as the
  reviewer marked it. **Outcome** from what followed in the transcript (a later round, an edit, a
  reply), `unknown` when the files given do not say.
- **Summary** is the defect in one plain sentence, under 240 characters, with no person, customer,
  repository or hostname; `path` when the finding names a file.
- One judge may label several tasks; it never edits a rounds file.

## Running it

```
node collect.mjs --task <id> --evidence ev/<id>.json tx/<id>.*.jsonl > rv/<id>.rounds.json
# the judge writes rv/<id>.labels.json for each rounds file with a round that has text
node aggregate.mjs rv --format md > review-patterns.md
```

A local session's transcript is `~/.claude/projects/<dir>/<session>.jsonl`; pass its subagent
transcripts too, so an async reviewer's report is found.

## Invariants

- Deterministic: no clock, no network, stable order; exit 2 on usage or unreadable input.
- A source with nothing given, a reviewer with no report, and GitHub comments without text are `unmeasured` with the reason, never zero rounds.
- A Codex round is a read of the `.out` file, never the `codex exec` call; one file with the same words is one round, and one tool_use id is one call.
- A named review is recognised by its answer's shape (`done`, `verdict`, `findings`), never a command name, and counts once per command, from its last `done: true` answer.
- `aggregate.mjs` stops on an unsound label set; a rounds file without labels is `unlabelled`, never clean.
- A pattern is a class other than `unknown` in at least `--min-tasks` tasks (default 2); `rejectedShare` per source is unmeasured with no findings.
- OpenCode transcripts are not read: their reviews are not counted.
