# Spec template (plan-issue spec v1)

OpenSpec-shaped (Why / What Changes / Requirements with SHALL + WHEN/THEN scenarios / Tasks), extended
with what a literal, low-reasoning executor needs: verified anchors, exact commands with expected
outcomes, decided forks and stop conditions. `lint-spec.mjs` enforces every rule marked **[lint]**.

## Writing rules

1. **The executor decides nothing.** Every choice — names, signatures, error strings, file
   placement, test names, migration number, commit message — is made here. If you cannot decide it,
   it is a question for the user, not a line in the spec.
2. **Anchors, not prose.** Name code as `` `path/to/file.ts` › `symbolName` `` (symbol = a unique
   string that occurs in that file: a function, type or constant name). **[lint]** every backticked
   path exists under the repo root unless its line says `(new)`, and every `› symbol` occurs in its
   file. Line numbers rot; use them only as `file.ts:120` hints next to a symbol. A step that replaces
   existing text writes it as `` `path` › `old text` `` on a line containing the word `replace`;
   **[lint]** the old text occurs exactly once in its file, so quote a longer span when it does not.
3. **Code where the logic is not obvious.** Give exact signatures, types, SQL, error messages and
   literal strings. Logic longer than ~5 lines or with a subtle branch goes in as a fenced code block
   the executor copies. Trivial edits (rename, add an import, one-line condition) are described.
   **Snippets pass the repository's guardrails.** Code the spec prescribes must pass what the repo
   enforces on its own code: the Biome (Grit) plugin rules, the import-reach ceilings a new test file
   can raise, line caps and the docs cap, and guarded identifiers a rule forbids. **[lint]** when ROOT
   has `.claude/spec-lint.json`, every fenced snippet is run through ROOT's Biome plugins and every
   new test file's snippet is measured against the reach budget it names; a hit is an `ERROR`.
4. **Every step is checkable.** **[lint]** each task step contains at least one backticked
   anchor or command. Commands are given as `Run: \`<command>\` → expect PASS` or `→ expect FAIL
   with \`<text>\``. Commands are run from the repo root (worktree root); give single-file test
   commands, not whole suites, inside tasks. **[lint]** a `-t '<filter>'` on a `vitest run <file>` line
   selects only tests the task names (the filter is a regex tested against the full name, describe
   titles included). **[lint]** a step whose snippet adds a required field or parameter to `` `path` ›
   `Name` `` has every construction site of `Name` (object literals, factory functions returning it,
   call sites) in some task's `Owns:`; a form the lint cannot classify prints `unverified:` for the
   reviewer.
5. **TDD order.** **[lint]** each task has a RED step (`→ expect FAIL`) before its code steps, or a
   line `No test: <reason>` (docs, config). The RED step names the failure text it expects.
6. **Scenario coverage.** **[lint]** every scenario has a `- **Test**:` line, and every scenario id
   (`R1.S1`) is referenced by at least one task step; every id a task references exists.
7. **No vague words** in Requirements, Decisions, Tasks, Verification, Guardrails, Hazards **[lint]**:
   TBD, TODO, etc., e.g., as needed, if needed, as necessary, appropriate(ly), properly, gracefully,
   reasonable, something like, or similar, similar to, and so on, maybe, probably, consider, might,
   could, ideally, where possible, if possible, `<placeholder>`-style angle brackets outside code.
8. **One PR.** At most 6 tasks (commits) and 30 distinct files across Tasks **[lint]**. Larger work
   is split into several issues before writing.
9. **Anonymous.** No customer, deployment, organization, hostname, person, task id or ticket key from
   another system. **[lint warns]** on emails, UUIDs and non-allowlisted hostnames.
10. Requirements use SHALL / MUST **[lint]** and describe observable behaviour, not implementation.
11. **Verification names files, never the whole suite.** **[lint]** no `npm test`, a `test:*` lane
    script or bare `vitest run` there. A changed-tests script can widen to every project (a docs
    page nobody imports is enough), and the full suite runs past a cloud gate's deadline; CI runs it.
    List the touched test files plus the suites that pin touched docs (e.g. a site-docs test).
