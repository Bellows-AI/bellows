# Design system — region: composer

The chat footer and the `/tasks/new` page. Styles: `web/src/styles/regions/composer.css`; shared
primitives and the system contracts: [../design-system.md](../design-system.md).

| Concern | Code | Test |
| --- | --- | --- |
| The new-task page: the chat input with the context chips in its control row (no title field; the title derives from it), a note atop each listbox, counter only near the limit, a card `Skeleton` while the session is checked; the whole page is the drop zone | `web/src/panels/TaskComposer.tsx`, `web/src/pages/TaskComposerPage.tsx` | `web/test/task-composer.render.test.tsx`, `web/test/styles.test.ts`, `e2e/composer.spec.ts` |
| Validation, blockers, readiness derivation | `web/src/task-composer.ts` | `web/test/task-composer-logic.test.ts` |
| Draft persistence and restore | `web/src/use-composer-draft.ts` | `web/test/composer-draft.test.tsx` |
| The shell's draft store: new-task fields and files, follow-up drafts per thread root, object-URL revocation | `web/src/composer-draft.tsx` | `web/test/composer-draft.test.tsx`, `web/test/composer-draft.dom.test.tsx` |
| Upload client, limits, per-file state, submission key | `web/src/api/useAttachments.ts` | `web/test/task-composer.dom.test.tsx` |
| The chat input, shared by the new-task page and the follow-up: files above, a one-line bordered field that grows, a row with the paperclip, caller controls and the round send arrow | `web/src/panels/ChatInput.tsx` | `web/test/task-composer.render.test.tsx`, `web/test/task-run.render.test.tsx`, `web/test/styles.test.ts` |
| Attach button (paperclip icon) and paste | `web/src/panels/AttachmentPicker.tsx` | `web/test/task-composer.dom.test.tsx`, `e2e/composer.spec.ts` |
| The drop zone: a region taking dropped files, with the "Drop files to attach" overlay | `web/src/components/AttachmentDropZone.tsx` | `web/test/attachment-drop-zone.dom.test.tsx`, `e2e/composer.spec.ts`, `e2e/task-detail.spec.ts` |
| One wrapping tile per file: in a draft a square (spinner while uploading, then the preview; a failure is a ⚠ that retries; name in the tooltip; remove), in history a tile with name, size and download | `web/src/panels/AttachmentList.tsx` | `web/test/task-composer.dom.test.tsx`, `e2e/composer.spec.ts` |
| The follow-up composer's files and draft | `web/src/panels/TaskDetail.tsx` | `web/test/task-detail-follow-up.dom.test.tsx`, `e2e/task-detail.spec.ts` |
| The base-branch chip: a pick-only `SearchSelect`, debounced server-side search, "Load more" by cursor, an error row (never "no branches") | `web/src/components/BranchCombobox.tsx`, `web/src/components/SearchSelect.tsx`, `web/src/api/useBranches.ts` | `web/test/branch-combobox.dom.test.tsx`, `web/test/search-select.dom.test.tsx`, `e2e/composer.spec.ts` |
| The repository chip: a pick-only `SearchSelect`, debounced board-side search, the next page when the list's end scrolls into view (`use-end-reached.ts`), a count note, an error row (never "no repositories") | `web/src/components/RepoCombobox.tsx`, `web/src/components/use-end-reached.ts`, `web/src/api/useRepoSearch.ts` | `web/test/repo-combobox.dom.test.tsx`, `web/test/search-select.dom.test.tsx` |
| The Model chip on both composers: Default sends nothing and runs the executor's configured model; the models listed are the selected executor's connection's live models (`useModelChoices`: loading, empty and failed read apart, the curated list only while a read cannot answer), and with no connection only typing is offered — any typed name is accepted; a model picked under the previous executor's connection resets to Default once a different connection's confirmed list lacks it (`useStaleModelReset`; a loading, failed, unsupported or empty read keeps the pick), the follow-up's starts at the thread's model, sends one only when changed and opens its list upward; both pass `SearchSelect`'s `variant` through (`form` in a form) | `web/src/components/ModelCombobox.tsx`, `web/src/workspace/model-catalog.ts` | `web/test/model-choice.dom.test.tsx` |
| The prompt's `/` skill menu: a small list of names opening above the prompt, the highlighted skill's description in a tooltip beside it; built-ins and the repository's at the chosen branch; the picked `/name` stays in the text | `web/src/components/SlashSkillMenu.tsx`, `web/src/slash-skills.ts`, `web/src/api/useRepoSkills.ts` | `web/test/slash-skills.test.ts`, `web/test/task-composer.dom.test.tsx`, `e2e/composer.spec.ts` |
| A workflow's declared parameter fields | `web/src/panels/WorkflowParameterFields.tsx` | `web/test/task-composer.render.test.tsx` |
| The no-tracked-repository banner | `web/src/panels/TaskComposer.tsx` | `web/test/task-composer.dom.test.tsx` |

