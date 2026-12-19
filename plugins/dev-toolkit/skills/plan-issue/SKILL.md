---
name: plan-issue
description: Plan a change into a tracker issue (GitHub, Linear or Jira) whose description is a near-deterministic, OpenSpec-shaped spec (Why / What Changes / Requirements with SHALL + WHEN/THEN scenarios / Tasks with verified anchors, exact commands and expected outcomes) that a cheap executor model can follow literally. Takes a free-text idea (creates a new issue) or an existing issue (rewrites its description, the old text preserved as a comment). Lints the spec with a shipped script, runs one Codex executability review, then publishes through the tracker's backend script. `/dt:spec-fix` executes such a spec. Needs the tracker's CLI logged in, `jq`, `node`; `codex` optional. Trigger phrases: "/plan-issue", "plan an issue", "spec this out", "write a spec for #12", "plan ABC-12 for a cheap model".
---

# Plan a tracker issue as an executable spec

You are the expensive half: you research and decide everything, so the executor — a cheap model
that follows text literally — decides nothing. SKILL_DIR is `${CLAUDE_PLUGIN_ROOT}/skills/plan-issue`.
The spec format and its writing rules are in `SKILL_DIR/spec-template.md`; read it before Step 4.

Planning only: never edit repo files, never create branches, never start implementation. The only
writes are scratchpad files, one read-only base checkout (Step 1) and the tracker issue.

## Step 0 — Preflight and intake

1. Resolve ROOT = `git rev-parse --show-toplevel` (from the current directory). Not a git repo → STOP.
2. Check `command -v jq node`. Check `command -v codex && codex login status`; record
   CODEX=yes|no (no sends Step 6 to its subagent fallback, and the final report says so).
3. Classify the argument with `sh ${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh <argument>`:
   - Exit 0 → MODE=update with the printed `TRACKER=`. Fetch through that tracker's backend:
     `sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/fetch.sh <argument> <scratchpad>`,
     `sh ${CLAUDE_PLUGIN_ROOT}/trackers/linear/fetch.sh <argument> <scratchpad>` or
     `sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/fetch.sh <argument> <scratchpad>`. Use its printed
     `REF=`, `STATE=`, `FILE=` verbatim (exit codes as that script documents: 3 →
     STOP "no such issue", 4 → STOP login, other non-zero → STOP with its stderr). STATE=`closed`
     → STOP and ask whether to plan a closed issue. The request is the issue's title, body, every
     comment and the parent's body, as the fetch wrote them into FILE.
   - Exit 6 (an ambiguous bare key) → ask the user once which tracker owns it — the same
     instruction `/dt:spec-fix` gives — then MODE=update: fetch through that tracker's
     backend as above.
   - Any other non-zero exit except 2 → STOP with its stderr.
   - Exit 2 (free text) → MODE=create. Run `sh ${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh --target`
     and use its printed `TRACKER=`; its exit 6 → ask the user once which tracker (part of Step 3's
     batch when one is coming). The request is the argument text. TRACKER=linear: TEAM is the team
     the user named; else the only team `linear team list` returns; else ask the user once (one
     question, part of Step 3's batch when one is coming). TRACKER=jira: PROJECT is the project
     the user named; else the `Jira project: <KEY>` line in the repository's
     `.claude/dev-toolkit.md` overlay; else ask the user once (one question, part of Step 3's
     batch when one is coming).
   - Empty argument → ask the user for the idea (one question) and continue as MODE=create.
4. Once TRACKER is known, check that tracker's tool login: `gh auth status` (github),
   `linear auth whoami --no-input` (linear) or `acli jira auth status` (jira). A failure → STOP:
   tell the user to install the CLI or run its `auth login`.
5. Write the request verbatim to REQUEST=`<scratchpad>/request-<slug>.md` (slug: REF lowercased, or
   3–5 words of the idea in kebab-case). Every later check compares against this file.

## Step 1 — Research

Goal: explain the current behaviour precisely enough to write the Context table and to know every
file the change touches. Search order: grep for exact symbols, then read the narrow range you need.
Fan out to `Explore` agents only for sweeps across many directories; tell each to return under 200
words with `file:line` anchors.

**Base branch first.** The executor branches from the branch the change lands on, so research, the
anchors and the lint run against that branch, not the current checkout. Find it: the issue's Linear
project branch when the request builds on code that only exists there (check open/merged PRs of
related issues with `gh pr list --search`), otherwise the default branch. Fetch it and make a
detached read-only checkout BASE=`<scratchpad>/base-<slug>` (`git worktree add --detach BASE
origin/<branch>`); a non-default base is a Step 3 question. List the prerequisite slices the change
needs and the files each creates in Impact; a file only a prerequisite creates and the base lacks fails the lint. Remove it after Step 7
(`git worktree remove BASE`). From here on ROOT means BASE.

Cover, and note each finding with its anchor:

1. ROOT's `AGENTS.md` / `CLAUDE.md`, and every doc its read-before-you-touch table names for the
   area. Its rules become Guardrails lines and Hazards entries.
2. The code the request concerns and its callers, until you can state the root cause (bug) or the
   insertion point (feature) in one sentence each.
3. The existing tests for that code: which file new tests join, its naming style, its helpers and
   fixtures, and the exact single-file command that runs it.
4. Counterparts the repo's rules demand (e.g. the other executor's path, a site/ doc page, a
   re-export from an index file, a migration directory and its next free number).
