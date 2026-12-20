---
name: spec-fix
description: Execute an implementation spec literally — an issue (Linear or GitHub) or a file whose first line is `<!-- plan-issue spec v1 -->`, with Requirements (SHALL + WHEN/THEN scenarios) and numbered Tasks that name every file, test, command and commit. Checks the spec's anchors in a worktree at the spec's base branch, runs each task's steps in order (failing test first, code, passing test, commit), runs its Verification list, reviews the diff and opens the pull request. Decides nothing the spec decided; stops and asks when the code and the spec disagree. Use for "/dt:spec-fix", "execute this spec", or an issue written by plan-issue. An issue without the marker line goes to /dt:fix instead.
metadata:
  requires-tools: git
---

# Execute a spec, task by task

The spec was researched and decided before this run. Your job is to carry it out exactly, not to
improve it. The repository's own `AGENTS.md` / `CLAUDE.md` still bind; a spec line that contradicts
them is a stop (Step 8), not a choice.

## Rules

- **Follow, do not decide.** Use the spec's names, signatures, strings, test names, file placement
  and commit messages exactly. A step that seems to leave a choice open is a stop, not a guess.
- **Only the files a task owns.** Each task's `Owns:` line lists every file it may touch. A change
  that needs another file is a stop.
- **Paste code blocks as given.** Adjust only indentation and the imports the surrounding file needs.
- **Order is fixed.** Tasks in number order, steps in number order. Never merge two tasks into one
  commit, never skip a RED step, never amend a commit.
- **Test output goes to files.** Write every test, lint or typecheck run to a file under `/tmp`
  (never inside the repository) and read only the verdict and the failures from it.
- **Run the spec's commands as written.** Through HEAVY when the repository's overlay names the
  command heavy — HEAVY is `${CLAUDE_PLUGIN_ROOT}/skills/fix/scripts/heavy.sh`, and the overlay is
  the repository's `<repo root>/.claude/dev-toolkit.md` (its Heavy commands section); every other
  command runs in your own shell. Never run the same check both ways.
- **Never hardcode ids, never disable or skip a test, never `--no-verify`.** If the spec seems to
  require one of these, stop.

## Step 1 — Get the spec

The argument names the spec: a Linear key or issue URL, a GitHub issue number or URL, or a path to
a spec file. Whatever it names must start with the marker line
`<!-- plan-issue spec v1 -->`.

1. **A path**: read the file; its first line is the marker → that file is the spec. A failed read
   is a STOP, never "no spec → use fix". No marker on a successful read → this skill does not
   apply: say so and use **`/dt:fix`**.
2. **An issue**: run
   `sh ${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh <argument>` — the `TRACKER=` it prints names the
   backend, and **Fetch** is
   `sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/fetch.sh <argument> <scratchpad>`,
   `sh ${CLAUDE_PLUGIN_ROOT}/trackers/linear/fetch.sh <argument> <scratchpad>` or
   `sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/fetch.sh <argument> <scratchpad>` (detect exit 6 — a
   bare key that could belong to Linear or Jira — is ambiguous: ask the user once which tracker it
   is, then fetch with that backend). It prints `REF=`,
   `FILE=` and `SPEC=`. A non-zero exit is a failed read: STOP and report the script's stderr,
   never "no spec → use fix". `SPEC=yes` on a successful read → proceed with the `FILE=` it
   printed; `SPEC=no` → say so and use **`/dt:fix`**.
3. Copy the spec to `/tmp/spec.md` and read it whole once.
4. Read the ticket's comments — the fetch script's `FILE=` JSON carries every comment, oldest
   first, whichever tracker answered. A comment that changes a requirement, a decision or the
   scope → stop (Step 8). A comment headed "Description before the spec" is history; ignore it.

## Step 2 — Worktree

Everything from the first edit on runs inside a dedicated git worktree, created as
`${CLAUDE_PLUGIN_ROOT}/skills/fix/SKILL.md` Phase 1 creates it, with `<N>` from the spec's source:
a Linear key lowercased (`eng-n`), a GitHub issue its number, a file path a short tag of your
choosing, kept consistent for the run. One override:

- **The spec's `Base branch` (`## Impact`) wins over default-branch discovery**: branch the
  worktree off `origin/<spec base>` (`git worktree add … origin/<spec base>`) and open the pull
  request against it (`gh pr create --base <spec base>`). With no `Base branch` line, Phase 1's
  default branch stands.

## Step 3 — Check the anchors before any edit

