# Issue source: Linear

Plugs into the `fix` skill's issue-source slots (developer machine only). FILES is defined in the fix skill's SKILL.md.
The code and its PR stay on GitHub; only the issue lives in Linear.

- **Argument**: a Linear key (`ENG-n`) or an issue URL.
- **REF**: the key, `ENG-n`.
- **`<N>`**: the key lowercased, `eng-n` — worktree `<repo>-fix-eng-n`, branch `fix/eng-n-<slug>`
  (the key in the branch name makes Linear link the PR), resources `fixeng-n-<what>`,
  `sh CLEANUP eng-n`.
- **Fetch**: `sh FILES/sources/fetch-linear-issue.sh <argument> <scratchpad>`. It prints `REF=`, `N=`, `STATE=`,
  `TEAM=`, `FILE=` and `SPEC=` lines (`SPEC=yes`: the description is a plan-linear-issue spec — say so and
  hand the issue to `/dev-toolkit:spec-fix` instead of planning from it); FILE is `<scratchpad>/issue-<N>.json` with `description` (the body),
  `state`, `labels`, `parent`, `children` and every comment, oldest first. Use those printed values
  verbatim — never derive them yourself.
  - Exit 4: `linear` or `jq` missing, or not logged in → STOP: tell the user to run
    `linear auth login`.
  - Exit 3: the issue does not exist → STOP and say so.
  - Exit 2 or 5, or any other non-zero: STOP and report the script's stderr. Never retry with a
    different command, never continue on a guessed issue.
  - Closed means STATE is `completed` or `canceled`.
  - A non-null `parent` is part of the spec: read its description as the context the issue sits in.
- **Close line**: `Fixes <REF>` — Linear's GitHub integration closes the issue when the PR merges.
- **File a follow-up**: write the body to `<scratchpad>/followup-<N>-<k>.md`, then
  `sh FILES/sources/file-linear-followup.sh <REF> "<title>" <that file>`. It creates the issue in the same team,
  related to REF, and prints `REF=` (the new key — record `deferred: <that key>`) and `URL=`.
  Non-zero exit: report its stderr and record the defect as `deferred: unfiled — <one line>` in the
  PR body instead.
- **After the PR**: `linear issue link <REF> <PR URL> --title "PR #<number>" --no-input`. A failure
  only gets reported; the PR body's close line still links it.
