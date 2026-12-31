# The contract format

One YAML file per behaviour, `specs/<name>/requirements.yaml`. `contract.sh check` refuses anything not described here:
an unknown field, a missing one, a duplicate id, a reference to nothing. Every section needs at least one entry.
[`example/`](example/specs/report-cleanup/requirements.yaml) is a complete small contract.

## Header

| Field | Value |
| --- | --- |
| `format` | `1` |
| `id` | A kebab-case name, letters only: `report-cleanup` |
| `revision` | A whole number from 1. Raise it whenever the meaning changes |
| `review` | `pending`, or `approved` once the owner approved this very text |
| `approval` | `sha256:…`, the content hash the owner approved. Goes with `review: approved` |
| `origin` | Where the request came from |
| `scope` | What the contract covers, and what it leaves out |

The content hash covers everything the contract says except `review` and `approval`. Comments and the order of keys do not
count; the order of entries does. `approved` with another hash is an error: the text changed after its approval.

## Sections

A trailing `?` marks an optional field. Where a field names ids, one id or a list works.

| Section | Id | Fields |
| --- | --- | --- |
| `sources` | `S1` | `path`, `quote` |
| `inputs` | `report.age` | `type`, `values?`, `meaning` |
| `events` | `download_starts` | `meaning`, `changes?` (inputs) |
| `actions` | `delete_report` | `by`, `meaning`, `changes?` (inputs) |
| `assumptions` | `A1` | `statement`, `sources?`, `excludes?` (condition), `open?` |
| `guarantees` | `R1` | `statement`, `sources`, `assumes?`, `when` (condition), `must?`, `must_not?`, `eventually?`, `open?` |
| `scenarios` | `R1.S1` | `name`, `after?` (events, actions), `when` (condition), `then` (actions) |
| `decisions` | `D1` | `by`, `when` (condition), `then` (actions), `because` (guarantees), `open?` |
| `unknowns` | `U1` | `question`, `today`, `options`, `decided?` |

- **sources**: `path` is relative to the repository the contract lies in. `quote` must occur in that file exactly once,
  word for word, so rewording a cited sentence fails the check until someone reads the contract again.
- **inputs**: `type` is `enum`, with `values`, or `bool`. There are no numbers: turn a time or a count into bands
  (`fresh`, `expired`). Where a read can fail, give the input a value for that (`unknown`). What is true and what an
  actor last saw are two inputs.
- **events** are the environment's moves: a crash, a person, a lost answer. **actions** belong to the one actor in `by`.
  When another party can refuse, asking and granting are two actions of two actors.
- **assumptions**: what must be true of the environment. `excludes` names a combination of inputs that cannot occur; the
  table then needs no row for it. An assumption without `sources` is inferred, and the review sheet flags it.
- **guarantees**: the statement says SHALL. It needs at least one of `must` (one of these actions), `must_not`, and
  `eventually`. `sources` are quotes, or questions the owner decided.
- **scenarios** are examples under a guarantee: `R1.S2` belongs to `R1`. No tool reads `after`: the table has no order.
- **decisions**: one row per case and actor. `then` with several actions leaves the choice open on purpose.
- **unknowns**: a policy the sources do not settle. While it is open, every rule and row it touches names it in `open`,
  and `then` beside it is only what happens today. Once `decided` is there, no `open` may name it, and it counts as a
  source. Every unknown must be named somewhere.

A **condition** is a map of `input: value` or `input: [value, value]`, all of which must hold. There are no operators.

## Commands

`contract.sh` is in the skill's directory. In Claude Code, ask for the check by name and the skill runs it.

| Command | Exit 0 | Other exits |
| --- | --- | --- |
| `check <file>...` | Valid, and still what was approved | 1 an error, with line and column; 2 cannot be read |
| `sheet [--since <ref>] <file>` | Printed. `--since` adds what changed after that commit | 1 not valid; 2 usage, or no contract at that ref |
| `solve <file>...` | No gap, conflict or unreachable row | 1 a finding, with its input and rules; 2 not valid; 3 the solver gave up |
| `mutants [--write <dir>] <mutants.yaml>...` | The model meets every expectation and every mutant is noticed | 1 a finding; 2 cannot be read; 3 the checker failed |
| `evidence [options] <file>` | Ready, or advice only | 1 blocked, with `--enforce`; 2 usage, not valid, or changed while it ran |

`contract.sh` itself exits 2 on an unknown command and 3 when npm could not install the solvers. Never read a 3 as a pass.

Options of `evidence`:

| Option | Effect |
| --- | --- |
| `--enforce` | Exit 1 and write no brief while anything is unresolved |
| `--require R1,R7` | Only these rules must be supported. The others are still shown, as not required |
| `--brief <file>` | Write the text to put at the top of the implementing agent's prompt |
| `--save <file>`, `--reuse <file>` | Keep the evidence, and use it again while nothing it rests on changed. Not with `--enforce` |
| `--timeout <seconds>` | Per check, and for loading `checks.mjs`; 300 by default |

## Evidence about order and time

The table says nothing about "eventually" or about two steps that overlap. Two optional files beside the contract do.

### `mutants.yaml`, a TLA+ model

It ties a model to the contract. The model defines `Spec`, `vars`, and `FairSpec` when a rule is about "eventually".

```yaml
module: Model.tla # beside this file
contract: requirements.yaml
content: sha256:… # the contract these expectations were written from
constants: { MaxClaims: 3 }
scenarios: # each must be possible: a state to `reach`, or a step to `take`
  - { id: read_started, from: R1.S1, meaning: A download runs., reach: readers > 0 }
guarantees: # each holds `always`, at every `step`, or `eventually`
  - { id: no_loss, from: R1, exercised_by: read_started, always: readers > 0 => present }
left_out: # every other rule and scenario of the contract, and why
  - { from: [R2, R3, R1.S2, R2.S1, R3.S1], because: The model has no clock. }
mutants: # an edit of the model that some expectation must notice
  - id: no_reader_check
    meaning: The sweeper ignores readers.
    edits: [{ find: '/\ readers = 0', replace: '' }]
    breaks: no_loss
```

A formula uses the model's variables and constants, never its definitions, since a mutant may change those. An edit's
`find` must occur once. A mutant that nothing can notice is `equivalent` instead of `breaks`, and that is checked too.
A mutant that survives means the expectations are too weak. Do not fit them to the mutant: go back to the rule.
When the contract changes, read every `from` again before you change `content`.

### `checks.mjs`, a check of your own

`evidence` imports this file and runs it. It is code from the repository, so treat it like its tests.

```js
export default {
    'cleanup game': {
        tool: 'tools/cleanup-game.mjs', // shown beside the result
        inputs: ['../../tools/cleanup-game.mjs'], // files that make saved evidence stale, from this directory
        rules: (rule) => rule.eventually !== undefined, // the guarantees it speaks of
        run: (contract, file) => [{ requirement: 'R7', outcome: 'proved', bounds: 'every play of the game' }],
    },
};
```

`run` answers once for every rule that `rules` accepts, with an `outcome` of `proved`, `bounded`, `violated`,
`unsupported`, `timeout` or `failed`, and a `detail` for anything but success. A rule it leaves out counts as `failed`.
The result travels over stdout, so `run` must print nothing there: use `console.error`.
