---
name: fix
description: Fix an issue end to end under TDD in an isolated git worktree — fetch it (GitHub, Linear or Jira), plan with the fix-planner agent, reproduce with a failing test, implement through fresh implementer agents, review in a bounded loop, open the pull request, then wait for CI and review and address them. Follows the repository's own commands (AGENTS.md / CLAUDE.md, or .claude/dev-toolkit.md). Use for "/dt:fix", "fix this issue", "fix the bug", "work on issue #12" or "fix ABC-12". An issue that is a plan-issue spec goes to /dt:spec-fix instead.
metadata:
  requires-tools: git
---

# fix

Read practice.md (beside this file) for the TDD practice the phases below call into. Where this
file and practice.md disagree, this file wins. The implementer follows practice.md's TDD practice.

FILES is `${CLAUDE_PLUGIN_ROOT}/skills/fix`.

Fix the issue given as the argument. Run all seven phases in order, autonomously — do not
pause for approval between phases; stop only when genuinely blocked (see the stop conditions in
each phase). Track progress with the todo tool throughout.

Everything from Phase 1 on — planning included — runs inside a dedicated git worktree, never the
main checkout.

## Issue source and reviewer

Two blocks plug into the phases below; a skill that wraps this one names its own.

- **Issue source** — `sh ${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh <argument>` names the tracker:
  `TRACKER=github`, `TRACKER=linear` or `TRACKER=jira` (exit 2 → STOP: the argument names no issue
  this plugin serves. A bare KEY-n that could belong to Linear or Jira is ambiguous — detect's
  exit 6 → ask the user once which tracker it is, or record the answer in the repository overlay
  `.claude/dev-toolkit.md` as `Issue tracker: jira` or `Issue tracker: linear` so the next run need
  not ask). The tracker's README — `${CLAUDE_PLUGIN_ROOT}/trackers/github/README.md`,
  `${CLAUDE_PLUGIN_ROOT}/trackers/linear/README.md` or `${CLAUDE_PLUGIN_ROOT}/trackers/jira/README.md`
  — defines the slots this skill calls by name: the argument it takes, REF (how prose, briefs and
  the PR name the issue), `<N>` (the tag every name below carries: worktree, branch, `fix<N>`
  resources, CLEANUP), **Fetch**, **Close line**, **File a follow-up**, **After the PR**. **Fetch**
  runs `sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/fetch.sh <argument> <scratchpad>`,
  `sh ${CLAUDE_PLUGIN_ROOT}/trackers/linear/fetch.sh <argument> <scratchpad>` or
  `sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/fetch.sh <argument> <scratchpad>`: it prints `REF=`,
  `N=`, `STATE=`, `RAW_STATE=`, `FILE=` and `SPEC=` lines (Linear adds `TEAM=`) and writes the
  issue, full detail, to FILE in one normalized JSON shape — `STATE` is `open` or `closed`, the
  one spelling every backend shares; `RAW_STATE` is the tracker's own, for reports only; labels,
  the `parent` (read its body as the context the issue sits in), `children` and every comment,
  oldest first, arrive in the same shape whatever tracker answered. `SPEC=yes`: the body is a
  plan-issue spec — say so and hand the issue to `/dt:spec-fix` instead of
  planning from it. Use the printed values verbatim — never derive them yourself.
  - Every non-zero exit is a STOP, and the tracker's README names each remedy: 4 the tool is
    missing or not logged in, 3 the issue does not exist, 2 bad usage, anything else a failed or
    unreadable answer — report the script's stderr — never retry with a different command,
    never continue on a guessed issue. A failed or unreadable fetch is never an empty issue.
  - **File a follow-up** runs `sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/followup.sh <REF> "<title>"
    <body-file>`, `sh ${CLAUDE_PLUGIN_ROOT}/trackers/linear/followup.sh <REF> "<title>"
    <body-file>` or `sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/followup.sh <REF> "<title>"
    <body-file>`; the tracker's README spells what it creates and what to record when it fails.
