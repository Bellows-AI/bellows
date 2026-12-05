---
name: github-review-fix
description: Deterministically address unaddressed line-level review comments on a GitHub pull request, in any repository. Shipped scripts do every mechanical step — fetch ALL line comments with pagination, drop threads whose last word is already ours, discover the repo's own test/lint commands, bucket the comments by file and generate one self-contained TDD agent brief per file, run the repo's checks and stamp the tree that passed, make ONE commit + push, post a threaded reply per comment, then re-fetch and verify every reply landed. The conversation only orchestrates and makes judgment calls: the ambiguity gate (stops and asks the user on anything unclear or contradicting) and picking which discovered commands to run. Invoke when the user says "fix the PR review comments", "address the review feedback", "review fix", "deterministic review fix", or "/github-review-fix". Optional arg: a PR number or URL; otherwise the PR is auto-detected from the current branch.
---

# github-review-fix

You orchestrate. The scripts do the work. Every mechanical step is a script call — do not
hand-roll `gh api`, do not assemble agent prompts by hand, do not `git commit` yourself.

```
S="${CLAUDE_PLUGIN_ROOT}/skills/github-review-fix"
```

| Script | Owns |
|---|---|
| `$S/pr-review-fix.sh list` | fetch + filter answered threads |
| `$S/pr-review-contract.sh` | discover the repo's test/lint/build commands |
| `$S/pr-review-fix.sh plan` | bucket by file, write one agent brief per file |
| `$S/pr-review-gate.sh baseline \| changed \| check \| ship` | record pre-existing dirt; verify agents' edits, run the checks, commit + push |
| `$S/pr-review-fix.sh reply-batch` | one threaded reply per comment |
| `$S/pr-review-fix.sh status` | prove the replies landed |
| `$S/pr-review-resolve.sh` | optionally collapse answered threads |

Run state (comments, briefs, logs, gate stamp, sha, replies) lives in one run dir per PR; every
script prints it. A run is resumable — re-entering at any step is safe.

Requires `gh` (authenticated) and `jq`.

## Your two jobs

1. **The ambiguity gate (step 3).** Scripts cannot judge a contradictory comment. You can.
2. **Choosing the gate commands (step 4).** The contract script lists what exists; you pick which
   ones this diff needs.

Everything else: call the script and read its output.

## Hard rules

- **Do not guess.** Ambiguous, unclear, self-contradictory, or conflicting with another comment /
  the code / project conventions → STOP and ask the user. Never invent a fix or a resolution.
- **TDD per fix**, enforced by the brief the `plan` step generates. An agent that cannot ground a
  fix returns `UNGROUNDED`; that comment gets no commit line and no reply.
- **Never assume a stack.** The commands come from `pr-review-contract.sh` output, not memory of
  another repo.
- **One commit for the whole run**, made by `gate ship` — which refuses if the tree changed after
  the checks went green, and commits only the paths edited after the `baseline` step: anything
  staged before the run (another ticket's work) stays staged and is never shipped.
- **Threaded replies only.** `reply-batch` posts under each line comment. A PR-level comment is not
  a reply: the answered filter reads the last comment *in the thread*.

## Steps

### 1-2. Fetch
```bash
"$S/pr-review-fix.sh" list "${ARG:-}" > /tmp/review-comments.json
```
`ARG` is the PR number or URL if the user gave one; omit otherwise (auto-detects from the branch).
Output: `{ pr, repo, run_dir, latest_pr_comment, unanswered: [ {id, path, line, body, diff_hunk,
author, html_url, replies: [ {author, body} ]} ] }` — `replies` is the thread's follow-up
conversation after the root comment, chronological; the brief renders it too.

`unanswered` empty → tell the user "no open review comments to address" and STOP.

### 3. Ambiguity gate (mandatory, yours)
Read every unanswered comment — `body`, `diff_hunk`, plus `latest_pr_comment` for context. Anything
ambiguous or contradictory: ask the user and **halt**. Do not continue with open questions.

### 4. Contract + briefs
```bash
"$S/pr-review-contract.sh"            # writes contract.md into the run dir
"$S/pr-review-fix.sh" plan            # briefs, one per file; prints the manifest JSON
```
Read the contract output and decide the gate commands for step 6 (format → lint → typecheck →
the test suites the changed files belong to). If the repo documents none, say so in the final
report and fall back to what the scripts found in `package.json` / `Makefile`.

### 5. Fan out, one agent per brief
First record what was already dirty, so `ship` stages only the agents' edits and never whatever
else the tree held:
```bash
"$S/pr-review-gate.sh" baseline
```
One `Agent` call per manifest entry, **all in a single message** so they run in parallel:

> Fix the review comments on `<file>` in PR #<pr>. Your complete instructions — the comments, the
> diff hunks, the repo's contract, and the rules — are in `<brief path>`. Read that file first and
> follow it exactly. Return only the required per-comment lines.

The brief already carries TDD, do-not-guess, stay-in-your-file and no-git rules. Do not restate or
soften them.

Collect every returned line into one resolutions file, verbatim:
```bash
cat > "$RUN/resolutions.txt" <<'EOF'
<id>: <what changed and how>
<id>: UNGROUNDED — <reason>
EOF
```

### 6. Verify, gate, ship
```bash
"$S/pr-review-gate.sh" changed                      # did the edits actually land?
"$S/pr-review-gate.sh" check "<cmd1>" "<cmd2>" ...  # repo's own commands, stops on the first red
"$S/pr-review-gate.sh" ship -m "<commit subject>"   # one commit + push; refuses on a stale gate
```
A red gate is a root-cause fix, not a retry: read the log path it prints, fix, re-run `check`.
`ship` writes the sha into the run dir for the next step.

### 7. Reply
```bash
"$S/pr-review-fix.sh" reply-batch "$RUN/resolutions.txt"
```
Appends the pushed sha, skips `UNGROUNDED`, skips ids that are not part of this run, and records
what it posted. Single one-off reply: `"$S/pr-review-fix.sh" reply <comment_id> "<body>"`.

### 8. Verify the replies landed
```bash
"$S/pr-review-fix.sh" status
```
Non-zero exit = something we replied to is still unanswered. Do not report success over it.

### 9. Optional — collapse answered threads
```bash
"$S/pr-review-resolve.sh"           # dry run
"$S/pr-review-resolve.sh" --apply   # only when the user wants threads resolved
```

### 10. Report
Comments fixed (ids), comments skipped as `UNGROUNDED` (with reasons), the pushed sha, anything
that hit the ambiguity gate, and the `status` result. Surface what is unresolved — do not fabricate
closure.
