---
name: factory-fix
description: Fix an issue end to end under TDD — fetch it, reproduce it with a failing test, fix, review, publish the PR and land it. Runs inside a Bellows task: it routes to the dt plugin's fix practice and swaps in the platform pieces — the gates, the ticket helpers, the task branch, publishing. Use when asked to "fix the bug", "fix this issue", "work ticket ABC-1234", or handed a ticket with no further instructions.
metadata:
  requires-tools: git
---

# Backend bug fix, end to end (Bellows task)

An **optional playbook**: a suggested order for taking a bug from ticket to a merge-ready draft PR
without pausing for approval at each step. The task's objective, the repo's own instructions and
the board's policy come first; use the steps that fit and skip the ones that do not. It stops for
exactly two things: an infrastructure blocker it cannot fix, and a genuine contradiction (Step 7).

**The order is a suggestion, not a graph.** Go back whenever the evidence says so — a red gate, a
review finding, a ticket comment you missed, a wrong module — and redo the steps that revision
invalidates. Evidence from before a revision (a green gate, a clean review) does not carry over:
rerun what the change touched before you publish or finish. What is *required* is policy, and the
board enforces it whatever this playbook says: the declared gates over the final tree, the
publication rules, the credentials you are given. This file only suggests how to meet them.

**Review is the one step that does not skip.** The Local review gate runs before the first push on
every run. Publish without a clean round only when no reviewer can run here (no subagent tool and
no headless reviewer CLI) or the review failed twice (an error or an empty answer). "The diff is
small" and "the task said work directly" are not reasons. State either reason in the Review section.

Everything here is stack-agnostic. **Discover the project's conventions first (Step 0) and use
them** — the commands in this skill are placeholders, not literals.

## The practice

`command -v factory-gate` succeeds → this is a Bellows task: follow this file.

Read `/usr/local/share/bellows-toolkit/skills/fix/practice.md` — the dt plugin this image
bakes — and follow it: it owns the Practices, Steps 0 through 5.12 and the Local review gate. Where
this file and the practice disagree, this file wins. Read every `${CLAUDE_PLUGIN_ROOT}` path the
practice names as the same path under `/usr/local/share/bellows-toolkit`, reading `${CLAUDE_PLUGIN_ROOT}` as `/usr/local/share/bellows-toolkit`.

A failed, timed-out or empty read of the practice or any file it names is an infrastructure
blocker: stop and report it. Never improvise the missing file.

## Agents

On the claude executor the agents fix-planner, implementer and reviewer are listed: plan with
`subagent_type: fix-planner` before Step 5, telling it to write the plan to
`$TMPDIR/factory-fix-plan.md`, then follow that file; run the [Local review gate](#local-review-gate) with
`subagent_type: reviewer` — the practice runs it as a subagent too (Claude Code: `reviewer` when
listed, else `general-purpose`; OpenCode: `general`). On opencode, skip this.

## Substitutions

The practice's generic steps map onto this board like this:

- **Step 1's ticket** comes from the **factory-jira** skill, or the **factory-linear** skill for a
  Linear issue (a `linear.app` URL, or a bare key when only Linear is bound). In short: find the
  in-progress ticket assigned to the current user, or take the key the user gave. One match, use
  it; several, list them and ask; none, ask for a key.
- **Tests and checks go through the declared gates whenever the repository has them: through
  `factory-gate`, filtered when a gate accepts a filter. The full suite runs once, at the end —
  finishing runs the gates in full, except `on_demand` ones — run each one your change touches once yourself, unfiltered.
  A red-green loop you expect to take more than two runs is delegated
  to a subagent, and its test runs through the gates where the repository declares them.**
- **Step 5.1's branch**: Stay on the task branch the checkout is on: commit and push there, never
  cut, check out or switch to another branch, and never `git worktree add` — the driver
  checkpoints and publishes only this tree. The practice's hotfix rule still picks the pull
  request's base.
- **No HEAVY and no CLEANUP here.** The practice's overlay rules about `sh HEAVY` do not apply;
  this run gets the image to itself and runs its commands directly.
- **5.13's pull request**: push the task branch, then open (or update) the pull request with the
  Bellows tool `publish_pull_request` when the task has it, else yourself with `gh pr create`, or
  ask the driver to publish (`factory-control publish`) — a pull request you opened on the task
  branch is the one it reuses, never a duplicate. After one classifier denial of a `gh` publish command, do not run it again: use the tool, or end the turn and leave the pull request to the end-of-run publish.

## Step 5.13 — Publish the pull request

Push the task branch with `git push` and open (or update) the pull request with `publish_pull_request`
when the task has it (see the factory-github skill), else yourself with `gh pr
create`, or ask the driver to do it —
either lands on the same pull request. Run the declared gates that cover your change first and fix a red one before you push;
report any that were unavailable. The pull request body carries the practice's `## Review` section.
Finish with the work committed on the task
branch.

## Step 6 — Land the PR (one loop, max 5 iterations)

On the run that fixed the ticket there is nothing to poll; finish at 5.13. On a follow-up run,
after review feedback arrives, the PR exists and this loop applies. Per iteration:

1. Poll the checks. Red → fix the **root cause** and re-push. Never bypass a check to make it green.
2. Read the review feedback — the **review summary** as well as the line comments; the substantive
   objection is often in the summary.
3. Address each comment under the same rules that got you here: TDD red→green, surgical changes, no
   hardcoded ids, and 5.10 plus the review gate before every push.
4. Reply to each comment saying *what changed and how*, not just the SHA.

Exit when the checks are green and nothing is unaddressed. Hand back early on the 5-iteration cap,
a contradiction (Step 7), or a blocker outside the diff (infra, secrets, a base-branch conflict
needing a product decision).

## Step 8 — Done

Do not declare done while CI is red. Confirm the final check status, then report: PR URL, CI
status, what the fix was, whether Step 4 built a harness, how many review iterations it took, and
anything left unresolved with the reason, and the Review section.
The report does not omit the Review section: a review round, or the reason none could run. "The diff is small" and
"the task said work directly" are not reasons.

## Local review gate

A headless review of the exact diff about to be pushed, run after lint and tests are green and
before every push. Record it in the Review section format the practice defines.

```
tries = 0
loop:
  if tries >= 5:
      Summarize what is still unresolved, ask the user how to proceed, and STOP.
      Do not push a diff the gate has not cleared.

  # The diff that will be pushed
  git diff origin/<branch>...HEAD                        # branch already on the remote
  git diff $(git merge-base origin/<base> HEAD)..HEAD    # before the first push

  Review it for correctness, error handling, security, and violations of the conventions in
  the repo's own AGENTS.md / CLAUDE.md — plus this skill's practices. Ask for actionable
  issues only, each with file:line and a concrete fix, and for an exact "NO ISSUES" when clean.

  if clean: break
  Fix every actionable issue. Behaviour change → test first, then fix. Re-run lint and the
  affected suites. Commit as a new commit.
  tries++
```

**Use the merge-base form before the first push.** A fixed `HEAD~N` offset silently drops the
earliest commits.

Run the review as a subagent (Claude Code: `reviewer` when listed, else `general-purpose`; OpenCode:
`general`) with the diff, or through a headless CLI if the environment has one. Skip pure style
nitpicks the linter already owns. If the review raises something that genuinely contradicts the
ticket or a practice above, treat it as Step 7 rather than degrading the fix to comply.
