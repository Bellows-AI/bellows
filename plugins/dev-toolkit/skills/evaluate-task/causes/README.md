# Intervention causes v1

Why a person stepped in on one task, kept apart from the baseline penalty of the comeback. A
deterministic script lists the interventions of an evidence document (`../evidence/schema.v1.json`);
a model, the semantic judge, labels each one; two scripts compare and count the labels.

| Step | Code | Test |
| --- | --- | --- |
| Causes, `kind`, confidence scale | `taxonomy.v1.json` | `core/test/evaluate-task-causes.test.ts` |
| Label document | `label.schema.v1.json`, `lib.mjs` (`checkLabelSet`) | same |
| List interventions with hints | `candidates.mjs <evidence.json>` | same |
| Judge versus human, or two judge runs | `agreement.mjs <a.json> <b.json>` | same |
| Cause counts over label files | `aggregate.mjs <labels.json>...` | same |
| Labeled examples (13 synthetic interventions) | `core/test/fixtures/causes/*.json`, `*.labels.json` | same |

## Judge protocol

The judge gets one evidence document, its `candidates.mjs` output and the taxonomy, and labels one
candidate at a time.

- **Reads:** the candidate's `evidence` pointers into the document (`run:<id>`, `line:<n>`,
  `enrichment:pr/reviewComment#<i>`) and the event `detail` they lead to (`command`, `message`, `text`);
  its run's `failure`, `newCommit` and gates; the runs before it; and `event:<seq>` for any event.
- **Writes:** one label document (`label.schema.v1.json`): `labels[]` of `{intervention, causes[], kind}`.
  `intervention` is the candidate `ref`; each cause is `{code, confidence, evidence[]}`.
- **Cite or abstain:** every cause cites at least one pointer that resolves in the document
  (`checkLabelSet`). With nothing to cite, label `unknown` alone. Never invent a pointer.
- **Several causes** are allowed; list the primary one first. `unknown` is never paired with another cause.
- **`kind`** is separate from the cause: `clarification` (a question answered early, nothing undone),
  `correction` (work undone, redirected or added to), `none` (a retry, a stop without a reason, an approval).
- **Hints are not labels.** A hint (`environment` for a gate-only retry or a rerun after an infrastructure
  failure, `clarification` for an answer before the first commit, `required_approval` for a workflow
  approval) is a starting point the judge may overrule when the evidence says otherwise.
- **Confidence** is a number in (0, 1] on the scale in `taxonomy.v1.json`; below 0.4 prefer `unknown`.

## Running it

```
node candidates.mjs evidence.json > candidates.json    # the interventions and their hints
# the judge writes labels.json; a person writes labels.human.json for the same refs
node agreement.mjs labels.human.json labels.json       # kappa on the primary cause, exact set, kind, unknown
node aggregate.mjs labels-*.json                       # counts per cause, weighted and not, unknown included
```

## Invariants

- Deterministic: no clock, no network, stable order; exit 2 on unreadable input.
- Missing data is `{"state":"unmeasured","reason":…}`, never 0: kappa with no shared label, or total chance agreement, is unmeasured.
- Agreement compares only interventions both sets labelled; the rest are listed in `onlyA`/`onlyB`.
- An intervention counts once per cause; `unknown` is a row and `unknownShare` is reported.
- Refs are `<event type>@<first evidence pointer>`, so they survive a reorder of the document.