- **Reviewer** — `review-codex.md` when `command -v codex && codex login status` exits 0, else the
  `dt:reviewer` agent of Phase 4. A review block
  (`${CLAUDE_PLUGIN_ROOT}/skills/fix/review-codex.md`) adds to and replaces phases as it states.

## Heavy commands and cleanup

Several fix runs share one host, and unqueued suites saturate it until tests time out. Two scripts
beside this file prevent that; call them by absolute path from the main checkout — HEAVY is
`${CLAUDE_PLUGIN_ROOT}/skills/fix/scripts/heavy.sh`, CLEANUP is
`${CLAUDE_PLUGIN_ROOT}/skills/fix/scripts/cleanup.sh`. These rules
cover every command this skill names below. Run CLEANUP with the main checkout as the working
directory.

The repository's commands for this step — full or focused tests, typecheck, lint and format — from
the overlay, else AGENTS.md / CLAUDE.md.

- **Gate evidence names what it ran on.** Every suite, gate and lane result you record carries the
  commit sha it ran on, and a lane's also the runner image id with its build time. A result from
  another commit, or from an image built before that commit, does not count. A check that something
  is gone — deleted, reaped, stopped — passes only on a successful read that shows it absent; a
  failed, timed-out or empty read is inconclusive.
- HEAVY waits for a free slot (2 per host, `FACTORY_HEAVY_SLOTS`) and prints who holds them. The wait
  is the point: never bypass it, never kill a holder. Launch long ones with `run_in_background`.
  Before claiming it kills orphaned vitest runners; holding the slot it waits for the host's load
  and free memory to settle, and reruns once a command the host killed (exit 137/143 that nobody
  signalled). That rerun is the one an environmental verdict allows — a second failure is real.
- Name everything the run creates outside the worktree `fix<N>` or `fix<N>-<what>` — kind clusters
  (`make cluster CLUSTER=fix<N>`), compose projects, containers (`fix<N>-pg`), volumes, networks.
  CLEANUP finds them by that name and nothing else.
- `sh CLEANUP <N>` removes them, kills processes still running from the issue's worktrees and
  orphaned test progress filters, and leaves worktrees and branches alone. Run it at every exit of
  this skill — done, or any STOP — and before Phase 1 when an earlier run of the issue may have left
  something behind.

## Context budget

Every turn re-reads the whole context, so context size × turns is what a run costs. These rules
bind this conversation and every agent it spawns — copy them into each brief. There is no turn or
token cap and no forced handoff: an agent stopped mid-task loses what its handoff did not carry.

- **Read narrowly, suites to disk, wait in one call.** Locate with `git grep -n` and read at most
  ~150 lines, never `cat` a whole source file or doc to look for something, and never re-read a range already in context unless it changed; run every suite to a log and read only the verdict and the failures; wait for a
  background command or `Monitor` once, never in a loop of sleeps or status checks.   The
  `dt:implementer` agent (`${CLAUDE_PLUGIN_ROOT}/agents/implementer.md`)
  carries these rules; any other agent you
  spawn gets them copied into its brief.
- **One implementer per commit, in sequence.** Implementation stays in this conversation by
  default. When the plan spans several commits and you delegate them, spawn one agent per commit:
  one Agent call per message, never a second launch while one runs, never two agents on the same
  commit or tree. The brief points at files (the plan, the issue JSON) instead of pasting them; the
  agent returns under 200 words plus the commit sha.
- **Brief contract.** Every implementer brief states: WORKTREE and its base sha; the files it owns,
  and that it touches nothing else; the path and section of ONE authoritative spec for its commit,
  with plan amendments, decisions and accepted review findings already folded in by you — never a
  stack of plan, amendments and reviews for the agent to reconcile; the acceptance tests and the
  command that verifies them; where it writes its notes. Its return, under 200 words, says which of
  implemented, committed (sha), verified (command and exit code), blocked or interrupted it is.
