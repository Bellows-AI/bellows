# Design system — region: task-detail

The task page. `web/src/styles/regions/task-detail.css`; shared system:
[../design-system.md](../design-system.md).

| Concern | Code | Test |
| --- | --- | --- |
| Page frame, grid, panel order, archive dialog | `web/src/pages/TaskDetailPage.tsx`, `web/src/panels/TaskDetail.tsx`, `web/src/components/TaskArchiveDialog.tsx` | `web/test/task-detail.render.test.tsx`, `web/test/task-detail.dom.test.tsx`, `e2e/task-detail.spec.ts` |
| Deletion date under a finished task's header, from the newest finish and the org's retention window; nothing while a run is going, for an unlimited window or a failed read | `web/src/components/TaskDeletionNote.tsx`, `web/src/api/retention.ts` | `web/test/retention.render.test.tsx` |
| One line per reached tree limit (tokens, tasks) under the top task's header, with a link to the branch that used most; asked only for a task no task started, polled, nothing while both budgets have room or the read fails | `web/src/components/TaskBudgetNote.tsx`, `web/src/api/useTreeBudget.ts` | `web/test/task-detail.dom.test.tsx`, `e2e/task-detail.spec.ts` |
| Head (title, `#id · Opened`) and the rail's controls tile (one status line: state, failed gate names, wall clock; small actions, More menu with Rename); the title is clamped to two lines (`task-heading`, `web/src/styles/primitives.css`) and renamed by its author or an admin | `web/src/panels/TaskHeader.tsx`, `web/src/components/TaskRenameDialog.tsx`, `web/src/task-title.ts` | `web/test/task-header.render.test.tsx`, `web/test/task-rename.dom.test.tsx` |
| Collapsible rail tiles; Outcome (published work only), Verification, and one run's exchange, its live line, and text that opens in place | `web/src/panels/TaskSection.tsx`, `web/src/panels/TaskOutcome.tsx`, `web/src/panels/TaskRun.tsx` | `web/test/task-outcome.render.test.tsx`, `web/test/task-run.render.test.tsx`, `e2e/task-detail.spec.ts` |
| The "Tasks below" rail tile and the questions of those tasks: tabs (Open, Questions, Failed, Finished; a count only above 0), nested open tasks as two-line rows that open their task from anywhere through the title (`row-link`), what a waiting task waits for, a `Skeleton` holding the tile's place while the first read runs when the thread already says tasks are below (`hasTasksBelow`, a pending wait), the token sum (no line while no task has reported); the way up ("Started by A › B"); open questions at the end of the conversation | `web/src/panels/TasksBelow.tsx`, `web/src/panels/QuestionsBelow.tsx`, `web/src/api/useTaskTree.ts`, `web/src/panels/TaskHeader.tsx` | `web/test/tasks-below.dom.test.tsx`, `web/test/task-header.render.test.tsx`, `e2e/task-tree.spec.ts`, `e2e/task-tree-auth.spec.ts` |
| An agent question in its run's exchange: states, answer value, submit | `web/src/panels/TaskQuestion.tsx`, `web/src/task-question.ts`, `web/src/api/answer-question.ts` | `web/test/task-question.render.test.tsx`, `e2e/task-question.spec.ts` |
| A connection requirement in the newest run's exchange: provider-generic block, bind, dismiss, read-only for anyone but the execution user; the organization's Jira connection, labelled Organization, picked as the fallback | `web/src/panels/TaskConnect.tsx`, `web/src/api/connections.ts` | `web/test/task-connect.render.test.tsx`, `web/test/task-connect.dom.test.tsx`, `e2e/task-connect.spec.ts`, `e2e/task-connect-auth.spec.ts` |
| A request's recorded files in its exchange: image preview from the original, download link for every file, "Preview unavailable" when the read fails | `web/src/panels/AttachmentList.tsx` (`AttachmentHistory`), `web/src/panels/TaskRun.tsx` | `web/test/task-detail-attachments.dom.test.tsx`, `e2e/task-detail.spec.ts` |
| Independently scrolling conversation (the only scroll region) with the follow-up composer docked under it (its Model chip lists the thread's executor's connection models when the caller may see that connection: `threadConnectionOf`, `useModelChoices`); the conversation follows new output only while its reader is near its bottom, and the conversation offers "Jump to latest" otherwise | `web/src/panels/TaskDetail.tsx`, `web/src/use-stick-to-bottom.ts`, `web/src/styles/regions/task-detail.css` | `web/test/stick-to-bottom.test.ts`, `web/test/task-scroll.dom.test.tsx`, `web/test/model-choice.dom.test.tsx`, `web/test/styles.test.ts`, `e2e/task-detail.spec.ts` |
| Gate tones, follow-up eligibility, a thread's interruptions | `web/src/task-outcome.ts` | `web/test/task-derivations.test.ts` |
| Task activity tile: execution facts (the model the latest run got, else "profile default"), interruptions, activity pulse (latest run, token types) and the Task statistics modal trigger | `web/src/panels/TaskActivity.tsx`, `web/src/charts/PulseChart.tsx`, `web/src/api/useJobActivity.ts` | `web/test/task-activity.render.test.tsx`, `web/test/task-detail.dom.test.tsx`, `e2e/task-detail.spec.ts` |
| Task statistics modal: `task.usage` figures (reviews included), one row per `task.runs[]` entry with expandable models, the task-owned row, estimates/unlocated, models, gate counts by outcome with reused attribution and PR links ("—" when not recorded); loading/unavailable/partial/provisional | `web/src/panels/TaskStatsDialog.tsx`, `web/src/task-stats.ts` | `web/test/task-stats.test.ts`, `web/test/task-detail.dom.test.tsx`, `web/test/task-stats-dialog.dom.test.tsx`, `web/test/styles.test.ts`, `e2e/task-detail.spec.ts` |
| The raw output of every run, in a dialog opened from Task activity | `web/src/panels/RawOutputDialog.tsx` | `web/test/raw-output-dialog.dom.test.tsx` |

