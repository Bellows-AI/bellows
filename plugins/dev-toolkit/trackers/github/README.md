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
  It prints `REF=` and `URL=`. Exit 2 usage, 3 the issue does not exist, 4 `gh`/`jq`/`rm` missing or
  not logged in, 5 an unconfirmed answer.
- **Search**: `sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/search.sh [--state open|closed|all] [--assignee me|<login>] [--label L] [--text T] [--limit N]`
  prints one JSON array of `{ref, title, state, url}` (`state` is `open` or `closed`). Filters map to `gh issue list`; no `--state` searches all states. `--team`, `--project`, `--jql` and a state other than `open|closed|all` are refused.
  At least one filter is required; `--limit` is 1..100, default 50, and a full page writes a note
  to stderr that there may be more. `[]` means no issues only on exit 0.
  Exit 2 usage or a refused filter, 4 `gh`/`jq` missing or not logged in, 5 an unconfirmed
  answer (a failed, empty or malformed read, or one malformed entry), never `[]`.
- **Comment**: `sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/comment.sh <REF> <body-file> [--key K]`
  posts the file's text on the issue at most once. The body gets a hidden marker line,
  `<!-- dt-comment:<crc>-<len> -->`, from a hash of REF and the body (with `--key K`: of REF and K, so
  the same key is the same comment and another key a new one); the thread is read first and a
  comment holding the marker is reported, not posted again, and read back after the post. It prints `URL=`.
  Exit 2 usage, 3 the issue confirmed not found, 4 `gh`/`jq` or `cksum`
  missing or not logged in, 5
  unconfirmed — a thread read that failed or was incomplete (nothing posted), or a post the
  read-back did not show (it may have posted: rerun the same command, never post another way).
  Two runs at the same moment can both post: there is no lock.
- **Close line**: `Fixes #<N>` — the issue auto-closes on merge.
- **File a follow-up**: write the body to `<scratchpad>/followup-<N>-<k>.md`, then
  `sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/followup.sh <REF> "<title>" <that file>`. It prints
  `REF=` (record `deferred: <that ref>`) and `URL=`. A non-zero exit: report its stderr and record
  the defect as `deferred: unfiled — <one line>` in the PR body instead.
- **After the PR**: nothing.
