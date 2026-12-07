---
name: issue
description: Read one issue and its whole comment thread from GitHub, Linear or Jira — a key (ENG-12, ABC-12), #12, or a pasted github.com / linear.app / atlassian.net issue URL. Use for "/dt:issue", "read ENG-12", "look at this ticket", "what does issue #12 say" or when a tracker URL is pasted with a question about it.
---

# issue

Read one issue, comments included, through the plugin's tracker scripts. Fetch writes the
issue to a file in one normalized shape whatever tracker answered.

## Pick the tracker

Run `sh ${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh <argument>`. It prints `TRACKER=github`,
`TRACKER=linear` or `TRACKER=jira`.
- Exit 2: the argument names no issue the plugin serves. Say so and stop.
- Exit 6: a bare KEY-n that could be Linear's or Jira's (detect.sh reports it as exit 6): ask the user once which tracker it is.
  Offer to record the answer as `Issue tracker: linear` or `Issue tracker: jira` in
  `.claude/dev-toolkit.md`.
- Exit 5: the repository overlay exists but cannot be read. Report it and stop.

## Read

Run the tracker's fetch with a scratch directory:
`sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/fetch.sh <argument> <scratchpad>`,
`sh ${CLAUDE_PLUGIN_ROOT}/trackers/linear/fetch.sh <argument> <scratchpad>` or
`sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/fetch.sh <argument> <scratchpad>`.
It prints `REF=`, `STATE=` (`open` or `closed`), `RAW_STATE=` and `FILE=`. Read FILE: `title`,
`body`, `labels`, `parent`, `children` and `comments` (oldest first). Use the printed values verbatim.

- **Always read the comments.** Clarifications and changed requirements land there, not in the
  body. Report what the comments change.
- **A subtask or child issue is not self-contained.** When `parent` is non-null, read
  `parent.body` from FILE, then fetch `parent.ref` the same way to read the parent's comments.
  The actual requirement usually lives there.
- Answer the user's question from what was read: the body, the decisive comments, the state.
  Say which parts came from comments.

## Comment

To comment on an issue, write the text to `<scratchpad>/comment-<N>.md`, pick the tracker with
`detect.sh <REF>`, then run the tracker's script:
`sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/comment.sh <REF> <that file>`,
`sh ${CLAUDE_PLUGIN_ROOT}/trackers/linear/comment.sh <REF> <that file>` or
`sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/comment.sh <REF> <that file>`. It prints `URL=` of the comment.

- It posts at most once: the same issue and text is one comment however often it runs; `--key K`
  names a different comment on purpose.
- Exit 4 gives the login line, as in Read.
- Exit 5 is never "not posted": it may have posted. Rerun the same command, which reads the
  thread before it posts, and never post the text another way.

## Search

To find issues rather than read a known one ("my in-progress ticket", "open bugs about X"), pick
the tracker with `sh ${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh --target` (exit 6: ask the user once
which tracker; exit 5 or 2: report it and stop), then run its script with the filters:
`sh ${CLAUDE_PLUGIN_ROOT}/trackers/github/search.sh <flags>`,
`sh ${CLAUDE_PLUGIN_ROOT}/trackers/linear/search.sh <flags>` or
`sh ${CLAUDE_PLUGIN_ROOT}/trackers/jira/search.sh <flags>`. The flags are `--state`, `--assignee`
(`me` or a name), `--label`, `--text`, `--team` (Linear), `--project` (Linear, Jira) and `--jql`
(Jira), all ANDed, plus `--limit` (default 50, at most 100). One result is a JSON array of
`{ref, title, state, url}`, `state` being `open` or `closed`.

- One result: offer to read it, which is Read above. Several: list `ref — title (state)` and ask
  which one.
- `[]` is "no issues" only on exit 0. Any non-zero exit is a STOP, never "no issues".
- The script refuses a filter its tracker cannot express (exit 2, naming the flag): do not drop
  the filter and retry, tell the user.
- A stderr note that the page is full means more results may exist: narrow the filter or raise
  `--limit`.

## When a script stops

Every non-zero exit is a STOP: quote the script's stderr, which says what to fix, and
never guess the issue's contents or retry with a different command.
- Exit 4: the tool is missing or not logged in. Tell the user the login: `gh auth login`
  (GitHub), `linear auth login` (Linear) or `acli jira auth login` (Jira, for the site the URL
  names).
- Exit 3: the tracker confirmed the issue does not exist (Jira: or you may not see it).
- Exit 2: bad usage. Exit 5: an unreadable or malformed answer, never an empty issue.
