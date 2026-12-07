# Tracker: Jira

Plugs into the `fix` skill's issue-source slots (developer machine only). The code and its PR stay
on GitHub; only the issue lives in Jira, reached through the `acli` CLI.

- **Argument**: a Jira key (`ABC-n`) or an issue URL (`https://<site>.atlassian.net/browse/ABC-n`).
  **REF** is the key, `ABC-n`; **`<N>`** is the key lowercased, `abc-n` — worktree
  `<repo>-fix-abc-n`, branch `fix/abc-n-<slug>`, resources `fixabc-n-<what>`, `sh CLEANUP abc-n`.
- **Fetch**: `sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/fetch.sh <argument> <scratchpad>` — prints the
  tokens the fix skill reads, `TEAM=` excluded. `STATE` is the normalized `open` or `closed`
  (closed when Jira's status category is `done`); `RAW_STATE` carries Jira's own status name, for
  reports only. `SPEC=` says whether the description carried a plan-issue spec in an expand
  node titled "Spec (plan-issue v1)" — when `yes`, the fetched body is the spec's text, byte for
  byte. Exit 4: `acli`, `jq` or `node` missing, or not logged in → STOP: tell the user to run
  `acli jira auth login`.
- **Publish a spec**: `sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/publish.sh create <PROJECT-KEY>
  "<title>" <spec-file> [<parent-KEY>]` creates the issue; `sh .../trackers/jira/publish.sh
  update <KEY-or-URL> <spec-file> ["<title>"]` rewrites one, preserving the old description as a
  comment (unless it is empty or already a spec). The description is an ADF document: the marker
  line, the Why section as paragraphs, and the whole spec byte for byte in one markdown code
  block inside an expand node titled "Spec (plan-issue v1)". It prints `REF=` and `URL=` after a
  read-back confirms the write. Exit 2 usage, 3 the issue confirmed not found, 4 `acli`/`jq`/
  `node` missing or not logged in, 5 an unconfirmed answer.
- **Search**: `sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/search.sh [--project P] [--state S] [--assignee me|<name>] [--label L] [--text T] [--limit N]` or `--jql <JQL>`
  prints one JSON array of `{ref, title, state, url}` (`state` is `open` or `closed`). Flags become one AND-ed JQL ordered by `updated`; `--jql` is verbatim and refuses any other filter. `--team` is refused. The url is built from `self`.
  At least one filter is required; `--limit` is 1..100, default 50, and a full page writes a note
  to stderr that there may be more. `[]` means no issues only on exit 0.
  Exit 2 usage or a refused filter, 4 `acli`/`jq` missing or not logged in, 5 an unconfirmed
  answer (a failed, empty or malformed read, or one malformed entry), never `[]`.
- **Comment**: `sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/comment.sh <REF> <body-file> [--key K]`
  posts the file's text on the issue at most once. The body gets a hidden marker line,
  `<!-- dt-comment:<crc>-<len> -->`, from a hash of REF and the body (with `--key K`: of REF and K, so
  the same key is the same comment and another key a new one); the thread is read first and a
  comment holding the marker is reported, not posted again, and read back after the post.
  The body is plain text, converted to an ADF document (blank-line paragraphs, hard breaks); the
  marker is its last paragraph. It prints `URL=`.
  Exit 2 usage, 3 the issue confirmed not found, 4 `acli`/`jq`/`node` or `cksum`
  missing or not logged in, 5
  unconfirmed — a thread read that failed or was incomplete (nothing posted), or a post the
  read-back did not show (it may have posted: rerun the same command, never post another way).
  Two runs at the same moment can both post: there is no lock.
- **Close line**: `Fixes <REF>` — Jira's GitHub integration closes the issue when the PR merges.
- **File a follow-up**: write the body to `<scratchpad>/followup-<N>-<k>.md`, then
  `sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/followup.sh <REF> "<title>" <that file>`. It creates a
  Task in the same project, relates it to REF, and prints `REF=` (the new key — record
  `deferred: <that key>`) and `URL=`. A non-zero exit: report its stderr and record the defect as
  `deferred: unfiled — <one line>` in the PR body instead.
- **After the PR**: write `PR: <PR URL>` to `<scratchpad>/comment-<N>.md`, then
  `sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/comment.sh <REF> <that file>` — a retried run finds its
  earlier comment instead of posting again. A failure only gets reported; the PR body's close line
  still links it.