## Invariants

- Nothing here is inferred: a run with no stored response renders none, a run the pipeline holds
  nothing about gets one sentence, not a zero line, and no PR state is shown — the board has none.
- Nothing is said twice: state, clock and actions live in the controls tile, execution facts in
  Task activity, published work in Outcome; the head and the run articles repeat none of them.
- A failed check is part of the one status ("Failed: lint · 30m"), never a second pill. Only a failed or running
  gate wears a pill; passed, pending and skipped are plain text, and a passed gate shows no exit code.
- DOM order is visual order — head, rail (`task-rail`), main; from 1024px the rail is a full-height
  right column from the app bar down. Tile open state is never remembered.

Classes defined here: `task-layout`, `task-main`, `task-thread`, `task-conversation`, `task-jump`, `task-head`, `task-rail`, `task-controls`, `task-controls-state`, `task-wait`, `task-section`, `task-section-head`, `task-section-aside`, `task-section-body`, `task-publish`, `task-follow-up`, `task-summary`, `task-clock`, `task-actions`,
`task-closed`, `task-meta-line`, `task-path`, `tasks-below-tabs`, `tasks-below-row`, `tasks-below-place`, `tasks-below-count`, `tasks-below-list`, `tasks-below-line`, `tasks-below-title`, `tasks-below-needs`, `tasks-below-meta`, `tasks-below-facts`, `tasks-below-tokens`, `tasks-below-wait`, `tasks-below-parent`, `tasks-below-cut`, `tasks-below-sum`, `tasks-below-asks`, `tasks-below-ask`, `task-outcome-label`, `task-history-item`, `task-branch`,
`task-copy`, `task-remove-title`, `task-remove-actions`, `task-rename-label`, `task-rename-field`, `msg-user`,
`msg-meta`, `chat-exchange`, `chat-exit`, `chat-activity`, `chat-gate-list`,
`chat-output`, `chat-resume`, `chat-stop`, `chat-remove`, `run-response`,
`run-tool`, `run-pulse`, `run-pulse-text`, `run-dots`, `run-more`, `run-spinner`, `run-well`, `gate-output-wrap`, `gate-result`, `question`,
`question-set`,
`question-chip`, `question-option`, `question-hint`, `question-other`, `question-error`,
`question-status`, `question-answers`, `connect-actions`, `task-stats`, `task-stats-trigger`, `task-raw-output`, `task-stats-scope`,
`task-stats-summary`, `task-stats-note`, `task-stats-head`, `task-stats-totals`, `task-stats-runs`,
`task-stats-pulse`, `task-stats-line`, `task-stats-usage`, `task-stats-owned`, `task-stats-models`,
`task-stats-run-note`, `task-stats-toggle`, `task-stats-detail`, `pulse`, `pulse-detailed`, `pulse-axis`,
`pulse-line`, `pulse-dot`, `pulse-input`, `pulse-output`, `pulse-cache-read`,
`attachment-preview`, `pulse-cache-creation`, `pulse-scale`, `pulse-legend`, `pulse-swatch`.
