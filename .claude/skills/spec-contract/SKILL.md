---
name: spec-contract
description: Write or revise a machine-checked requirements contract (specs/<name>/requirements.yaml) for behaviour where several actors race or fail — who may do what, when, and what is still undecided. Drafts quoted sources, typed inputs, environment events, actions, assumptions, SHALL guarantees, scenarios and a decision table from an issue, docs and code; runs the repo's checker; asks the owner every open policy question in one batch and records the answers. Runs only in a repo that ships `scripts/spec-requirements.mjs` (factory-ai / Bellows). Not for task plans an implementer follows — that is dt:plan-issue. Trigger phrases - "/spec-contract", "write a requirements contract", "spec the behaviour of X", "decision table for X", "record my decision on U3".
---

# Write a requirements contract

Argument: an issue key, a behaviour in free text, or an existing contract to revise.

The contract says what must hold. It is not a plan and not a description of the code. The owner decides
policy; you find the questions. **Never choose a policy silently, including which of two rules wins, and never weaken
a guarantee or widen an assumption to make a check pass.**

## 1. Preflight

- ROOT = `git rev-parse --show-toplevel`. CHECKER = `ROOT/scripts/spec-requirements.mjs`. Missing → STOP and
  say so: the branch may predate it.
- Work on a branch in a worktree, never on the default branch of the main checkout. Revising a contract whose
  PR is open: use that PR's worktree.
- Read `docs/requirements-contracts.md` and the header comment of `specs/task-volume/requirements.yaml`, the worked example.
  The checker's `HEADER` and `SECTIONS` tables are the format; when they disagree with this file, they win.

## 2. Gather

- An issue key: read the issue and all its comments.
- Read the docs page for the area, then the code that decides today, then its tests. Write down what the code
  does in each case, not what a comment claims.
- Pick quotes that state a rule. Each must occur exactly once in its file.
- The repo is public: no ticket keys, customers, deployments, hostnames or task ids in the contract.

## 3. Draft `specs/<name>/requirements.yaml`

Start with `revision: 1`, `review: pending`. State in `scope` what is left out.

- **inputs**: `enum` or `bool` only. Turn times and counts into bands (`fresh`, `ttl`, `bound`). Include the
  value for "unknown" or "unconfirmed" wherever a read can fail.
- **Truth and views are separate inputs.** An actor decides on what it saw, which may be out of date.
- **events** are the environment's: crashes, lost nodes, unreadable answers, people, time. **actions** belong to
  one actor. Split asking from granting when another party can refuse (`request_delete`, `accept_delete`).
- **assumptions**: everything a guarantee needs that no actor here enforces. Cite `sources` when you read it
  somewhere; without them the review sheet names it to the owner as assumed.
- **guarantees**: one SHALL each, with `must`, `must_not` or `eventually`, citing its sources. Pair each "never" with
  what eventually happens, or a system that does nothing satisfies the contract.
- **scenarios**: at least one allowed case, one forbidden case and one race or failure, each under its guarantee.
- **decisions**: one row per case and actor; no two rows of an actor cover the same case.
- **unknowns**: every choice the sources do not settle, or where sources and code disagree. `today` is what the
  code does; `options` starts with today's behaviour. Put `open: U<n>` on every row and guarantee it touches.

Conditions are only `input: value` or a list of values. If a rule needs an operator, add a band.

## 4. Check

1. `node scripts/spec-requirements.mjs specs/<name>/requirements.yaml` until it exits 0.
2. `node scripts/spec-solve.mjs specs/<name>/requirements.yaml` for gaps, conflicts, rows nothing reaches, and rows
   against a guarantee or a scenario. Exit 3 means the solver gave up: not a pass.
3. Fix a gap by adding the missing case. If the right answer for it is a policy choice, it is a new unknown. When two
   rules conflict, which one wins is the owner's choice too.
4. Add a test for the new contract: valid, plus the one or two properties that matter most, as
   `core/test/spec-requirements.test.ts` does for the task volume. Name the cited files in it, so a change to one
   selects the suite.

## 5. Ask the owner

- Print the review sheet: `node scripts/spec-review.mjs specs/<name>/requirements.yaml`, with `--since <ref>` when
  you revise one: the last commit where it was approved. The sheet says NOT approved when the ref is not that. Give
  the owner its flags, what is not decided, the cases of each action that can do harm (allowed, forbidden,
  undecided) and, on a revision, every changed guarantee and assumption with its old text.
- Ask all open questions together, in plain language: what happens to a user, what the code does today, the options.
  `AskUserQuestion` takes 4 per call. With more, ask the rest in a second call; never drop one or default it.
- A short answer decides only what was asked. If you must fill in a detail (which clock, which date), take the option
  that loses no data and tell the owner you did.

Record each answer:

- Add `decided:` to the unknown, starting with the answer. Leave `question`, `today` and `options` as they were.
- Remove its `open` references, and cite the unknown in `sources` of every guarantee that rests on it.
- Change the rows, guarantees and scenarios to match. Ids are stable: never renumber or reuse one; add new ones.
- Raise `revision`. If `review` was `approved`, set it back to `pending`: approval belongs to the revision that
  was read.
- Run all of step 4 again.

Set `review: approved` only when the owner says they approve the content you showed. Answering the questions is not
approval. Then add `approval: sha256:…` with the content hash of that sheet, and nothing else in the same edit. Any later
change, an assumption included, makes the checker exit 1 until the owner approves again: set `review: pending`, show the
sheet with `--since`, and ask. Never write a new hash to make the checker pass.

## 6. Hand off

- Where a decision differs from `today`, the contract is ahead of the code. File one Linear issue for each
  (`linear issue create --team BEL`), with the ids it comes from and acceptance criteria. Search for an existing one
  first. Do not change product code here.
- Add the contract to the table in `docs/requirements-contracts.md`, run the repo's lint, typecheck and the related suites, then
  commit, push and open or update the PR.
- Report: the decision table in short, what is still open, inferred assumptions, details you filled in, the issues
  filed, and that `review` is waiting for the owner.