## Invariants

- The request counter's ceiling is core's `COMMAND_LIMIT`, imported, never restated.
- Start's `aria-describedby` names whichever banner or status text is blocking it, and the prompt
  field carries the same ids, so the reason is announced where Enter is pressed.
- A task launches only against a tracked repository; the same rule is refused at `POST /api/jobs`
  (`400 UNKNOWN_REPO`) in `server/src/routes/jobs/job-handlers-worker.ts`,
  `server/test/routes.executor-lifecycle.test.ts`.

`.chat-input` is the one chat input, reused by both composers, never restyled per composer. It has no surface of its own; the card (`.chat-input-box`) is one rounded block (12px radius, `--surface-raised` ground, `1px --line-strong` border, `--shadow-soft`, 48px minimum) holding a bare field (`.chat-input-field`, grows with its text via `field-sizing: content` up to half the viewport), the paperclip beside the first line (centered on it, which is the arrow's center on a one-line field) and the round arrow (`.chat-input-send`) bottom-right. Focus is on the card (`:focus-within`): an accent border and a 3px accent halo, with a 1px accent outline on the field so the keyboard ring stays findable. The arrow shows at every width, muted until there is text; Enter sends on a desktop screen, Shift+Enter is a new line and Ctrl/⌘+Enter still sends. On the compact shell (900px and under) the arrow is a 36px circle in its 44px target and return is a new line. There is no keyboard hint under the field; the row below holds the caller controls and the status. The page's heading stays; the empty-prompt state is silent (Start is simply disabled).

Classes defined here: `chat-input`, `chat-input-field`, `chat-input-box`, `chat-input-bar`, `chat-input-controls`,
`chat-input-end`, `chat-input-send`, `composer-label`, `composer-fields`,
`composer-helper`, `composer-param-input`, `composer-param-error`, `composer-param-details`,
`composer-page-head`, `composer-visually-hidden`, `composer-blocker`, `composer-note`, `composer-counter`, `is-over`,
`composer-context-item`, `composer-context-value`,
`composer-skill-menu`, `composer-skill-list`, `composer-skill-option`, `composer-skill-name`, `composer-skill-match`,
`composer-skill-source`, `composer-skill-tip`, `composer-trigger-missing`,
`composer-notices-body`, `composer-notices-dismiss`, `task-compose`, `task-compose-body`, `task-compose-inline`, `attachment-add`,
`attachment-list`, `attachment-chip`, `attachment-tile`, `attachment-spinner`,
`attachment-media`, `attachment-thumb`, `attachment-body`, `attachment-name`, `attachment-meta`, `attachment-state`,
`attachment-action`, `attachment-retry`, `attachment-remove`, `attachment-download`,
`attachment-list-history`, `drop-zone`, `is-dragging`, `drop-overlay`.
- Start and Send follow-up stay dark while any file is uploading or failed; a submission carries the
  completed ids and one `Idempotency-Key` kept in the draft store until it succeeds
  (`web/test/task-composer.dom.test.tsx`, `web/test/task-detail-follow-up.dom.test.tsx`).