Inside the worktree Step 2 created, for every row of `## Context` and every `` `path` › `symbol` ``
in `## Tasks` whose line does not say `(new)`:

```bash
git grep -n -F '<symbol>' -- '<path>'
```

No match, a missing file, or code that plainly does not do what `## Context` says it does today → stop
(Step 8) and report each mismatch. Do not edit anything until every anchor matches.

## Step 4 — Each task, in order

For `### Task n`, go through its steps one by one:

1. **RED step** (`Run: … → expect FAIL with <text>`): run it. It must fail, and its output must contain
   the expected text. It passes, or fails with different text → stop (Step 8) with the output.
2. **Code steps**: make exactly the change the step describes, at the anchor it names.
3. **PASS step** (`Run: … → expect PASS`): run it. It fails → read the failure, fix it inside the
   task's `Owns:` files, run only that test again. The same failure three times → stop (Step 8);
   never a fourth blind edit.
4. **No test** (`No test: <reason>` instead of a RED step): make the change and run any command the
   task lists.
5. **Commit**: `git status --porcelain` must list only files from `Owns:` — anything else is a stop.
   Then `git add` exactly those files and `git commit -m '<the task's Commit: line>'`.

A task is done only when its last PASS step is green and its commit exists; only then start the next.

## Step 5 — Verification

Run the `## Verification` commands in order, each once, as written — through HEAVY when the overlay
names one.

- A test or check failure inside a file some task owns → fix it, re-run only that command, and
  commit as `fix: <one line>` under the same files rule.
- A failure that needs any other file → stop (Step 8).
- A test that fails once, sits outside every task's `Owns:` files, and passes when re-run alone →
  record it in the PR body as an unrelated flake and continue.

## Step 6 — Local review gate

**Review is the one step that does not skip.** The Local review gate runs before the first push on
every run. Publish without a clean round only when no reviewer can run here (no subagent tool and
no headless reviewer CLI) or the review failed twice (an error or an empty answer). "The diff is
small" and "the task said work directly" are not reasons. State either reason in the Review section (Step 7).

Review the exact diff about to be pushed: before the first push
`git diff $(git merge-base origin/<base> HEAD)..HEAD`, afterwards `git diff origin/<branch>...HEAD`.
Run the review as a subagent (Claude Code: `general-purpose`; OpenCode: `general`) with the diff, the
spec path and this instruction: "Check the diff against the spec's Requirements, Tasks and Guardrails
and the repo's AGENTS.md. Report only defects — a scenario not implemented or tested as written, a
file outside the tasks' Owns lines, a broken repo rule — each with file:line and the fix, or exactly
NO ISSUES."

Fix each defect inside the owned files (test first when behaviour changes), re-run the affected test
and Step 5, commit as a new commit. At most 5 review rounds; still not clean → stop (Step 8). A finding
that asks for something the spec does not say → stop (Step 8), do not implement it.

## Step 7 — Publish

Push the branch and open (or update) the pull request with `git push` and
`gh pr create --base <the branch Step 2 chose>`; the PR body names the spec's ticket and lists
every task with its commit, and carries a `## Review` section in this format:

```
## Review
- Reviewer: <subagent type or CLI>
- Rounds: <n>
- Findings: <n blockers, n nitpicks>
- Fixed: <each finding, what changed>
- Rejected: <each finding, why>
(or: Not run — <one of the two reasons>)
```

On a follow-up run with review feedback (the **`/dt:pr-land`** skill covers the loop):
each comment is fixed under the same rules — owned files only, failing test first, Step 5 and Step
6 before every push — and answered with what changed and how. A comment that asks for something
outside the spec → stop (Step 8).

## Step 8 — Stop and ask

Stop instead of guessing when:

- an anchor does not match the code (Step 3);
- a RED step passes, or fails with text other than the spec's;
- the same failure repeats three times;
- a change needs a file outside the task's `Owns:` line;
- the spec contradicts itself, the repository's AGENTS.md, a ticket comment or a review comment;
- the spec asks for a shortcut (a skipped test, a hardcoded id, a disabled check);
- the local review gate is not clean after 5 rounds.

Ask once, with: the spec line (quote it, with its task and step number), what you observed (the
command and the relevant output lines), and the options you see. Commit what is already green
first; never leave a half-made step uncommitted. Resume from the step you stopped at once the
answer arrives.

## Step 9 — Done

Report: the PR URL, each task with its commit sha, the Verification results, the Review section, and
anything you stopped on with its answer.
