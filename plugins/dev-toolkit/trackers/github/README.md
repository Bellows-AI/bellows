# Tracker: GitHub

Plugs into the `fix` skill's issue-source slots. The code and the issue both live on GitHub.

- **Argument**: an issue number (`12`), `#12`, or an issue URL. **REF** is `#<number>`; **`<N>`**
  is the issue number.
- **Fetch**: `sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/fetch.sh <argument> <scratchpad>` — prints
  the tokens the fix skill reads, `SPEC=yes` included when the body's first non-blank line is
  `<!-- plan-issue spec v1 -->` (the marker `skills/plan-issue/lint-spec.mjs` enforces).
  Exit 4: `gh` missing or not logged in → STOP: tell the user to run `gh auth login`.
- **Publish a spec**: `sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/publish.sh create "<title>"
  <spec-file> [<label>...]` creates the issue; `sh .../trackers/github/publish.sh update
  <#n|n|URL> <spec-file> ["<title>"]` rewrites one, preserving the old description as a comment.
  It prints `REF=` and `URL=`. Exit 2 usage, 3 the issue does not exist, 4 `gh`/`jq` missing or
  not logged in, 5 an unconfirmed answer.
- **Close line**: `Fixes #<N>` — the issue auto-closes on merge.
- **File a follow-up**: write the body to `<scratchpad>/followup-<N>-<k>.md`, then
  `sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/followup.sh <REF> "<title>" <that file>`. It prints
  `REF=` (record `deferred: <that ref>`) and `URL=`. A non-zero exit: report its stderr and record
  the defect as `deferred: unfiled — <one line>` in the PR body instead.
- **After the PR**: nothing.
