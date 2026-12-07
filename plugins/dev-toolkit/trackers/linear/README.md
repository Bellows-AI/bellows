# Tracker: Linear

Plugs into the `fix` skill's issue-source slots (developer machine only). The code and its PR stay
on GitHub; only the issue lives in Linear.

- **Argument**: a Linear key (`ENG-n`) or an issue URL. **REF** is the key, `ENG-n`; **`<N>`** is
  the key lowercased, `eng-n` — worktree `<repo>-fix-eng-n`, branch `fix/eng-n-<slug>` (the key in
  the branch name makes Linear link the PR), resources `fixeng-n-<what>`, `sh CLEANUP eng-n`.
- **Fetch**: `sh ${CLAUDE_PLUGIN_ROOT}/trackers/linear/fetch.sh <argument> <scratchpad>` — prints
  the tokens the fix skill reads, `TEAM=` included. `STATE` is the normalized `open` or `closed`;
  `RAW_STATE` carries the tracker's own spelling, for reports only. Exit 4: `linear` or `jq`
  missing, or not logged in → STOP: tell the user to run `linear auth login`.
- **Publish a spec**: `sh ${CLAUDE_PLUGIN_ROOT}/trackers/linear/publish.sh create <TEAM-KEY>
  "<title>" <spec-file> [<project-name> [<parent-REF>]]` creates the issue; `sh
  .../trackers/linear/publish.sh update <REF> <spec-file> ["<title>"]` rewrites one, preserving
  the old description as a comment. It prints `REF=` and `URL=`. Exit 2 usage, 3 team/parent/issue
  not found by the answer's shape, 4 `linear`/`jq` missing or not logged in, 5 an unconfirmed
  answer.
- **Search**: `sh ${CLAUDE_PLUGIN_ROOT}/trackers/linear/search.sh [--team KEY] [--state NAME] [--assignee me|<email>] [--label L] [--project P] [--text T] [--limit N]`
  prints one JSON array of `{ref, title, state, url}` (`state` is `open` or `closed`). Filters are one IssueFilter, ANDed, passed as string variables. `--jql`, an assignee that is neither `me` nor an email, and a value starting with `@` are refused.
  At least one filter is required; `--limit` is 1..100, default 50, and a full page writes a note
  to stderr that there may be more. `[]` means no issues only on exit 0.
  Exit 2 usage or a refused filter, 4 `linear`/`jq` missing or not logged in, 5 an unconfirmed
  answer (a failed, empty or malformed read, or one malformed entry), never `[]`.
- **Comment**: `sh ${CLAUDE_PLUGIN_ROOT}/trackers/linear/comment.sh <REF> <body-file> [--key K]`
  posts the file's text on the issue at most once. The body gets a hidden marker line,
  `<!-- dt-comment:<crc>-<len> -->`, from a hash of REF and the body (with `--key K`: of REF and K, so
  the same key is the same comment and another key a new one); the thread is read first and a
  comment holding the marker is reported, not posted again, and read back after the post. It prints `URL=`.
  Exit 2 usage, 3 the issue confirmed not found, 4 `linear`/`jq` or `cksum`
  missing or not logged in, 5
  unconfirmed — a thread read that failed or was incomplete (nothing posted), or a post the
  read-back did not show (it may have posted: rerun the same command, never post another way).
  Two runs at the same moment can both post: there is no lock.
- **Close line**: `Fixes <REF>` — Linear's GitHub integration closes the issue when the PR merges.
- **File a follow-up**: write the body to `<scratchpad>/followup-<N>-<k>.md`, then
  `sh ${CLAUDE_PLUGIN_ROOT}/trackers/linear/followup.sh <REF> "<title>" <that file>`. It creates
  the issue in the same team, related to REF, and prints `REF=` (the new key — record
  `deferred: <that key>`) and `URL=`. A non-zero exit: report its stderr and record the defect as
  `deferred: unfiled — <one line>` in the PR body instead.
- **After the PR**: `linear issue link <REF> <PR URL> --title "PR #<number>" --no-input`. A
  failure only gets reported; the PR body's close line still links it.
