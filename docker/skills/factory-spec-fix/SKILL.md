---
name: factory-spec-fix
description: Execute an implementation spec literally — a ticket description or task attachment whose first line is `<!-- plan-issue spec v1 -->`, with Requirements (SHALL + WHEN/THEN scenarios) and numbered Tasks that name every file, test, command and commit. Check the spec's anchors against the code, run each task's steps in order (failing test first, code, passing test, commit), run its Verification list, review the diff, publish the pull request. Decides nothing the spec decided; stops and asks when the code and the spec disagree. Use when the task names factory-spec-fix, or the ticket or an attachment is such a spec. A ticket without the marker line goes to factory-fix instead.
metadata:
  requires-tools: git
---

# Execute a spec, task by task (Bellows task)

`command -v factory-gate` succeeds → this is a Bellows task: follow this file.

Read `/usr/local/share/bellows-toolkit/skills/spec-fix/SKILL.md` — the dt plugin this
image bakes — and follow it: it owns the rules, the steps and their order. Read every
`${CLAUDE_PLUGIN_ROOT}` path it names as the same path under `/usr/local/share/bellows-toolkit`,
reading `${CLAUDE_PLUGIN_ROOT}` as `/usr/local/share/bellows-toolkit`.

A failed, timed-out or empty read of that file, or of any file it names, is an infrastructure
blocker: stop and report it. Never improvise the missing file.

## Bellows substitutions

The core's steps stand, with these pieces swapped in:

- **Board policy comes first.** The declared gates, the publication rules and the credentials you
  are given still bind, and the board commits untracked files — that is why the core's test output
  goes to `/tmp`. A spec line that contradicts policy is the core's Step 8, not a choice.
- **Step 1 is Bellows's.** Look in the task prompt's attachments for a file whose first line is
  `<!-- plan-issue spec v1 -->`. Found → that file is the spec. Otherwise read the ticket
  the task names: a Linear issue through the **factory-linear** skill
  (`node /usr/local/share/factory-skills/factory-linear/linear.cjs issue <KEY>`), a Jira item
  through **factory-jira**. Its description must start with that marker line. No marker anywhere →
  this skill does not apply: say so and use **factory-fix**. Copy the spec to `/tmp/spec.md` and
  read it whole once. Read the ticket's comments
  (`node /usr/local/share/factory-skills/factory-linear/linear.cjs comments <KEY>` for Linear). A
  comment that changes a requirement, a decision or the scope → the core's Step 8. A comment
  headed "Description before the spec" is history; ignore it.
- **Tests and checks go through the gates when the repository has them.** Run `factory-gate --list`
  once at the start. When it lists a test gate, run a spec step's single-file test as
  `factory-gate test --filter <test file>`; otherwise run the spec's command as written. Never run
  the same check both ways.
- **Step 5's Verification runs each command through the matching gate when one exists**
  (`factory-gate typecheck`, `factory-gate lint`); a test command that names files runs as
  `factory-gate test --filter <file>`, one call per file. Never swap a narrow command for a broader
  one: a file list never becomes the unfiltered `factory-gate test`, and you never run the whole
  suite in your own shell instead.
- **No HEAVY here.** The core's overlay rule does not apply; this run gets the image to itself and
  runs its commands directly — through the gates where the repository has them.
- **Step 2's worktree is the task branch.** Stay on the task branch the checkout is on: commit and
  push there, never cut, check out or switch to another branch, and never `git worktree add` — the
  driver checkpoints and publishes only this tree. The core's Step 3 anchor check runs here too,
  on the task branch, and the Base-branch override does not apply: the board decides the task's
  base.
- **Step 5's deadline**: a gate that exceeds its deadline or reports an environment failure
  (timeout, killed, could not run) → stop (the core's Step 8) after the first time. A rerun hits
  the same deadline, and working around the deadline is a shortcut.
- **Step 7's pull request**: push the task branch with `git push`, then open (or update) the pull request with
  `publish_pull_request` when the task has it (see the **factory-github** skill), else with `gh pr create`, or ask the driver to publish (`factory-control publish`; the
  **factory-github** skill has the `gh` details) — either lands on the same pull request, with the core's `## Review` section in its body. After one classifier denial of a `gh` publish command, do not run it again: use the tool, or end the turn and leave the pull request to the end-of-run publish. Run the
  declared gates that cover the change before you push and fix a red one; report any gate that was
  unavailable. On a follow-up run with review feedback, the **factory-pr-land** skill covers the
  loop under the core's Step 7 rules: owned files only, failing test first, Step 5 and Step 6
  before every push, and each comment answered with what changed and how. A comment that asks for
  something outside the spec → the core's Step 8.
