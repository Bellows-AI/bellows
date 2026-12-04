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
- **Publish a spec**: not available yet — publish through the Linear or GitHub tracker instead.
- **Close line**: `Fixes <REF>` — Jira's GitHub integration closes the issue when the PR merges.
- **File a follow-up**: write the body to `<scratchpad>/followup-<N>-<k>.md`, then
  `sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/followup.sh <REF> "<title>" <that file>`. It creates a
  Task in the same project, relates it to REF, and prints `REF=` (the new key — record
  `deferred: <that key>`) and `URL=`. A non-zero exit: report its stderr and record the defect as
  `deferred: unfiled — <one line>` in the PR body instead.
- **After the PR**: `acli jira workitem comment create --key <REF> --body "PR: <PR URL>"`. A
  failure only gets reported; the PR body's close line still links it.
