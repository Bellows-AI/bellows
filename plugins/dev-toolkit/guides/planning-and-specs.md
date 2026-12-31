# Planning and specs

Thinking needs a strong model. Typing does not. `plan-issue` makes every decision and writes it down; `spec-fix` carries it out
literally, so a cheap model can do it.

## When it pays off

- The change is understood, but touches several files.
- You want to approve the design before any code exists.
- Someone else, or a cloud task, will build it later.

For one small bug, `/dt:fix` is quicker. When it is not clear how the system **should** behave under failures and races, settle
that first with a [requirements contract](contracts.md), and name the contract in your request.

## `/dt:plan-issue`: write the spec

```
/dt:plan-issue add rate limiting to the public API
/dt:plan-issue ABC-12
```

1. It reads the code on the branch the change will land on.
2. It asks its questions together, at most four, the recommended answer first.
3. It writes the spec, and a script checks that every file and name in it exists.
4. A second model, Codex or a subagent, reviews whether the spec can be followed without guessing.
5. It publishes a new issue, or replaces the text of `ABC-12` and keeps the old text as a comment.

It changes no code. Before you hand the issue over, read these parts:

| Part | Ask yourself |
| --- | --- |
| Requirements | Is this the behaviour I want? Is a failure case missing? |
| Decisions | Do I agree with the ones marked "default, not asked"? |
| Impact | Is the base branch right? Does it need something that is not merged yet? |
| Guardrails | Is there something it must not touch? |

More than 6 tasks or 30 files? It proposes to split the work into several issues. Accept, unless they cannot ship alone.

## `/dt:spec-fix`: carry it out

```
/dt:spec-fix ABC-12
/dt:spec-fix ./spec.md
```

It works in its own worktree. It first checks that the code still looks as the spec says. Then it does each task in order: the
failing test, the change, the passing test, one commit. At the end come the spec's checks, a review and the pull request.

It decides nothing. It stops and asks when:

- the code no longer matches the spec
- a test that should fail passes, or fails with another message
- the change needs a file that the task does not list
- a comment on the ticket changes a requirement

After a stop, correct the spec with `/dt:plan-issue ABC-12` rather than telling the executor to work around it. Otherwise the ticket and
the code disagree.

## Problems

| You see | Do |
| --- | --- |
| `/dt:spec-fix` says to use `/dt:fix` | The issue has no `<!-- plan-issue spec v1 -->` first line. Run `/dt:plan-issue` on it, or use `/dt:fix` |
| Anchors do not match | The code moved since the spec was written. Run `/dt:plan-issue` on the issue again |
| The spec was edited by hand and no longer passes | Ask `/dt:plan-issue` for the change instead, so that it is checked again |