5. The repo's verification commands (typecheck, lint, changed-tests) as AGENTS.md names them.

## Step 2 — Size and split

Estimate tasks (one task = one commit) and distinct files. More than 6 tasks or 30 files, or two
changes that could ship separately → propose a split into issues (each its own spec, the first one
unblocking the next) in Step 3's question batch, recommended option first. When the user accepts a
split, run Steps 4–8 once per issue; MODE=update applies to the first, the rest are created with
the original issue as parent.

## Step 3 — One batched question

Collect every ambiguity in the request and every design fork (two reasonable designs, a naming
choice the user will care about, a behaviour the request leaves open). Ask them in ONE
`AskUserQuestion` call — at most 4 questions, recommended option first in each, each question
self-contained. More than 4: ask the 4 that most change the spec, take the recommended default for
the rest and list them under Decisions as `Dn: … (default, not asked)`. No ambiguity → skip.

After this batch nothing is left open: every later fork takes its recommended default and is
recorded in Decisions.

## Step 4 — Write the spec

Write SPEC=`<scratchpad>/spec-<slug>.md` from the template in `SKILL_DIR/spec-template.md`, obeying
every writing rule there. In particular:

- **Context** describes today's behaviour with anchors you verified in Step 1, not what you expect.
- **Requirements**: one requirement per behaviour change; scenarios cover the request's acceptance
  criteria, the error/edge cases you found and every applicable Hazard. Test names are exact.
- **Hazards**: walk every hazard in the `dt:fix-planner` agent's output format,
  each one line: applies (anchor + the scenario that tests it) or `n/a — <reason>`. Otherwise list
  the hazards Step 1 surfaced, or `None identified.`
- **Tasks**: ordered so every task leaves the tree green. Each task: `Owns:` (every file it may
  touch), a RED step with the exact failure text, code steps with anchors and pasted code for
  non-obvious logic, a PASS step, a `Commit:` line in the repo's commit style. Docs/config-only
  tasks carry `No test: <reason>` instead of RED.
- **Verification**: the repo's typecheck and lint commands, its formatter when lint checks
  formatting, and ONE test command naming every touched test file plus the suites that pin touched
  docs, each with `→ expect PASS`. Never a changed-tests script or the whole suite (template rule 11).
- **Guardrails**: the AGENTS.md rules this change could break, files not to touch, and the
  template's stop conditions plus any specific to this change.
- Title (MODE=create, or MODE=update when the old title no longer fits): imperative, ≤ 70 chars,
  the behaviour not the implementation.

## Step 5 — Lint until clean

Run `node SKILL_DIR/lint-spec.mjs <SPEC> <ROOT>`. Exit 1 → fix every `ERROR` in the spec (never by
deleting a requirement or weakening a step to dodge the rule) and run again; repeat until exit 0.
Every `WARN` is resolved (anonymize) or kept with a one-line reason you give the user in Step 8.
Exit 2 → you passed wrong arguments; fix the call. Every `unverified:` line is a form the lint
could not classify (not an error): check it by hand against the code and list the file in `Owns:`
when the change reaches it. The construction-site check parses with the `typescript` package resolved
from ROOT; when ROOT has no installed dependencies it prints one `unverified:` line and skips, so
install them in BASE first when the change adds a required field or parameter.
The lint also runs ROOT's Biome plugins over every snippet and the reach budget over every new
test file, as `.claude/spec-lint.json` names them; both resolve from ROOT's installed dependencies
(same `unverified:` rule as `typescript`), and the reach check executes the graph script that file
names, so run it only against a trusted checkout.
The Impact check is a backstop for the common forms: the lint refuses a bare `none` and, from the
`impact` rules in the same file, a `none` for user docs, a lane or a browser spec when a What Changes
or Requirements sentence pairs a change verb with an interface object (a CLI name, a `SCREAMING_SNAKE`
token, a quoted message, a limit with a number). It is not an exhaustive parser; Step 6 still owns
unusual wording.

