# Design system — region: inbox

The `/tasks` board. Styles: `web/src/styles/regions/inbox.css`; shared primitives and the system
contracts: [../design-system.md](../design-system.md).

| Concern | Code | Test |
| --- | --- | --- |
| Page, tabs and counts, toolbar, chips, rows, states | `web/src/pages/TaskInboxPage.tsx` | `web/test/task-inbox.render.test.tsx` |
| Filter and sort round trip through the URL | `web/src/pages/TaskInboxPage.tsx`, `web/src/api/useTasks.ts` | `web/test/use-tasks.test.ts`, `e2e/journeys.spec.ts`, `e2e/navigation.spec.ts` |
| Row timing | `web/src/format.ts`, `web/src/api/useJobs.ts` | `web/test/task-derivations.test.ts` |
| Row tone, status label, dot | `web/src/task-tree.ts` | `web/test/task-tree.test.ts` |
| Day groups | `web/src/inbox-groups.ts` | `web/test/inbox-groups.test.ts` |
| Toolbar triggers apply on pick | `web/src/pages/TaskInboxPage.tsx` | `web/test/task-inbox.dom.test.tsx` |

## Invariants

- The tab counts read `navigation.counts`, never the applied filters — a filtered view still
  shows the organization total. Needs attention counts `running + review`, the server's own
  `attention` predicate (every task not yet closed).
- A tab draws and names its count only above 0. A row's status is `TaskStatus` beside the row's own dot; a plain success (`isPlainSuccess`) keeps its label for screen readers only, a terminal wait keeps its reason ("Review timed out"), and a task whose run ended while it waits for other tasks reads "Waiting for tasks" (`waitsForTasks`). Rows name no executor or repository icon and day headings no count.
- `review` stays a URL state without a tab (the sidenav's "more need review" link opens it); it
  shows as a removable "State: Needs review" chip.
- Filters live in the URL: search applies on Enter, the repository, author and sort triggers on
  pick, and chip removal and "Clear filters" are links, so Back undoes them. An empty tab no search, repository
  or author narrows names itself ("Nothing is running") with no link; a narrowed one says "No tasks match these filters".
- The toolbar wears the composer's quiet `select-trigger`; heading, tabs, search icon and list
  share one left edge.
- The title is the row's one link (`row-link-target`, the shared `row-link` primitive in `primitives.css`); it stretches over the row so the whole row clicks.

Classes defined here: `inbox-new`, `inbox-tabs`, `inbox-tab`, `inbox-tab-count`, `inbox-toolbar`,
`inbox-search`, `inbox-toolbar-divider`, `inbox-trigger`, `inbox-trigger-value`, `is-applied`,
`inbox-author-panel`, `inbox-author-field`, `inbox-chips`, `inbox-chip-remove`, `inbox-clear`,
`inbox-list`, `inbox-group`, `inbox-group-head`, `inbox-rows`, `inbox-row`,
`inbox-mark`, `inbox-title`, `inbox-summary`, `is-live`,
`inbox-state`, `inbox-repo`, `inbox-repo-name`,
`inbox-author`, `inbox-cell-text`, `inbox-when`, `inbox-empty`, `inbox-error`,
`inbox-footer`, `inbox-note`.
