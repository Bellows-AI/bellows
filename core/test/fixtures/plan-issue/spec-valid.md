<!-- plan-issue spec v1 -->
## Why

The export button does nothing when the list is empty: a click is silent and no file is written.

## What Changes

- The export button writes an empty export file and shows "Exported 0 items" when the list is empty.

## Out of Scope

- Importing export files.

## Impact

- Code: `src/export.ts`
- Tests: `test/export.test.ts`
- Docs: none — no doc covers export
- User docs (`site/`): none — no user-visible change
- Owning doc row: none — no doc row covers export
- Doc cap: none — no doc changes
- Lanes: none — one package, no runtime change
- Browser e2e specs: none — no browser surface
- Migrations: none — no schema change
- Other executor / counterpart: none — single-package change
- Base branch: `main`
- Prerequisite slices: none — single change

## Context

| Anchor | Why it matters |
| --- | --- |
| `src/export.ts` › `exportList` | the entry point that returns early on an empty list |

`exportList` returns before writing the file when the list has no items, so the click is silent.

## Requirements

### Requirement: R1 — Export an empty list

The system SHALL write an empty export file and show "Exported 0 items" when the list is empty.

#### Scenario: R1.S1 — Empty list exports

- **GIVEN** the list has no items
- **WHEN** the export button is clicked
- **THEN** the file `out.csv` exists, is empty, and the status line reads "Exported 0 items"
- **Test**: `test/export.test.ts` › `'exports an empty list'` (new)

## Decisions

- D1: Overwrite an existing `out.csv` without asking. Rejected: a prompt — the file is a build artifact.

## Hazards

- Unconfirmed read: applies — `src/export.ts` › `exportList`, tested by R1.S1.

## Tasks

### Task 1 — Export an empty list

Owns: `src/export.ts`, `test/export.test.ts`

- [ ] 1.1 Add test `'exports an empty list'` to `test/export.test.ts` (R1.S1): assert the file exists and the status line reads "Exported 0 items".
- [ ] 1.2 Run: `npx vitest run test/export.test.ts -t 'exports an empty list'` → expect FAIL with `expected the status line to read "Exported 0 items"`
- [ ] 1.3 In `src/export.ts` › `exportList`: drop the early return for an empty list, write the file, and show the status line.
- [ ] 1.4 Run: `npx vitest run test/export.test.ts` → expect PASS

Commit: `fix(export): export an empty list`

## Verification

1. Run: `npx tsc -p .` → expect PASS
2. Run: `npx biome check src/export.ts` → expect PASS
3. Run: `npx vitest run test/export.test.ts` → expect PASS

## Guardrails

Do not:
- Touch any file outside `src/export.ts` and `test/export.test.ts`.

Stop and report (do not improvise) when:
- `src/export.ts` no longer matches the Context anchor.
