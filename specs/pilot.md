# Pilot: a requirements contract before the code

Would a checked contract, written before the code, have caught two defects that shipped? What does it cost, and should
it be required? The tools are in [docs/requirements-contracts.md](../docs/requirements-contracts.md).

**Recommendation: go for opt-in use on one kind of change, no-go for requiring it.** The owner decides; until then
everything stays advisory.

## Method

Agents got the original feature text and the code as it was just before each defect went in, with no later file, history
or network. The scoring rules were written before the first run. A separate agent scored the documents without being
told which method wrote which; every decisive quote was checked again by hand.

| Case | Input revision | Known defect |
| --- | --- | --- |
| A, replay | `e488937e4` | Cleanup deletes a volume that a follow-up took after the cleanup's last read |
| B, held out | `c9712ce4f` | A restore from an older checkpoint deletes the volume with the newer work |
| C, control | `e488937e4` | None intended: A's text with corrected deletion rules |

- **Planner:** `dt:fix-planner`, what the workflow uses today, on the larger model.
- **Contract:** the `spec-contract` skill with the checker and the Z3 solver, on the same model.
- **Contract, small:** the same on a smaller model. These runs came first by mistake, because the agent type has its own
  default model. They were kept and are reported apart.

## Results

| | Planner | Contract | Contract, small |
| --- | --- | --- | --- |
| A, known defect | found, proposes a fence | found, asks the owner | found, asks the owner |
| B, known defect | borderline: calls the loss accepted | found, asks the owner | **missed** |
| B, what happens to the newer work | kept, but nothing returns to it | never deleted; use is the owner's choice | deleted |
| False alarms, A / B / C | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 1 / 2 |
| Questions for the owner, A / B / C | not counted | 10 / 13 / 10 | 8 / 6 / 9 |
| Minutes, A / B / C | 5.2 / 5.0 / 5.8 | 5.0 / 6.6 / 5.5 | 5.5 / 4.8 / 4.3 |
| Tokens in thousands, A / B / C | 437 / 460 / 453 | 198 / 244 / 240 | 165 / 133 / 133 |
| Lines of contract, A / B / C | none | 493 / 1007 / 812 | 297 / 575 / 451 |
| Inconclusive runs | 0 | 0 | 0 |

- **The control was not clean.** Its text said a claim stamps the volume with its claim number. That number starts at 1
  again for each follow-up, so the stamp may change nothing and the fence fails. The planner found this; neither
  contract run did, and one assumed the opposite. The shipped code stamps the job id too and is not affected.
- **The planner's own fence in case A has the same hole.** Finding a race is not the same as closing it.
- **The solver found neither known defect alone.** In A it reported a conflict once the draft kept the truth apart from
  what the cleanup saw. Its other findings were gaps and silent choices in the drafts, and one real clash between two
  sentences of the control text. It ran in 1 to 3 seconds and never gave up.
- **A plan is still needed after a contract,** so a contract adds its cost to the planner's.

The tools on a finished contract and model, with each historical defect put back:

| Check | Result | Time |
| --- | --- | --- |
| Decision table with A's defect | violated, R1 | 1 s |
| TLA+ model with A's defect | violated, the race step by step | 3 s |
| TLA+ model with B's defect | violated | 2 s |
| Decision table with B's defect | unsupported: outside the contract's scope | none |
| Twelve mutants of the model | 11 noticed, 1 proved equivalent, 0 survive | 34 s |
| All evidence for the volume contract | every rule supported | 40 s |

Surviving mutants are **unmeasured** for the contracts drafted here: they have no state model, and no tool drafts one.

## What it means

- For finding defects before coding, the contract did not clearly beat today's planner. Both found A and noticed B.
- They differ in what happens next. In B the planner settled the loss of work by itself; the contract put it to the
  owner. That is the contract's value here: it does not settle policy in silence.
- The lasting value is a model that keeps failing when a known defect returns. That took days of work for one contract,
  including three rounds with the owner on one assumption. The owner's time was not measured.
- On a smaller model the method missed the held-out defect. A contract that passes every check can still leave it out.

## Decision proposed

**Go, opt-in:** changes where several actors race or fail over state that cannot be rebuilt. Draft on the larger model,
answer the questions, then plan. Write a state model when the order of events matters.

**No-go:** requiring it, enforcing it by default, more solvers, or moving it into the product.

**Stop and roll back** when any of these holds after the next five uses:

- no question or finding changed a design that the planner had not already changed;
- `--enforce` blocked a change over a stale or wrong contract more than once;
- a contract was edited to pass a check without its owner reading it.

Rolling back means leaving out the step in the `task-control` skill. Nothing else depends on it.

## Gaps

- One run per case and method, on two defects of one subsystem. This is evidence, not a rate.
- The tools were built while studying case A. Hints in the skill's examples were removed for the runs; B is the fairer
  case, though its defect was known to those who built the tools.
- A contract may quote only files of the repository, not the task text. Three of the six contract runs worked around it.
- A decision table does not know the order of events. The state models are written by hand.
- Nothing ties a model or a contract to the code, evidence is not signed, and approvals are not protected.
- `evaluate-task` scores finished tasks, so it could not score these documents. Its rules were kept: evidence for every
  score, and unmeasured rather than zero.
