# Requirements contracts

Who may do what, and when, written so that a machine can check it before code exists: `specs/<name>/requirements.yaml`.

What it found and cost, and when to use it: [specs/pilot.md](../specs/pilot.md).

| Concern | Code | Test |
| --- | --- | --- |
| The tools, shipped in the dt toolkit: one launcher that runs them in place or from a cache with the pinned solvers, the format, an example, and the user guide | `plugins/dev-toolkit/skills/spec-contract/contract.sh`, `plugins/dev-toolkit/skills/spec-contract/format.md`, `plugins/dev-toolkit/guides/contracts.md`; this repository's rules in `.claude/skills/spec-contract/SKILL.md` | `core/test/spec-contract-toolkit.test.ts` |
| Requirements contract for task volume ownership: sources, inputs, events, actions, assumptions, guarantees, the decision table and the open questions | `specs/task-volume/requirements.yaml`, checked by `plugins/dev-toolkit/skills/spec-contract/scripts/spec-requirements.mjs` | `core/test/spec-requirements.test.ts` |
| Requirements contract for task delegation: which running task the board admits, what a coordinator or a task may start, steer and read, what a subtask may not, and what a stop, an archive or a removal takes with it | `specs/task-delegation/requirements.yaml`, checked by `plugins/dev-toolkit/skills/spec-contract/scripts/spec-requirements.mjs` | `core/test/spec-requirements.test.ts` |
| Drafting a contract from a task, and the sheet its owner approves: sources beside rules, an allowed, a forbidden and an undecided case per action, assumptions without a source | `plugins/dev-toolkit/skills/spec-contract/SKILL.md`, `plugins/dev-toolkit/skills/spec-contract/scripts/spec-review.mjs` | `core/test/spec-review.test.ts` |
| The decision table of every contract, asked of Z3: no input without a row, no two rows that disagree, no row out of reach, no row against a guarantee or a scenario | `plugins/dev-toolkit/skills/spec-contract/scripts/spec-solve.mjs` | `core/test/spec-solve.test.ts` |
| The task volume contract's `eventually` (R7) as a game against the environment: which assumptions the deletion needs, and a play that avoids it without each | `scripts/spec-realize.mjs` | `core/test/spec-realize.test.ts` |
| What each tool says about each rule before an agent is sent: outcome, bounds, assumptions, versions, witness; the brief bound to the approved content | `plugins/dev-toolkit/skills/spec-contract/scripts/spec-evidence.mjs`, `.claude/skills/task-control/SKILL.md` | `core/test/spec-evidence.test.ts` |

## Invariants

- The toolkit's scripts name no contract of this repository. A check that only one contract needs is `checks.mjs` beside
  it, which `contract.sh evidence` runs — `specs/task-volume/checks.mjs`, `core/test/spec-evidence.test.ts`.
- Evidence advises and `--enforce` blocks. Only a proof or a bounded search supports a rule; a violation, a timeout, a
  broken check, an unsupported rule or stale evidence never does — `plugins/dev-toolkit/skills/spec-contract/scripts/spec-evidence.mjs`,
  `core/test/spec-evidence.test.ts`.
- `mutants.yaml` names the contract `content` its expectations were written from. Until a person reads them again after a
  change, the state model supports no rule of the new text — `plugins/dev-toolkit/skills/spec-contract/scripts/spec-evidence.mjs`.
- `--reuse` calls saved evidence stale once the contract, a model, a spec script or a tool version differs. The file is
  not signed, so `--enforce` refuses `--reuse` and runs the checks itself — `plugins/dev-toolkit/skills/spec-contract/scripts/spec-evidence.mjs`.
- A contract quotes its sources word for word, so rewording a quoted sentence fails the suite until the contract is
  read again; a `then` beside `open` is today's behaviour, not a decision; a question with `decided` binds even where
  the code is behind; `review: pending` means the owner has not approved the table —
  `sh plugins/dev-toolkit/skills/spec-contract/contract.sh check specs/task-volume/requirements.yaml` lists all three.
- The checker refuses duplicate ids, dangling references and any condition but `input: value`; conflicting or missing
  rules are the solver's, `sh plugins/dev-toolkit/skills/spec-contract/contract.sh solve specs/task-volume/requirements.yaml` — `core/test/spec-requirements.test.ts`.
- The solver exits 0 only when every question is answered: 1 is a finding with its input and rule ids, 2 an invalid
  contract, 3 a solver that gave up. A row with several actions is a choice left open on purpose; a combination that
  cannot occur is an assumption with `excludes`, never a missing row — `core/test/spec-solve.test.ts`.
- `node scripts/spec-realize.mjs specs/task-volume/requirements.yaml` exits 0 only when the decision table reaches the
  deletion under the assumptions R7 names. It is written for that contract: a reworded assumption or another
  `eventually` exits 2 until the game is read again — `core/test/spec-realize.test.ts`.
- The game holds R7's `when` for the whole play: a queued follow-up makes the thread live, so R3 keeps the volume and R7
  promises nothing until that job ends — `scripts/spec-realize.mjs`.
- No script checks a scenario's `after`, the order of listing, stamp and delete (A1, A5, A6; the TLA+ model has it), or
  how long anything takes. While the game stays this small and its solver is checked independently, the pilot needs no
  dedicated realizability checker; playing another contract's `eventually`, or one that spans the reaper and a claim,
  calls for a new look at one — `scripts/spec-realize.mjs`, `core/test/spec-realize.test.ts`.
- `review: approved` counts only with the `approval` hash of the very content: any change to what it says ends it, and the
  checker exits 1 until the owner approves again. The hash shows an edit; it does not stop one who also writes a new
  hash, so a reviewer checks who approved — `plugins/dev-toolkit/skills/spec-contract/scripts/spec-requirements.mjs`, `core/test/spec-review.test.ts`.
- `z3-solver` is pinned to one exact version, and its work is capped in solver steps, not seconds —
  `core/test/spec-solve.test.ts`.