## Step 6 — Executability review (Codex, else a subagent)

1. STEM=`<scratchpad>/codex-spec-<slug>-r<round>`. Copy `SKILL_DIR/codex-brief.md` below its `---`
   line to `<STEM>.md`, filling `<SPEC PATH>` and `<REQUEST PATH>`.
2. Run with Bash `run_in_background` and wait for the exit notification (no polling):
   `codex exec -C <ROOT> -s read-only --ephemeral --color never -o <STEM>.out - < <STEM>.md > <STEM>.log 2>&1`
   (when the repository's overlay names `sh HEAVY`, prefix `sh HEAVY`).
3. Non-zero exit or empty `.out` → read the `.log`. A usage limit or login error → do not retry;
   any other failure → retry once. Still no review → run the same brief through one fresh
   `general-purpose` subagent (read-only, ROOT as its directory, writes `<STEM>.out`, returns it
   under 300 words) and report the review as "subagent (Codex unavailable: <reason>)".
   CODEX=no takes this same subagent path.
4. Check each blocker against the code. Confirmed → fix the spec, re-run Step 5. Disproved → drop
   with a one-line reason. A blocker that exposes a request ambiguity → ask the user (one batched
   question), then fix.
5. Round 2 only if round 1 had confirmed blockers; its brief appends the round-1 list with
   `fixed: <how>` / `rejected: <why>`. Max 2 rounds; blockers left after round 2 → STOP and show
   them to the user with the spec path.

## Step 7 — Publish

- TRACKER=linear, MODE=create:
  `sh ${CLAUDE_PLUGIN_ROOT}/trackers/linear/publish.sh create <TEAM> "<title>" <SPEC> ["<project>" ["<parent REF>"]]`.
  Pass the project when one Linear project clearly fits (`linear project list`); when two could fit,
  that was a Step 3 question.
- TRACKER=linear, MODE=update:
  `sh ${CLAUDE_PLUGIN_ROOT}/trackers/linear/publish.sh update <REF> <SPEC> ["<new title>"]`. It
  preserves the old description as a comment before replacing it.
- TRACKER=github, MODE=create:
  `sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/publish.sh create "<title>" <SPEC> [<label>...]`.
- TRACKER=github, MODE=update:
  `sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/publish.sh update <issue> <SPEC> ["<new title>"]` —
  `<issue>` is the original issue argument, the URL when one was given (the update keeps the
  original issue argument, never a `#n` rebuilt from the fetched `REF=`). It preserves the old
  description as a comment before replacing it.
- TRACKER=jira, MODE=create:
  `sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/publish.sh create <PROJECT> "<title>" <SPEC> ["<parent KEY>"]`
  — PROJECT is the one Step 0 resolved (the user named, the overlay's, or asked once).
- TRACKER=jira, MODE=update:
  `sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/publish.sh update <original issue argument> <SPEC> ["<new title>"]`.
  It preserves the old description as a comment before replacing it.
- Use the printed `REF=` and `URL=` verbatim. Exit 3 → STOP and report what was not found; 4 →
  STOP login; 5 → STOP with its stderr. Never retry with a different command, never fall back to
  the tracker's raw CLI.

## Step 8 — Report

Reply under 150 words: REF + URL, the title, task count, requirement/scenario count, decisions taken
by default, kept warnings with reasons, the review verdict and who gave it (Codex, or the subagent fallback with the reason), the base
branch, and the
next command: `/dt:spec-fix <REF>`.

## Rules

- Anonymize the spec the way the repository's own rules (AGENTS.md / CLAUDE.md) say to anonymize
  issues. When those rules say the repository is public, or say nothing and the repository is
  public (`gh repo view --json visibility` answers PUBLIC), the spec carries no customer,
  deployment, hostname, person or task id. A failed `gh` read counts as public: an unconfirmed
  read never relaxes a rule.
- No shortcuts in the spec: no skipped or disabled tests, no hardcoded values to make a test pass,
  no "temporary" code. A request that needs one → ask the user first.
- No speculative scope: nothing the request did not ask for, except what the repo's rules require
  (counterparts, docs, tests).