- **Implementers are fresh `dt:implementer` agents, never forks.** A fork starts with this whole conversation.
  A review round's fixes go back to the implementer that wrote the commit, by `SendMessage` with
  the findings file's path. Only a stuck or lost implementer is replaced, by a fresh agent briefed
  with the findings file and its handoff.
- **Handoff notes only for a stuck agent.** When the watchdog finds an agent stuck, stop it, have
  it write `<scratchpad>/handoff-<N>-<slice>.md` (done, next step, open failures) and resume with a
  fresh agent from that file. A healthy agent is never retired for its turn or token count.
- **Keep this conversation resumable.** At each slice boundary write `<scratchpad>/progress-<N>.md`
  — merged PRs, the slice in progress, open decisions, the next step — so a compaction loses
  nothing. Hold no suite log, diff or full report here; read agent results from their files.

## Phase 0 — Fetch the issue

- If no issue was given but the request asks for the user's in-progress ticket, find it with
  `/dt:issue`'s Search: `sh ${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh --target`, then the tracker's
  `search.sh --assignee me --state <the tracker's in-progress state>` (GitHub: `--state open`).
  Exactly one result is the issue. Several: list them and ask once. `[]` on exit 0: say so and
  ask for one. Any non-zero exit is a STOP.
- Otherwise, if no issue was given, ask for one and stop.
- Run the issue source's **Fetch**: the issue with full detail, comments included, saved to
  `<scratchpad>/issue-<N>.json`. A failed or unreadable fetch is a STOP, never an empty issue.
- If the issue is already closed, say so and ask whether to proceed.
- Before touching any code, read this repo's AGENTS.md and the `docs/` file that covers the area
  you will change — the "Read before you touch" table maps areas to files.

## Phase 1 — Create the worktree

**Locked-checkout exception:** when the environment's own instructions forbid new branches or
worktrees, this run's checkout IS the worktree: skip the creation steps below — WORKTREE is the
current directory, and wherever this phase says `fix/<N>-<slug>`, read the branch the checkout is
on. Never create or switch branches in this tree.

1. Resolve the repo root (`git rev-parse --show-toplevel`) and the default branch
   (`gh repo view --json defaultBranchRef -q .defaultBranchRef.name`), then update the base:
   `git fetch origin <default-branch>`.
2. Create the worktree as a sibling of the repo root, with a fresh branch off the default branch:
   `git worktree add <root>/../<repo-name>-fix-<N> -b fix/<N>-<short-slug> origin/<default-branch>`
   The slug comes from the issue title. Never reuse an existing branch or an existing path; if
   creation fails, stop and ask.
3. Untracked files do not follow a worktree, so recreate the environment: clone dependencies from
   the main checkout when possible (`cp -cR <root>/node_modules <worktree>/node_modules` — APFS
   copy-on-write, near-instant), falling back to `npm install`. Copy any gitignored local files
   the toolchain needs too (`.env` and the like).
4. Prove the worktree runs tests with one single-file test command the repository names.
5. Record the worktree path as WORKTREE. From now on every command runs with WORKTREE as its
   working directory — absolute path, never a relative `cd`.

## Phase 2 — Plan (dt:fix-planner subagent)

- Gather context: AGENTS.md and the docs file covering the area the issue concerns, read from
  WORKTREE.
- Spawn the `dt:fix-planner` subagent (task tool) with the issue JSON and that context, and tell it
  the repository root is WORKTREE and its plan path is PLAN=`<scratchpad>/plan-<N>.md`. It writes
  the plan there and returns under 200 words: root cause, blockers, design forks, the path (a
  planner that cannot write returns the plan, and you write it to PLAN). Trust
  its analysis and work with its output; do not re-plan unless it is demonstrably wrong, in which
  case say why.
