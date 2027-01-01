---
name: spec-contract
description: Write or revise a machine-checked requirements contract (specs/<name>/requirements.yaml) for behaviour where several actors race or fail — who may do what, when, and what is still undecided. Drafts it from an issue, the docs and the code, checks it for missing and conflicting cases, asks the owner every open policy question together, records the answers, and gets the text approved before an agent implements it. Use for "/dt:spec-contract", "write a requirements contract", "decision table for X", "record my decision on U3", or "what is proved about this contract". Not for task plans an implementer follows — that is plan-issue.
metadata:
  requires-tools: git
---

# Write a requirements contract

Argument: an issue key, a behaviour in free text, or an existing contract to revise.

The contract says what must hold. It is not a plan and not a description of the code. The owner decides
policy; you find the questions. **Never choose a policy silently, including which of two rules wins, and never weaken
a guarantee or widen an assumption to make a check pass.**

CONTRACT is `sh ${CLAUDE_PLUGIN_ROOT}/skills/spec-contract/contract.sh`: one command for every tool below. Run
without arguments it lists them. The repository's overlay, `.claude/dev-toolkit.md` at its root, may add rules for
contracts; it wins over this file.

## 1. Preflight

- ROOT = `git rev-parse --show-toplevel`. Not a git repository → STOP: sources are cited from one.
- `CONTRACT` needs Node 20 or later. Its first run may install its solvers with npm into a cache; exit 3 means it could
  not, so nothing was checked → STOP and report its stderr.
- Work on a branch in a worktree, never on the default branch of the main checkout. Revising a contract whose
  PR is open: use that PR's worktree.
- Read `${CLAUDE_PLUGIN_ROOT}/skills/spec-contract/format.md`, the format with every field, and the worked example
  beside it, `example/specs/report-cleanup/requirements.yaml`.
- Is a contract the right tool? It is for changes where several actors race or fail over state that cannot be rebuilt.
  For anything else say so, and suggest `/dt:fix` or `/dt:plan-issue`.

## 2. Gather

- An issue: read it and all its comments, as `/dt:issue` does. A failed read is a STOP, never an empty issue.
- Read the docs page for the area, then the code that decides today, then its tests. Write down what the code
  does in each case, not what a comment claims.
- Pick quotes that state a rule. Each must occur exactly once in its file.
- In a public repository: no customers, deployments, hostnames or internal ids in the contract.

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

1. `CONTRACT check specs/<name>/requirements.yaml` until it exits 0.
2. `CONTRACT solve specs/<name>/requirements.yaml` for gaps, conflicts, rows nothing reaches, and rows
   against a guarantee or a scenario. Exit 3 means the solver gave up: not a pass.
3. Fix a gap by adding the missing case. If the right answer for it is a policy choice, it is a new unknown. When two
   rules conflict, which one wins is the owner's choice too.
4. Where the repository runs its checks in CI, add `CONTRACT check` and `CONTRACT solve` for the contract there, or a test
   that does the same, so an edit to a cited file or to the contract is noticed. Ask before adding a CI step.

## 5. Ask the owner

- Print the review sheet: `CONTRACT sheet specs/<name>/requirements.yaml`, with `--since <ref>` when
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

## 6. Collect the evidence

When the contract is approved, or the owner asks what is proved:

```bash
CONTRACT evidence --brief <file> specs/<name>/requirements.yaml
```

- It prints, per rule, what each check says. Only `proved` and `bounded` support a rule; `unsupported`, `timeout`,
  `failed` and `stale` never do, so never report them as a pass.
- The brief is for the agent that implements the contract: put it at the top of that agent's prompt. It carries the
  approved revision and its content hash.
- It advises. Add `--enforce` only when the user asked for a gate: then an unresolved rule exits 1 and writes no brief.
  Never leave a rule out with `--require` on your own.
- A rule about order or time ("eventually", a race) needs more than the table: a TLA+ model with `mutants.yaml`, or a check
  of the repository's own in `checks.mjs`. `format.md` describes both. Offer one; do not write one unasked.

## 7. Hand off

- Where a decision differs from `today`, the contract is ahead of the code. File one follow-up for each, with the
  `followup.sh` of the tracker that `sh ${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh --target` names (exit 6: ask the user which),
  with the ids it comes from and acceptance criteria. Search for an existing one first. Do not change product code here.
- Run the repository's lint and related tests, then commit, push and open or update the pull request.
- Report: the decision table in short, what is still open, inferred assumptions, details you filled in, the issues
  filed, and that `review` is waiting for the owner.
