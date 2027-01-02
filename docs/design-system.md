# Design system

Tailwind CSS v4 compiles one ordered entry, `web/src/styles.css`; markup carries primitive classes,
never utilities, and every color it renders resolves through a token.

| Concern | Code | Test |
| --- | --- | --- |
| Entry, import order, cascade | `web/src/styles.css` | `web/test/styles.test.ts` |
| Tokens — both `:root` blocks, the `@theme` blocks | `web/src/styles/tokens.css` | `web/test/styles.test.ts` |
| Self-hosted faces (Inter sans, Plex Mono) | `web/src/styles/fonts.css`, `web/public/fonts/` | `web/test/styles.test.ts` |
| Type (`--text-*`), space (`--space-*`) and touch (`--touch`) tokens; px literals outside `tokens.css` only ever drop, breakpoints pinned | `web/src/styles/tokens.css` | `web/test/styles.test.ts` |
| Mono identifier primitive `.mono` (SHAs, ids, tokens, branch names; no generic cell or `.status`) | `web/src/styles/primitives.css` | `web/test/styles.test.ts` |
| Type scale, bare content link, 36px control floor | `web/src/styles/base.css` | `e2e/polish.spec.ts` |
| Shared primitives (shell, panels, pills, fields, buttons, selectors, dialogs, tables) | `web/src/styles/primitives.css` | `e2e/polish.spec.ts` |
| A lane's own rules | `web/src/styles/regions/<lane>.css` | `web/test/styles.test.ts` |
| Shell-wide 44px compact targets | `web/src/styles/touch-targets.css` | `e2e/matrix.spec.ts` |
| Reduced motion, forced colors (unlayered) | `web/src/styles/platform.css` | `e2e/matrix.spec.ts`, `e2e/polish.spec.ts` |
| Theme preference, `data-theme`, pre-paint bootstrap | `web/src/theme.tsx`, `web/public/theme-bootstrap.js` | `web/test/theme.test.tsx` |
| Appearance control | `web/src/components/ThemeSelector.tsx` | `e2e/auth.spec.ts` (`e2e/appearance.ts`) |
| Popover anchoring: downward-only by default, upward (flipping below only for want of room) by side | `web/src/anchor.ts` | `web/test/anchor.test.ts` |
| The one searchable list: the composer's chip or, with `variant="form"`, a field-framed full-width trigger (`.select-trigger.in-form`); search, note, rows, `down`/`up` placement | `web/src/components/SearchSelect.tsx` | `web/test/search-select.dom.test.tsx`, `e2e/composer.spec.ts` |
| Task status: a dot and plain text, `quiet` hides a plain success's label from sight only; the one map keyed by `taskTone` | `web/src/components/TaskStatus.tsx`, `web/src/task-tree.ts` | `web/test/task-status.dom.test.tsx`, `web/test/task-tree.test.ts` |
| Token usage: four figures, breakdowns, info popover, notes (no data fetch) | `web/src/components/usage/` (`TokenFigures.tsx`, `PrecisionBadge.tsx`, `CoverageNote.tsx`, `UsageBreakdown.tsx`, `ModelUsageTable.tsx`, `InfoTip.tsx`, `UsageDiagnostics.tsx`, `UsageStateNote.tsx`, `usage-format.ts`) | `web/test/usage-components.render.test.tsx`, `web/test/usage-breakdown.dom.test.tsx`, `web/test/usage-format.test.ts`, `e2e/specimen.spec.ts` |
| Icon set and `ICON_NAMES` | `web/src/components/Icon.tsx` | `web/test/icon.test.tsx` |
| Page content widths: `--page-dense` (`.page`), `--page-standard` (settings), `--page-form` (composer); `--measure-wide`, `--measure-narrow` (task stats, onboarding) | `web/src/styles/tokens.css`, `web/src/styles/primitives.css` | `web/test/styles.test.ts` |
| One-`h1` page heading contract | `web/src/components/PageHeader.tsx` | `web/test/page-header.test.tsx` |
| Table sorting, row actions, ≤640px card reflow | `web/src/components/DataTable.tsx`, `RowActions.tsx` | `web/test/data-table.test.tsx`, `web/test/dashboard.dom.test.tsx`, `web/test/row-actions.render.test.tsx` |
| Action rows (`action-row`: a button label never wraps, the row's text wraps and drops above the buttons below 16rem) and `visually-hidden` text | `web/src/styles/primitives.css` | `web/test/styles.test.ts`, `e2e/onboarding.spec.ts` |
| Shell, sidenav, drawer; no model banner: a task with no executor is refused with `NO_EXECUTOR`, which the composer shows; the PAT demo-mode banner (`githubCredential: 'pat'`), a `banner-warn` region named Demo mode, first in `main` | `web/src/components/AppShell.tsx`, `SideNav.tsx`, `MobileNavDialog.tsx`, `PatModeBanner.tsx` | `web/test/shell.test.tsx`, `web/test/navigation.dom.test.tsx`, `web/test/sidenav.test.tsx`, `e2e/navigation.spec.ts`, `e2e/pat-mode.spec.ts` |
| Component interaction under jsdom + Testing Library (the `dom` project) | `web/test/dom.tsx`, `vitest.config.ts` | `web/test/*.dom.test.tsx` |
| Primitive-state reference sheet | `e2e/specimen/main.tsx`, `e2e/specimen/specimen.css` | `e2e/specimen.spec.ts` (`npm run verify:ui:nightly`) |
| Specimen sections (Surfaces, Type, Icons, Actions, Data, Forms, States, Tokens), one icon per `ICON_NAMES`, token explorer over `tokens.css` | `e2e/specimen/main.tsx`, `e2e/specimen/tokens.tsx`, `e2e/specimen/matrix.ts` (`GROUPS`, `SECTIONS`) | `e2e/specimen.spec.ts` (`specimen documentation`) |
| Every route family's overflow at 4 widths in one theme; rendered contrast in both themes; axe-core in both themes, its open findings listed in `AXE_KNOWN` | — | `e2e/matrix.spec.ts` |
| DOM regression matrix (`@nightly`, no screenshots): major routes in both themes at 1440 and 390 held to fit, no NaN text and a clean console; held reads are never an alert, every refused read (dashboard `StatusBanner` included) announces as one | `web/src/components/StatusBanner.tsx` | `e2e/state-matrix.spec.ts`, `web/test/dashboard-telemetry.test.tsx` |

## Invariants

- The import order in `styles.css` **is** the cascade. `touch-targets.css` imports after every region, so the shared 44px floor outranks a lane's own control rules at equal specificity — pinned by `web/test/styles.test.ts`.
- Color literals live only in the two `:root` blocks of `tokens.css`; a token with no call site fails the suite, and `@theme inline` exposure is not a call site.
- Every class a shipped stylesheet defines must be named in this document or a lane doc under `docs/design-system/`, **and** have a caller literal under `web/src` or `e2e/specimen`. Every file under `web/src/{components,panels,pages,charts}` needs a row in those same documents. `web/test/styles.test.ts` is the enforcement for all three.
- A lane PR edits its own region file and its own lane doc; primitives, tokens and the contracts below change here. Each region file ends with that lane's 44px compact-shell segment; shell-wide controls belong to `touch-targets.css`, and `web/test/styles.test.ts` holds the owner map and the lists' disjointness.
- Status color carries one meaning everywhere: blue is your turn, green the machine working or finished well, red failed, grey parked, amber warnings only. Status never rides on color alone: a failure and a question always show text, and a plain success may hide its label from sight but keeps it for screen readers. The one task map is `web/src/components/TaskStatus.tsx`, keyed by `taskTone` in `web/src/task-tree.ts`; `web/test/task-status.dom.test.tsx`.
- Surface tiers: flat = `--surface` + `--line` (`panel-flat`), soft = `--surface-soft` (the resting `panel`: borderless in dark apart from the task rail's `--line` hairline; in light white, `--line` border and `--shadow-hairline` on the darker canvas; `bad` keeps its border), raised = `--surface-raised` (dialogs, popovers, composer). `web/test/styles.test.ts`, `e2e/specimen/main.tsx`.
- Depth and light-theme roles are tokens, never literals at the call site: `--shadow-hairline` (panels, cards, secondary buttons) and `--shadow-soft` (the composer card) are `none` in dark; `--surface-nav` (sidebar, one step under the canvas), `--nav-active-bg`/`--nav-active-ink` (accent wash and accent text in light), `--button-fill`/`--button-line` (white fill and `--line-strong` frame in light) are the shell and secondary-button skins. Light AA is re-measured by `e2e/matrix.spec.ts` and `e2e/polish.spec.ts` on raised, canvas and sunken: ink 0.205 and ink-muted 0.500 on every surface, accent text and `--ink-inverse` on the 0.535/0.190 accent fill (0.550 measured 4.41:1 on the sunken tier). Status pills are 999px in light. The chat thread has no dividers between turns (28px space; the member's bubble marks the start) and agent replies are plain text, never cards.
- The light washes are opaque tints mixed into `--surface-raised`; the dark ones are translucent. `e2e/polish.spec.ts` measures every pill, chip and banner on raised, canvas and sunken in both themes — a translucent light wash drops below AA on the light canvas.
- `--on-*` is foreground-on-a-fill: a new text-bearing fill needs one in the same change.
- Decorative by contract and below 3:1 on purpose: `--chart-grid` and the `--line`/`--line-strong` hairlines. Meaning never rides on tint alone.
- Decision-bearing text never renders under 12px. The one exception is `.tick` at 11px.
- Ambient animations: the breathing run/stop lamp, the dots of a live run, and the dashboard's refresh glyph while a new range loads. The only CSS transitions are a text control's focus fade (200ms) and the chat card's lift (260ms). Under `prefers-reduced-motion` all of them stand still, so no state rides on movement. A focused text control has no border and no ring, by decision: the cue is the caret and the `--field-focus` fill (`--field-focus-bad` when invalid), weakest on a select. Its outline stays transparent, never `none`, for forced colors. Buttons, links and switches keep the 2px accent ring.
- Fonts are self-hosted: the CSP is `font-src 'self'` and `verify:ui` runs offline, so a remote font link falls back silently exactly where faces are checked.
- The icon set is frozen (`ICON_NAMES`, pinned by `icon.test.tsx`); a lane that needs a glyph asks for a foundation change. Sizes: nav 20, inline and action 16, banner 24.
- One primary call to action per view (`button.primary`); every other action is `tertiary` or `icon-button`. `e2e/specimen/main.tsx`.
- A surface renders only fields and actions the API payload carries; a missing value reads as `StateNote` or an em dash, never invented data. `e2e/state-matrix.spec.ts`, `e2e/org-states.spec.ts`.
- A UI change is checked against the reviewer checklist in `.claude/skills/ui-verify/SKILL.md`.

## Quiet UI

New and changed UI follows these rules, checked with the `antislop` skill (`.claude/skills/antislop/SKILL.md`):

- No colored left borders or inset left stripes, in either `box-shadow` spelling; 1px `--line` dividers are structure, not status. A button skin that drops its frame restates `box-shadow: none`, or the light theme's hairline draws a box around it — `web/test/styles.test.ts` ("no rule draws a left stripe", "a borderless button variant draws no hairline shadow", "no borderless button keeps a hairline shadow, whatever its class is called" — every class on a `<button>`), `web/src/styles/primitives.css`.
- A `pill` marks an exception: a failure, a warning, a question or a live run. Type, scope, defaults and ordinary outcomes are plain text — `.pill` in `web/src/styles/primitives.css`.
- A state is said once per row. A label hidden from sight stays for screen readers through `visually-hidden` — `web/src/pages/TaskInboxPage.tsx`. Only lists whose context explains a bare dot (inbox, Recent tasks) hide a plain success's label; the task page always writes the status word — `web/src/panels/TaskHeader.tsx`.
- At most one sentence describes a page, and a section has none; explanations live in `site/`. The consequence of an irreversible action or an access change always stays — `web/src/components/PageHeader.tsx`, `web/src/components/ConfirmDialog.tsx`.
- A problem is said on the row it affects, with the link or action that fixes it — `web/src/panels/BuiltinSkillsSection.tsx`.
- Plain words only: no internal vocabulary, no hash or id a person cannot act on — `web/src/task-tree.ts`.
- A row with a detail view opens it from anywhere in the row, through one real link or button stretched over it; its other controls keep their own clicks; hover is the one `--row-hover` tint — `.row-link`, `.row-link-target` in `web/src/styles/primitives.css`; a row without a detail page wears neither.
- Loading holds the shape of what it replaces, so nothing moves when it lands; a first read is a `Skeleton`, drawn only once it has lasted 0.3s, and a page opened again starts from its last answer (`web/src/api/remembered.ts`); an error or an empty list is a `StateNote`, never a skeleton — `web/src/components/Skeleton.tsx`, `web/src/components/StateNote.tsx`.
- A dialog never opens on top of another dialog; the providers page holds one dialog state — `web/src/components/ConfirmDialog.tsx`, `e2e/polish.spec.ts` ("a dialog never opens over another").

## Stated limits

- The specimen sheet is test-only: it is served by `e2e/specimen/vite.config.ts` and never built into `web/dist`. `npm run verify:ui:nightly` writes its shots to `artifacts/ui/` (gitignored); none are committed.
- A popover never flips above its trigger unless it asked to open `up` or `auto` (the form variant's default: below, flipping above only when the list does not fit) — `useDownwardAnchor` omits floating-ui's `flip` deliberately and caps the panel to the space below; `useSideAnchor('up')` opens above and flips below only for want of room.
- `token-once`, `mobile-nav-org` and the per-section hooks panels carry beside `panel` are markup hooks with no stylesheet rule. Do not style one without a row here.

## Shared classes

Shell and navigation: `shell-main`, `page-header-leading`,
`task-heading`, `page-header-description`, `page-header-meta`, `page-header-actions`, `skip-link`, `appbar-brand`,
`appbar-org`, `appbar-trigger`, `appbar-actions`, `sidenav-brand`, `sidenav-items`, `sidenav-link`,
`sidenav-sublink`, `sidenav-subitems`, `sidenav-count`, `sidenav-newtask`, `sidenav-preview`,
`sidenav-section`, `sidenav-empty`, `sidenav-task-title`, `sidenav-task-summary`,
`sidenav-task-author`, `sidenav-child`, `sidenav-dot-running`, `sidenav-dot-stopping`, `sidenav-dot-paused`,
`sidenav-dot-failed`, `sidenav-dot-done`, `sidenav-dot-review`, `mobile-nav-head`,
`mobile-nav-title`, `mobile-nav-close`, `mobile-nav-count`, `is-active`.

Controls and overlays: `action-row`, `visually-hidden`, `primary`, `tertiary`, `icon-button`, `danger`, `tabs`, `select-trigger`, `in-form`, `popover-option`, `popover-separator`,
`popover-search-select`, `popover-head`, `popover-search`, `popover-search-input`, `popover-list`, `popover-match`,
`popover-prefix`, `popover-action`, `popover-error`,
`theme-field`, `theme-label`, `org-selector`, `org-select-name`, `user-menu-button`, `user-menu-login`,
`user-menu-panel`, `avatar-fallback`, `avatar-lg`, `task-avatar`, `row-actions-trigger`, `row-link`, `row-link-target`,
`dialog-layer`, `dialog-backdrop`, `dialog-position`, `lamp-glow`.

Surfaces and feedback: `panel-flat`, `panel-head`, `status`, `alert`, `error`, `muted`,
`badge-warn`, `banner-warn`, `banner-bad`, `banner-info`, `banner-title`, `pill-ok`, `pill-warn`,
`pill-bad`, `pill-done`, `pill-accent`, `pill-list`, `task-status`, `is-failed`, `is-answer`, `count`, `switch`, `inbox-chip`.

Data display: `table-wrap`, `data`, `sortable`, `align-end`, `asc`, `kv`, `by-user-user`,
`table-cards`, `cell-wrap`, `data-compact`, `search-field`, `updated-at`, `icon`.

Token usage: `usage-figures`, `usage-figure`, `usage-figure-label`, `usage-precision`,
`usage-precision-words`, `usage-coverage`, `usage-breakdown`, `usage-breakdown-toggle`,
`usage-variants`, `usage-child-row`, `usage-diagnostics`, `usage-state-note`.

Shared state line: `state-note` (+ `error`) via `StateNote.tsx` — loading `role=status`, error `role=alert`, empty plain; `web/test/state-note.dom.test.tsx`.
Loading stand-in: `skeleton`, `skeleton-waiting`, `skeleton-row` (`table` height), `skeleton-row-list`, `skeleton-card`, `skeleton-card-form`, `skeleton-card-page`, `skeleton-card-inline` via `Skeleton.tsx` — one polite status, static blocks; `web/test/skeleton.dom.test.tsx`, `e2e/skeleton.spec.ts`.
Scrollable table or log wells: `ScrollRegion.tsx` (focusable, named); `web/test/scroll-region.dom.test.tsx`.

## Shared UI units

`AppBar.tsx`, `AppShell.tsx`, `Avatar.tsx`, `ConfirmDialog.tsx`, `DraftReturnBanner.tsx`, `Icon.tsx`, `KeyValues.tsx`,
`MobileNavDialog.tsx`, `NavItems.tsx`, `OrgSelector.tsx`, `PatModeBanner.tsx`, `PageHeader.tsx`, `RelativeTime.tsx`, `RouteError.tsx`,
`ScrollRegion.tsx`, `SideNav.tsx`, `Skeleton.tsx`, `StateNote.tsx`, `StatusBanner.tsx`, `ThemeSelector.tsx`, `UserMenu.tsx` (all `web/src/components/`);
`SettingsLayout.tsx`, `TasksLayout.tsx` (`web/src/pages/`).

## Lanes

[inbox](design-system/inbox.md) · [composer](design-system/composer.md) ·
[task-detail](design-system/task-detail.md) · [settings](design-system/settings.md) ·
[dashboard](design-system/dashboard.md) · [entry](design-system/entry.md)