- **Revise, never re-plan from scratch.** A change to the plan — a decision, a review finding —
  goes back to the same planner by `SendMessage`: the delta in, only the affected sections of PLAN
  rewritten, the assumptions it invalidated out. A fresh planner only when the first one is gone.
- **Slices stay small.** One commit touches at most ~30 files; a step larger than that is split
  before anyone implements it. Several slices go into one epic branch they squash-merge into
  rather than a deep stack of PRs.
- Turn its plan into your todo list, one todo per approach step, each with the test or command
  that verifies it.
- If the plan marks anything `BLOCKER` in Risks / ambiguity, STOP: present the ambiguity and the
  planner's analysis to the user. Do not pick an interpretation yourself.
- **Design forks go in one batch.** Before the plan becomes final, collect every design fork (the
  planner's `Design forks` plus your own) and ask them in ONE `AskUserQuestion` call — up to 4
  questions, the recommended option first in each. More than 4: ask the 4 that most change the plan
  and take the recommended default for the rest. After that batch a fork found later (planning,
  review, lanes, GitHub review) never stops the run: take the recommended default, record it in
  the plan and in the PR body under a "Decided on default" list, and continue — unless the choice
  is irreversible or outward-facing (data loss, publishing, deleting shared resources), which
  still asks. An ambiguity in the issue itself stays a `BLOCKER`.
- **Hazard check before the first review round.** Check the plan's Hazards section against the
  `dt:fix-planner's list (every hazard line in its output format) and amend gaps yourself, so review
  rounds spend themselves on new problems, not on classes the list already names. Do the same on
  the diff before the first Phase 4 round.

## Phase 3 — Implement, TDD

The repository's commands for this step — full or focused tests, typecheck, lint and format — from
the overlay, else AGENTS.md / CLAUDE.md.

**Focused suite** — every test the change can reach, run from WORKTREE with
BASE=`git merge-base HEAD origin/<default-branch>`:

- The diff touches a file tests read by path rather than import (docs, `.sh`, `.sql`,
  `driver/src/scripts/*`, `charts/`, skills): also each test that names it,
  `git grep -l <basename> -- '*/test/*' e2e`.

**Per slice, the slice's own reach; per issue, the branch's.** A one-commit fix runs the
branch-wide form only.

**Fresh runner images before the first slice that needs them.** A lane against an image built
before the commit it tests is not evidence.

In order:

1. RED: write a test that reproduces the issue. Run it (in WORKTREE) and confirm it FAILS for the
   expected reason — a setup error is not a red. **One failing test per input class.** List the
   input classes the change touches (type variants, empty or absent, a boundary, state shared with
   another caller, an upgrade of existing rows, the other executor) and write one failing test per
   class that applies, or one line saying why a class does not; the implementer's brief carries the list. Prefer an integration test — the real modules
   together, only the outermost boundary faked, timers compressed — over a slow real lane: it
   runs in seconds, so it is where the fix is prototyped and debugged.
2. GREEN: write the minimum implementation that makes it pass. No features beyond the issue, no
   speculative abstractions.
3. If
   existing tests break, fix them before proceeding — never delete or skip a test to get green. Never weaken one either without asking
   the user first: an assertion made conditional, a looser threshold, excused cases or seeds, a
   longer timeout so it passes. An agent that needs it stops and reports instead. Telling the user
   after a merge is not asking.
4. Tests must be isolated from each other and never hardcode database ids or environment-specific
   values.
5. **Sweep a retired name.** After removing or renaming a symbol, file, route, flag or helper,
   search for the old identifier and its prose name across code comments, docs, test titles and
   skills, and fix every hit in the same change.

## Phase 4 — Review loop (max 10 rounds)

For each round, up to 10 (autonomous runs included):

1. Produce the complete diff: `git diff $(git merge-base HEAD <default-branch>)...HEAD` (plus
   uncommitted changes staged first into a temp view if needed — the reviewer must see everything
   you changed).
2. Write the diff to `<scratchpad>/diff-<N>-r<round>.patch` — never into this conversation — and
   spawn the `dt:reviewer` subagent (task tool) with: that path, the issue title and body, and a
   one-paragraph summary of the approach.
3. Triage its findings:
   - Blockers (bugs, broken error handling, missing coverage for the change, security issues):
     fix, re-run the focused suite, continue to the next round.
   - **A fixed blocker lands with a test that fails before the fix.**
   - **Fix the class, not the line.** Name each accepted blocker's class (an unconfirmed read
     taken as empty, a signal that never reaches a delete, a missing counterpart, …) and fix every
     instance of it in the code the change adds or calls — search for them; the line the reviewer
     named is one instance. A later round that finds the same class again means this fix was
     incomplete. **A class found in two rounds needs a redesign, not a third patch:** take it
     back to the planner (Phase 2, revise) for that part of the design before the next round.
   - A defect in pre-existing code the change does not call is not this PR's blocker: file it as
     an issue with the issue source's **File a follow-up** and record it as `deferred: <ref>`.
   - Nitpicks/style: fix only if trivial; do not loop on them.
4. A round with zero blockers ends the loop.

After 10 rounds with blockers remaining: STOP. Commit nothing, push nothing. Report the remaining
findings to the user with your analysis. The cap is the user's to raise, never the run's.

## Phase 5 — Ship

Pre-flight (all inside WORKTREE):

- `git status` must show only the files your change touched. Anything else was made during this
  run — revert it; never mix it into the PR.
- `git log --oneline -10` — match the repo's existing commit message style.
- The gate: the repository's full gate (from the overlay, else AGENTS.md / CLAUDE.md), run
  once, on the exact tree being committed. A failure is fixed and the gate re-run.
- Stage only the files your change touched. Never commit secrets, keys, or .env files.

Then:

1. You are already on the branch chosen in Phase 1 — `fix/<N>-<short-slug>`, or the branch the
   locked-checkout exception named; do not cut another.
2. Commit with a message referencing the issue by REF.
3. Bring the branch up to date with the default branch before pushing. Up to 2 attempts; each
   attempt is fetch, merge, resolve, verify:
   - `git fetch origin <default-branch>` then `git merge origin/<default-branch>`. "Already up
     to date" is a completed attempt, not a failed one — move straight to pushing.
   - When the merge brought commits in, re-run the full gate on the merged tree; a failure is
     fixed and the gate re-run before pushing.
   - Merge, never rebase: Phase 6 keeps appending commits to a public branch, and a merge commit
     never needs the forbidden force-push.
   - On conflict, resolve each hunk to the correct combined result — never a blanket
      `--ours`/`--theirs`. In files your change did not touch, take the default branch's side;
      where it touched the same lines as the fix, combine both intents (re-read the issue and the
      planner output if the intent is unclear — that is a stop condition, not a guess).
    - Record the pre-merge commit (`git rev-parse HEAD`) before each merge.
   - If conflict resolution fails while the merge is still in progress, run `git merge --abort`,
     fetch again (the default branch may have moved under you), and spend the second attempt.
     `git merge --abort` only aborts a merge in progress; it does not undo a completed one.
   - If the post-merge suite cannot be resolved after the merge has completed, restore the branch
     to the recorded pre-merge commit before fetching again and spending the second attempt —
     otherwise the retry reports "Already up to date" and walks straight to pushing unverified.
   - Two failed attempts: STOP — report the conflicting files and why resolution failed, and
     leave the branch unpushed.
4. Push the branch.
5. Open the PR:
   `gh pr create --title "<short title>" --body <body> --base <default-branch>`
   Body must include: a summary of the root cause and the fix, the list of changes, the tests
   added and how they were verified, the "Decided on default" list when any fork took its default,
   the `## Review` section (reviewer, rounds, findings, fixed, rejected and why),
   and the issue source's **Close line** on its own line so the issue closes on merge. End the body with whatever attribution the session or the user's instructions require, and with none when there is no such rule.
6. Run the issue source's **After the PR** step with the PR URL.
7. Leave the worktree in place — it holds the branch the PR is from. Report the PR URL and the
   worktree path — the run continues into Phase 6, which owns the final summary.

Never force-push, never push directly to the default branch, never `git worktree remove` a
worktree whose PR is open.

## Phase 6 — Wait for CI and human review (max 5 rounds)

Learn the repository's CI jobs and review setup (bots, required reviewers) from the overlay, else
from `gh pr checks` and the PR's past reviews. One round = one wait, one fetch, one
address cycle; loop until the checks are green and no unaddressed human comments remain:

1. Wait for the checks in one call: `gh pr checks <PR_NUMBER> --watch > <log> 2>&1` with
   `run_in_background`, then wait for its exit notification — never poll. Fix every failing check
   (reproduce it locally first) and push. Then fetch everything with full detail, if any human
   reviewed — review summaries and PR-level comments:
   `gh pr view <PR_NUMBER> --repo <owner/repo> --comments --json comments,reviews`, plus the
   line-level comments: `gh api repos/<owner>/<repo>/pulls/<PR_NUMBER>/comments`. Read the review
   summary bodies too, not just the line comments — a "Request changes" verdict is ground for
   another round even with no line comments. No comments is a finished loop, not a reason to wait.
2. Address every **line-level comment** whose thread's last reply is not yours through
   `/dt:github-review-fix <PR_NUMBER>`: it fixes under the full Phase 3 discipline, gates,
   commits once, posts a threaded reply per comment and verifies every reply landed. Only when the
   skill cannot run — `gh` or `jq` missing, or its `status` step fails twice — fall back to
   hand-rolling: fix it with the full Phase 3 discipline, then reply in its thread —
   `gh api repos/<owner>/<repo>/pulls/<PR_NUMBER>/comments/<comment_id>/replies -f body="✅ Fixed in <sha> — <what changed and why>"`.
   After pushing, re-fetch the line comments and confirm each reply landed; re-post any missing one.
3. Handle what the skill hands back, and what it does not cover:
   - A comment that is ambiguous or contradicts the code, the issue, or another comment → its
     ambiguity gate: STOP and ask the user. Never invent a resolution.
4. Every addressed comment gets a reply saying what was fixed and how — never a bare
   "fixed in <sha>". For the ones you handled:
   `gh pr comment <PR_NUMBER> --body "✅ Fixed in <sha> — <what changed and why>"`. Each push
   re-triggers CI — return to step 1 for the next round.

Stop conditions — hand back to the user instead of improvising:

- **Contradiction**: two reviewers ask for mutually exclusive changes; a comment contradicts the
  issue's acceptance criteria; a comment demands scope far beyond the bug (rearchitecture, new
  feature, cross-module refactor); or following it would break a rule of this skill. Do not pick a
  side silently: quote each side, name its source, present the options with trade-offs, ask, and
  resume with the user's decision. Minor ambiguity you can resolve sensibly is not a contradiction
  — resolve it and keep going.
- **Five rounds with comments still open**: STOP. Report what remains and why.

**Stacked slices merge as they go green.** When the work is split into stacked PRs, merge a
slice's PR (`gh pr merge`, with the method the repo's merged PRs use — check `gh pr list --state
merged`) as soon as its CI, lanes and review fixes are green; then rebase or retarget the next
slice's branch onto the default branch, and only then continue the next slice. Never keep more than
one unmerged slice under the one in progress.

Done means: zero unaddressed comments, the worktree still in place, `sh CLEANUP <N>` run, and the
PR unmerged (a stacked slice's PR is merged per the rule above; a final or single PR is the
maintainer's call). Final report: the PR URL, rounds spent, comments addressed, and anything
left unresolved with the reason.
