# Requirements contracts

A contract writes down who may do what, and when, in a form a machine can check **before** any code exists. Claude drafts
it and finds the open questions. You answer them and approve the text. An agent then implements what you approved.

- [When to use one](#when-to-use-one)
- [Try it in five minutes](#try-it-in-five-minutes)
- [The workflow](#the-workflow)
- [How to read the results](#how-to-read-the-results)
- [How to review a contract](#how-to-review-a-contract)
- [Changing a contract](#changing-a-contract)
- [Races and "eventually"](#races-and-eventually)
- [In CI](#in-ci)
- [What it does not do](#what-it-does-not-do)
- [Problems](#problems)

Every field and command option is in the [format reference](../skills/spec-contract/format.md).

## When to use one

| The change | Use |
| --- | --- |
| Several parts of the system act at once or fail halfway, over state you cannot rebuild: cleanup against use, retries, takeover, permissions | `/dt:spec-contract`, then `/dt:fix` or `/dt:plan-issue` |
| The behaviour is clear, and a cheaper model should build it step by step | `/dt:plan-issue`, then `/dt:spec-fix` |
| A bug, a screen, an ordinary feature | `/dt:fix` |

A contract costs time and attention: expect several minutes and about ten questions for you. It pays off where a wrong guess
loses data. It is optional: no other skill requires one.

A contract and a `plan-issue` spec are different things. A contract says what must hold and has no tasks. A spec
says which files to change, in which order, and may cite a contract.

Use a strong model to draft one. In the pilot, a smaller model missed a real defect that a larger one found.

## Try it in five minutes

The skill ships a small contract about deleting old reports. From a copy of the toolkit:

```bash
git clone --depth 1 https://github.com/Bellows-AI/dev-toolkit /tmp/dt-toolkit
SKILL=/tmp/dt-toolkit/plugins/dev-toolkit/skills/spec-contract
cp -R "$SKILL/example" /tmp/contract-example
cd /tmp/contract-example && git init -q
sh "$SKILL/contract.sh" check specs/report-cleanup/requirements.yaml
sh "$SKILL/contract.sh" solve specs/report-cleanup/requirements.yaml
```

You need Node 20 or later, npm and git. The first run downloads the solvers, about 125 MB, into `~/.cache/dt`; later runs
need no network.

`check` says the contract is valid and lists its open question. `solve` says it has no gap and no conflict. Now delete the
row `D4` from the file and run `solve` again:

```
specs/report-cleanup/requirements.yaml: gap: D1, D2, D3: no row of the sweeper covers this input; closest: D1, D2, D3
  input: report.age=expired report.readers=unknown
```

Nobody had said what to do when the list of readers cannot be read. That is the kind of hole a contract is for.

## The workflow

### 1. Ask for a draft

```
/dt:spec-contract ABC-12
/dt:spec-contract who may delete a cached report, and when
```

Claude reads the issue, the docs, the code and its tests, and writes `specs/<name>/requirements.yaml`. Every rule cites a
sentence of your repository, or a decision of yours. It then runs the checks and fixes what they find. Where a fix would
be a policy choice, it becomes a question instead.

### 2. Answer the questions

They come together. Each one says what happens today and what the options are. Short answers are fine:

```
1) keep it  2) alert after a day  3) as today
```

Claude records your answer beside the question. If it had to fill in a detail, it says so.

### 3. Approve the text

Claude shows the review sheet: every rule beside its source, the assumptions, the cases where something is deleted or
refused, and what is still undecided. Read it, then say "I approve".

Answering the questions is **not** approval. Approval is bound to a hash of the exact text, so any later edit ends it.

### 4. Look at the evidence, and get the brief

Ask "what is proved about this contract?", or run:

```bash
sh contract.sh evidence --brief brief.md specs/<name>/requirements.yaml
```

You get one block per rule, and a brief: the rules, what supports each, what is only assumed, and the approved hash.

### 5. Hand it to an agent

Put the brief at the top of the prompt, for example `/dt:fix ABC-12` followed by the brief. The agent is told to stop if the
contract changed or if it cannot check that, not to edit it, and to ask when a rule looks wrong. It still writes tests: the evidence is about the
contract, not about its code.

Where a decision of yours differs from what the code does today, Claude files a follow-up issue for it.

## How to read the results

| Outcome | Meaning | Supports the rule |
| --- | --- | --- |
| `proved` | Holds for every case of that check's model | Yes |
| `bounded` | No violation within the stated limits. Not a proof | Yes |
| `violated` | Broken, with an example | No |
| `unsupported` | This check cannot answer for this rule | No |
| `timeout` | It ran out of time or solver steps | No |
| `failed` | The check itself broke | No |
| `stale` | Something changed since the evidence was saved | No |

Several checks may speak of one rule. One that says `unsupported` does no harm when another says `proved`. A rule that no
check supports is listed as unresolved.

By default this is advice and the command exits 0. With `--enforce` it exits 1 on anything unresolved, including a missing
approval or an open question, and writes no brief.

`solve` reports four kinds of problem:

| Finding | What it means | Usual fix |
| --- | --- | --- |
| Gap | An input no row covers | Add the row, or ask the owner what should happen |
| Conflict | Two rows disagree about one input | Ask the owner which one wins |
| Unreachable row | No permitted input triggers it | The row is wrong, or an assumption excludes too much |
| Broken guarantee or scenario | A row contradicts a rule or an example | Fix the row. Do not weaken the rule |

## How to review a contract

You are approving behaviour, so read it as the person who will answer for it. In this order:

1. **Every row that deletes, refuses or gives up.** Is that right in each case it covers?
2. **Every value like `unknown`.** Does the system stay safe when it cannot read the truth?
3. **The assumptions,** first those without a source. If one is wrong, the proofs that rest on it mean nothing.
4. **"Never" rules without an "eventually".** A system that does nothing satisfies "never delete".
5. **`scope`.** Is the case you worry about left out?
6. **Open questions.** While one is open, the text beside it is what happens today, not a decision.

## Changing a contract

Run `/dt:spec-contract` again and say what should change. Claude raises `revision`, sets `review: pending`, and shows you old
and new text side by side. Then you approve again.

- Never replace the `approval` hash just to make the check pass. In a review, treat a new hash as a question: who approved?
  The hash shows that a text changed. It cannot show who wrote the hash.
- Ids are permanent. A new rule gets a new id, and a removed one is not reused.
- Rewording a cited sentence in your docs makes `check` fail. That is deliberate: read the rule again, then update the quote.

## Races and "eventually"

The decision table covers what an actor does with what it sees. It cannot show that two steps overlap badly, or that
something happens in the end. For those rules `evidence` says `unsupported` unless you add one of these beside the contract:

- **A TLA+ model with `mutants.yaml`.** The checker tries every order of events within small limits. The mutants break the
  model on purpose and check that your rules notice, so that a pass means something.
- **`checks.mjs`,** a check of your own, for anything the toolkit has no tool for.

Both take effort, so add one only when the order of events is where the risk is. You do not need to know TLA+: ask Claude for a
model of the contract, and ask it to show you the steps of any violation. The [format reference](../skills/spec-contract/format.md#evidence-about-order-and-time)
describes both files.

A model is written by hand from the code. It can be wrong, and it does not follow the code when that changes.

## In CI

`check` and `solve` are quick, so they fit on every pull request. CI needs its own copy of the toolkit; pin a release:

```bash
git clone --depth 1 --branch vX.Y.Z https://github.com/Bellows-AI/dev-toolkit "$RUNNER_TEMP/dt"
CONTRACT="$RUNNER_TEMP/dt/plugins/dev-toolkit/skills/spec-contract/contract.sh"
sh "$CONTRACT" check specs/*/requirements.yaml
sh "$CONTRACT" solve specs/*/requirements.yaml
```

This fails when an approved contract was edited, when a cited sentence was reworded or removed, and when a row is missing. Cache `~/.cache/dt`
to skip the download. A contract that still waits for approval passes `check`; use `evidence --enforce` to refuse it.

## What it does not do

- **It does not check your code.** Everything it proves is about the contract and its models.
- It does not know whether a rule is what you want. That is why you approve it.
- It has no numbers and no clock: times and counts are bands.
- It cannot tell who approved.

## Problems

| You see | Do |
| --- | --- |
| `the packages could not be installed, so nothing was checked` | Check the network or the npm registry, then run it again. Set `DT_CACHE` to use another directory |
| `is damaged or cannot be written` | Delete the directory it names, or fix its permissions, then run it again |
| `is not what was approved` | The text changed after its approval. Compare with `sheet --since <commit of the approval>`, then approve or revert |
| `does not contain this quote`, or `more than once` | The cited file changed, or the quote is too short. Read the rule again, then fix the quote |
| `unsupported expression` | A condition uses an operator or a number. Add a band to the input |
| `U2 is not decided`, or `is decided` | A rule cites an open question as a source, or still marks a decided one as open |
| `solve` exits 3 | The solver gave up, so nothing was shown. Split the contract, or merge input values |
| `no check supports it` | The table cannot answer this rule. See [Races and "eventually"](#races-and-eventually), or accept it as unresolved |
