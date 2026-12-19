# The repo list

Which repositories an organization sees, where that list comes from, and what it scopes.

| Concern | Code | Test |
| --- | --- | --- |
| The list itself: fetch, cache, `list()` / `snapshot()` | `server/src/github/repo-source.ts` | `server/test/repo-source.test.ts` |
| Installation listing | `server/src/github/app-client.ts` | `server/test/github.app-client.test.ts` |
| Per-org tracked-repo allowlist (`tracked_repo`) | `server/src/db/tracked-repos.ts`, `server/migrations/030_signin_selection.sql` | `server/test/repo-source.test.ts`, `server/test-db/repo-source.replicas.test.ts` |
| Credential-less fallback to `session_branch` | `server/src/db/stored-repos.ts` | `server/test/routes.repos.test.ts` |
| Branch list and prefix search through the installation (a search is one unpaginated `matching-refs` response sliced into 100s) | `server/src/github/app-client.ts` (`listBranches`), `server/src/routes/repos.ts` | `server/test/github.app-client.test.ts`, `server/test/routes.repos.test.ts` |
| Picker route | `server/src/routes/repos.ts` | `server/test/routes.repos.test.ts` |
| Whole-list readers: `bellows repo list` and the MCP `list_repos` tool follow `cursor` to the last page | `cli/src/board.ts`, `server/src/mcp/tools/discovery.ts` | `cli/test/discovery.test.ts`, `server/test/mcp.tools-discovery.test.ts` |
| Picker paging: `q`, `cursor`, `total`/`matched`, order by last push | `server/src/routes/repos.ts`, `web/src/api/useRepoSearch.ts`, `web/src/components/RepoCombobox.tsx` | `server/test/routes.repos.test.ts`, `web/test/use-repo-search.dom.test.tsx`, `web/test/repo-combobox.dom.test.tsx` |
| Settings → Repositories page: the server-searched, scroll-paged tracked list and each repo's env config | `web/src/pages/SettingsRepositoriesPage.tsx`, `web/src/components/repository-setup.ts` | `web/test/repository-setup.test.ts`, `web/test/repository-setup.render.test.tsx`, `web/test/repository-selection.dom.test.tsx` |
| Inbox filter, agent form and batch editor repository pickers (server search) | `web/src/pages/TaskInboxPage.tsx`, `web/src/panels/AgentForm.tsx`, `web/src/panels/BatchEditor.tsx` | `web/test/task-inbox.dom.test.tsx`, `web/test/agents-page.dom.test.tsx`, `web/test/batch-editor.dom.test.tsx` |
| Scoping of stored reads | `server/src/stats-service.ts`, `core/src/telemetry.ts` | `core/test/telemetry.stats.test.ts` |

## Invariants

- **The installation walk has no page ceiling.** It stops on an empty page or at GitHub's `total_count`, one request per 100 repositories per `RepoSource` TTL refresh per replica — the cost a very large installation pays against its hourly rate limit. `server/test/github.app-client.test.ts`.
- **Whole-list readers follow the cursor.** `GET /api/repos` answers one page; `bellows repo list` and the MCP `list_repos` tool read every page (a failed page fails the read, never a partial list). `cli/test/discovery.test.ts`, `server/test/mcp.tools-discovery.test.ts`.
- **One list, no second roster.** The installation's report intersected with the org's
  `tracked_repo` allowlist, computed inside `RepoSource` (`snapshotNames()`), is what scopes stats,
  `otherRepoSessions`, the picker, and the repo validation of task, batch and env writes. An empty allowlist
  means every reported repo, which is why the onboarding screen's all-checked confirm writes
  nothing. `server/test/repo-source.test.ts`.
- **Only the listing is cached; the allowlist is read on every `list()`**, so a selection written
  through one dashboard replica narrows every replica at once, and a failed allowlist read serves the
  last narrowed list, never the full listing. `server/test-db/repo-source.replicas.test.ts`.
- **It is a network read, so it cannot be a config field** — it changes under the running process
  on the `RepoSource` TTL. `snapshot()` never blocks, because `StatsService.current()` aggregates
  an already-fetched payload and must not become a fetch.
- **Without an App client the source is `storedRepoNames()`** — the distinct repos already in
  `session_branch`. Every stored read is scoped by the repo list, so without the fallback a seeded
  database renders empty, which is exactly `npm run seed` followed by `npm run verify:ui`.
- **Scoping is three buckets and only one is "in".** A session on a repo outside the tracked list
  lands in `otherRepoSessions`, one with telemetry but no hook report in `sessionsWithoutHook` (a board-owned one also stays in the totals).
  Silent drops would make a repo leaving the installation read as an idle week.
  `core/test/telemetry.stats.test.ts`.
- **`owner/name` is the one spelling**, shared by the plugin, the branch reporter and the
  installation listing: the comparison is string inclusion, there are no ids to join on. It travels
  in the `/api/stats` payload as `meta.repos`, not behind a second request.
- **Installation access is the whole boundary.** Any member sees every repo the org tracks; GitHub
  repo permissions are not projected into Factory ([organizations.md](organizations.md)). A write that
  names a repo (`POST /api/jobs`, a batch, env) validates it against the tracked list: `400 UNKNOWN_REPO`,
  and `503 UNAVAILABLE` when the list cannot be read. `server/test/routes.jobs.test.ts`,
  `server/test/routes.batches.test.ts`, `server/test/routes.env.test.ts`.
