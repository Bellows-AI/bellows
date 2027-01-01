# Fixing issues

Four skills take a ticket to a pull request that is ready to merge. `fix` does the whole way; the others do one part.

## `/dt:issue`: read a ticket

```
/dt:issue ABC-12
/dt:issue https://github.com/acme/app/issues/12
/dt:issue my in-progress tickets
```

It reads the issue, its parent and children, and every comment, and answers your question. It says which part of the
answer came from a comment, because that is where requirements usually change.

It can also comment. The same text is posted at most once on an issue, however often you ask.

## `/dt:fix`: from the ticket to a pull request

```
/dt:fix ABC-12
/dt:fix #12
```

| Phase | What happens | Your part |
| --- | --- | --- |
| Fetch | Reads the ticket. A `plan-issue` spec goes to `spec-fix` instead | |
| Worktree | A new branch and worktree beside your checkout | |
| Plan | The planner finds the root cause and writes a plan, test first | Answer the design questions, at most four, asked together |
| Implement | A failing test, then the smallest fix. One commit at a time | |
| Review | Codex, or the reviewer agent, reads the diff. Up to 10 rounds | |
| Ship | Your full test gate, a merge of the default branch, a pull request | |
| Land | Waits for CI and review, and answers both. Up to 5 rounds | Review and merge |

### When it stops

It stops and tells you why, instead of guessing, when:

- the ticket can be read in two ways, or the planner marks a blocker
- a tool is missing, or an answer from the tracker cannot be read
- the only way forward is to weaken a test
- the review still finds blockers after 10 rounds; nothing is pushed then
- two reviewers contradict each other, or a comment asks for far more than the bug

Questions that come up after the plan do not stop it, unless the choice cannot be undone. It takes the recommended option and
lists it in the pull request under "Decided on default". Read that list when you review.

### Large work

When a change is too big for one review, it is split into stacked pull requests. `fix` then merges each part as soon as
its checks are green and its review is answered, and continues with the next. The last one is left for you. If you want to
merge every part yourself, say so when you start, or write it in the overlay.

### What it leaves behind

The worktree stays while the pull request is open, since it holds the branch. Remove it after the merge:

```bash
git worktree remove ../<repo>-fix-<n>
```

Test containers, clusters and processes named after the run are removed at the end.

### Get better results

- **Say how to reproduce it.** A ticket with steps and the wrong output gets a useful failing test at once.
- **Say what is out of scope,** if the obvious fix is not the one you want.
- **Keep it to one problem.** Two bugs in one ticket make a pull request that is hard to review.
- **Name your quick test command** in the [overlay](configuration.md#the-repository-overlay).

## `/dt:pr-land`: get a pull request to green

```
/dt:pr-land
```

For a pull request that is already pushed, whoever wrote it. Run it on that branch. It waits for CI, fixes red checks at the
cause, answers each review comment, and repeats.

- At most 5 pushes and 45 minutes of waiting. Then it reports what is still open.
- It reruns a job only when the log shows a flake, such as a lost runner.
- It never skips a test or turns off a check to get green, and it never merges.

## `/dt:github-review-fix`: answer line comments

```
/dt:github-review-fix
/dt:github-review-fix 123
```

For a pull request with many line comments. It collects the ones without an answer from you, fixes them file by file, runs
your checks, makes **one** commit, and replies in every thread with what changed.

It asks you first about any comment that is unclear or contradicts another. A comment it could not act on gets no reply, and is
named in the report.

| | `pr-land` | `github-review-fix` |
| --- | --- | --- |
| Waits for CI and fixes it | Yes | No |
| Review summaries and general comments | Yes | No, line comments only |
| Many comments at once | In turn | In parallel, one agent per file |

## Problems

| You see | Do |
| --- | --- |
| It asks which tracker a key belongs to | Add an `Issue tracker:` line to the overlay |
| `not logged in`, or a missing tool | Run the login it names, then start again |
| A slow suite runs again and again | Name the quick command, and when to run the full one, in the overlay |
| A command waits for a free slot | Two heavy commands run at once at most. See [slow suites](configuration.md#slow-suites) |
| The review found nothing, and you see a bug | Tell the agent directly, with the file and what is wrong. A comment from your own `gh` account counts as already answered, so the skills skip it |
