---
name: factory-pr-land
description: Take a pull request you pushed to landable in one bounded loop — wait for its CI checks to settle, fix red checks at the root cause, address and reply to review feedback, and repeat until CI is green and no review comment is left unanswered. Use right after you push and open or update a pull request, or when asked to "wait for CI", "fix the failing checks", "address the review" or "land this PR".
metadata:
  requires-tools: gh
  requires-connections: github
---

# Land a pull request (Bellows task)

`command -v factory-gate` succeeds → this is a Bellows task: follow this file.

Read `/usr/local/share/bellows-toolkit/skills/pr-land/SKILL.md` — the dev-toolkit plugin this
image bakes — and follow it: it owns the loop, the caps and the finish report. Read every
`${CLAUDE_PLUGIN_ROOT}` path it names as the same path under `/usr/local/share/bellows-toolkit`,
reading `${CLAUDE_PLUGIN_ROOT}` as `/usr/local/share/bellows-toolkit`.

A failed, timed-out or empty read of that file, or of the helper it names, is an infrastructure
blocker: stop and report it. Never improvise the missing file.

## Bellows substitutions

The core's loop stands, with these pieces swapped in:

- **The helper's path.** The core runs `sh ${CLAUDE_PLUGIN_ROOT}/skills/pr-land/pr-status.sh`;
  here that is `sh /usr/local/share/bellows-toolkit/skills/pr-land/pr-status.sh`, a fixed
  root-owned path your shell can read. Exit 2 means it could not read the pull request; the
  reason is on stderr.
- **Fixing a red check** (the core's step 3, "Your change"): run the relevant declared gates —
  the names under `gates:` in `.bellows.yaml`, one per call: `factory-gate <name>`. The answer's
  `exitCode` 0 is a pass; otherwise its `output` tail says what to fix (a gate that sets
  `filter: true` also takes `--filter <tests>`, see the factory-gates skill). When
  `factory-gate` reports no gates, run the failing check's own command instead.
- **The branch.** Stay on the task branch: commit and push there, never check out or switch to
  another one.
- **The merge.** Never merge, close or reopen the pull request, and never enable auto-merge.
  Factory's publish after your turn reuses this pull request and never pushes over your commits.