12. **Impact is a checklist.** Every Impact line is present, and `none` carries a reason **[lint]**.
    Repository rules in `.claude/spec-lint.json` › `impact` refuse `none` where the spec's change
    needs the line (user docs, a lane, a browser spec) **[lint]**.

## Template

Copy from the marker line to the end. Keep headings exactly (the linter matches them).

````markdown
<!-- plan-issue spec v1 -->
## Why

<1–3 sentences: the problem, who hits it, the evidence (error text, exit code, timing). No names.>

## What Changes

- <one bullet per observable behaviour change; prefix **BREAKING** when callers must change>

## Out of Scope

- <things a reader could expect but this issue does not do>

## Impact

- Code: `path/a.ts`, `path/b.ts`
- Tests: `path/test/a.test.ts`
- Docs: `docs/x.md` (or: none — <reason>)
- User docs (`site/`): `site/y.mdx` (or: none — <reason>)
- Owning doc row: `docs/x.md` › <row concern> (or: none — <reason>)
- Doc cap: <lines after the change> / <cap> (or: none — <reason>)
- Lanes: <lane phases> (or: none — <reason>)
- Browser e2e specs: <spec files> (or: none — <reason>)
- Migrations: `server/migrations/NNN_name.sql` (new) (or: none — <reason>) — executor re-checks the next free number
- Other executor / counterpart: <the counterpart path, or: none — reason>
- Base branch: `<branch>` (the branch the executor starts from and the PR targets)
- Prerequisite slices: none — <reason> (or: `<REF>` — creates `path/x.ts`, … — files the base branch does not have yet)

## Context

Read these before any edit. Current behaviour, precisely:

| Anchor | Why it matters |
| --- | --- |
| `path/a.ts` › `functionName` | <what it does today, the line of behaviour that changes> |

<2–6 sentences describing the current flow end to end, with anchors.>

## Requirements

### Requirement: R1 — <short name>

The system SHALL <observable behaviour>.

#### Scenario: R1.S1 — <short name>

- **GIVEN** <state>
- **WHEN** <action>
- **THEN** <observable result, exact values/strings>
- **Test**: `path/test/a.test.ts` › `'<exact test name>'` (new)

## Decisions

- D1: <decision>. Rejected: <alternative> — <why>.

(or: `None.`)

## Hazards

- <hazard name>: <applies — `file` › `symbol`, tested by R1.S2> | n/a — <one-line reason>
- Unconfirmed read: <each read that feeds a delete, an overwrite or a complete/absent verdict — what failure, timeout, empty and malformed mean; the scenario that tests empty and malformed> | n/a — <reason>

## Tasks

### Task 1 — <commit subject>

Owns: `path/a.ts`, `path/test/a.test.ts`

- [ ] 1.1 Add test `'<exact name>'` to `path/test/a.test.ts` (R1.S1): <arrange / act / assert, exact values>.
- [ ] 1.2 Run: `npx vitest run path/test/a.test.ts -t '<exact name>'` → expect FAIL with `<text>`
- [ ] 1.3 In `path/a.ts` › `functionName`: <exact change>.
      ```ts
      // code to paste when the logic is not obvious
      ```
- [ ] 1.4 Run: `npx vitest run path/test/a.test.ts` → expect PASS

Commit: `<type>(<scope>): <subject>`

## Verification

1. Run: `<typecheck command>` → expect PASS
2. Run: `<lint command>` → expect PASS
3. Run: `npx vitest run path/test/a.test.ts path/test/b.test.ts` → expect PASS (every test file the tasks touch, plus each suite that pins a touched doc)

## Guardrails

Do not:
- <explicit prohibitions: files not to touch, shortcuts not to take>

Stop and report (do not improvise) when:
- An anchor in Context or Tasks does not match the code (file missing, symbol absent, behaviour differs from Context).
- A RED step passes before its code step, or fails with text other than the expected one.
- A command outside this spec's list fails, or a step needs a file not listed under `Owns:`.
````
