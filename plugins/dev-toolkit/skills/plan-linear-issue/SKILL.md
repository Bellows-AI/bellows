---
name: plan-linear-issue
description: Plan a change into a Linear issue whose description is a near-deterministic, OpenSpec-shaped spec (Why / What Changes / Requirements with SHALL + WHEN/THEN scenarios / Tasks with verified anchors, exact commands and expected outcomes) that a cheap executor model can follow literally. Takes a free-text idea (creates a new issue) or an existing key (rewrites its description, the old text preserved as a comment). Lints the spec with a shipped script, runs one Codex executability review, then publishes through the linear CLI. `/dev-toolkit:spec-fix` executes such a spec. Needs `linear` logged in, `jq`, `node`; `codex` optional. Trigger phrases: "/plan-linear-issue", "plan linear issue", "spec this out in Linear", "write a spec for ABC-12", "plan ABC-12 for a cheap model".
---

# Plan a Linear issue as an executable spec

You are the expensive half: you research and decide everything, so the executor — a cheap model
that follows text literally — decides nothing. SKILL_DIR is `${CLAUDE_PLUGIN_ROOT}/skills/plan-linear-issue`.
The spec format and its writing rules are in `SKILL_DIR/spec-template.md`; read it before Step 4.

Planning only: never edit repo files, never create branches, never start implementation. The only
writes are scratchpad files, one read-only base checkout (Step 1) and the Linear issue.

## Step 0 — Preflight and intake

1. Resolve ROOT = `git rev-parse --show-toplevel` (from the current directory). Not a git repo → STOP.
2. Check `command -v linear jq node` and `linear auth whoami --no-input`. A failure → STOP: tell the
   user to install or run `linear auth login`. Check `command -v codex && codex login status`; record
   CODEX=yes|no (no sends Step 6 to its subagent fallback, and the final report says so).
3. Classify the argument:
   - It contains a Linear key or issue URL (`[A-Z][A-Z0-9]*-[0-9]+`) → MODE=update. Run
     `sh ${CLAUDE_PLUGIN_ROOT}/skills/fix/sources/fetch-linear-issue.sh <argument> <scratchpad>` and use its
     printed `REF=`, `STATE=`, `TEAM=`, `FILE=` verbatim (exit codes as that script documents: 3 →
     STOP "no such issue", 4 → STOP login, other non-zero → STOP with its stderr). STATE `completed`
     or `canceled` → STOP and ask whether to plan a closed issue. The request is the issue's title,
     description, every comment and the parent's description.
   - Otherwise → MODE=create. TEAM is the team the user named; else the only team `linear team list`
     returns; else ask the user once (one question, part of Step 3's batch when one is coming). The
     request is the argument text.
   - Empty argument → ask the user for the idea (one question) and continue as MODE=create.
4. Write the request verbatim to REQUEST=`<scratchpad>/request-<slug>.md` (slug: REF lowercased, or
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
origin/<branch>`); a non-default base is a Step 3 question. Remove it after Step 7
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
- **Hazards**: walk every hazard in the `dev-toolkit:fix-planner` agent's output format,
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
Exit 2 → you passed wrong arguments; fix the call.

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

- MODE=create: `sh SKILL_DIR/publish-spec.sh create <TEAM> "<title>" <SPEC> ["<project>" ["<parent REF>"]]`.
  Pass the project when one Linear project clearly fits (`linear project list`); when two could fit,
  that was a Step 3 question.
- MODE=update: `sh SKILL_DIR/publish-spec.sh update <REF> <SPEC> ["<new title>"]`. It preserves the
  old description as a comment before replacing it.
- Use the printed `REF=` and `URL=` verbatim. Exit 3 → STOP and report what was not found; 4 →
  STOP login; 5 → STOP with its stderr. Never retry with a different command, never fall back to
  `linear issue create`.

## Step 8 — Report

Reply under 150 words: REF + URL, the title, task count, requirement/scenario count, decisions taken
by default, kept warnings with reasons, the review verdict and who gave it (Codex, or the subagent fallback with the reason), the base
branch, and the
next command: `/dev-toolkit:spec-fix <REF>`.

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
