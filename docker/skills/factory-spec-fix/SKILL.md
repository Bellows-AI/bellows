---
name: factory-spec-fix
description: Execute an implementation spec literally — a ticket description or task attachment whose first line is `<!-- plan-linear-issue spec v1 -->`, with Requirements (SHALL + WHEN/THEN scenarios) and numbered Tasks that name every file, test, command and commit. Check the spec's anchors against the code, run each task's steps in order (failing test first, code, passing test, commit), run its Verification list, review the diff, publish the pull request. Decides nothing the spec decided; stops and asks when the code and the spec disagree. Use when the task names factory-spec-fix, or the ticket or an attachment is such a spec. A ticket without the marker line goes to factory-fix instead.
metadata:
  requires-tools: git
---

# Execute a spec, task by task

The spec was researched and decided before this run. Your job is to carry it out exactly, not to
improve it. Board policy (the declared gates, the publication rules, the credentials you are given)
and the repository's own `AGENTS.md` / `CLAUDE.md` still bind; a spec line that contradicts them is a
stop (Step 8), not a choice.

## Rules

- **Follow, do not decide.** Use the spec's names, signatures, strings, test names, file placement
  and commit messages exactly. A step that seems to leave a choice open is a stop, not a guess.
- **Only the files a task owns.** Each task's `Owns:` line lists every file it may touch. A change
  that needs another file is a stop.
- **Paste code blocks as given.** Adjust only indentation and the imports the surrounding file needs.
- **Order is fixed.** Tasks in number order, steps in number order. Never merge two tasks into one
  commit, never skip a RED step, never amend a commit.
- **Test output goes to files.** Write every test, lint or typecheck run to a file under `/tmp`
  (never inside the repository: the board commits untracked files) and read only the verdict and
  the failures from it.
- **Test runs go through the gates when the repository has them.** Run `factory-gate --list` once at
  the start. When it lists a test gate, run a spec step's single-file test as
  `factory-gate test --filter <test file>`; otherwise run the spec's command as written. Never run
  the same check both ways.
- **Never hardcode ids, never disable or skip a test, never `--no-verify`.** If the spec seems to
  require one of these, stop.

## Step 1 — Get the spec

1. Look in the task prompt's attachments for a file whose first line is
   `<!-- plan-linear-issue spec v1 -->`. Found → that file is the spec.
2. Otherwise read the ticket the task names: a Linear issue through the **factory-linear** skill
   (`node /usr/local/share/factory-skills/factory-linear/linear.cjs issue <KEY>`), a Jira item through
   **factory-jira**. Its description must start with that marker line. No marker anywhere → this skill
   does not apply: say so and use **factory-fix**.
3. Copy the spec to `/tmp/spec.md` and read it whole once.
4. Read the ticket's comments (`node /usr/local/share/factory-skills/factory-linear/linear.cjs comments <KEY>`
   for Linear). A comment that changes a requirement, a decision or the scope → stop (Step 8). A
   comment headed "Description before the spec" is history; ignore it.

## Step 2 — Check the anchors before any edit

For every row of `## Context` and every `` `path` › `symbol` `` in `## Tasks` whose line does not say
`(new)`:

```bash
git grep -n -F '<symbol>' -- '<path>'
```

No match, a missing file, or code that plainly does not do what `## Context` says it does today → stop
(Step 8) and report each mismatch. Do not edit anything until every anchor matches.

## Step 3 — Branch

Stay on the task branch the checkout is on: commit and push there, never cut, check out or switch to
another branch, and never `git worktree add` — the driver checkpoints and publishes only this tree.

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

Run the `## Verification` commands in order, each once. Run each through the matching gate when
one exists (`factory-gate typecheck`, `factory-gate lint`). A test command that names files runs as
`factory-gate test --filter <file>`, one call per file. Never swap a narrow command for a broader
one: a file list never becomes the unfiltered `factory-gate test`, and you never run the whole suite
in your own shell instead.

- A test or check failure inside a file some task owns → fix it, re-run only that command, and
  commit as `fix: <one line>` under the same files rule.
- A failure that needs any other file → stop (Step 8).
- A gate that exceeds its deadline or reports an environment failure (timeout, killed, could not
  run) → stop (Step 8) after the first time. A rerun hits the same deadline, and working around the
  deadline is a shortcut.
- A test that fails once, sits outside every task's `Owns:` files, and passes when re-run alone →
  record it in the PR body as an unrelated flake and continue.

## Step 6 — Local review gate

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

Push the task branch and open (or update) the pull request with `git push` and `gh pr create`, or ask
the driver to do it (see the **factory-github** skill) — either lands on the same pull request. The PR
body names the spec's ticket and lists every task with its commit. Run the declared gates that cover
the change before you push and fix a red one; report any gate that was unavailable.

On a follow-up run with review feedback (the **factory-pr-land** skill covers the loop): each comment
is fixed under the same rules — owned files only, failing test first, Step 5 and Step 6 before every
push — and answered with what changed and how. A comment that asks for something outside the spec
→ stop (Step 8).

## Step 8 — Stop and ask

Stop instead of guessing when:

- an anchor does not match the code (Step 2);
- a RED step passes, or fails with text other than the spec's;
- the same failure repeats three times;
- a gate exceeds its deadline or fails for an environment reason (Step 5);
- a change needs a file outside the task's `Owns:` line;
- the spec contradicts itself, the repository's AGENTS.md, a ticket comment or a review comment;
- the spec asks for a shortcut (a skipped test, a hardcoded id, a disabled check);
- the local review gate is not clean after 5 rounds.

Ask once, with: the spec line (quote it, with its task and step number), what you observed (the
command and the relevant output lines), and the options you see. Commit what is already green
first; never leave a half-made step uncommitted. Resume from the step you stopped at once the
answer arrives.

## Step 9 — Done

Report: the PR URL, each task with its commit sha, the Verification results, the review rounds, and
anything you stopped on with its answer.
