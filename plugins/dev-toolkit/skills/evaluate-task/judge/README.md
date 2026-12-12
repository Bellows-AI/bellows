# Semantic judge

One bundle directory per task holds everything a model judge reads, so a judge run is reproducible and
needs no hand-built inputs. `bundle.mjs` assembles it; the judge brief below is the protocol over it.

| Step | Code | Test |
| --- | --- | --- |
| Assemble the bundle | `bundle.mjs <investigate.json> <outDir> [--max-transcript-bytes N]` | `core/test/evaluate-task-judge.test.ts` |
| Transcript digest (Claude Code JSONL only) | `digest.mjs` | same |
| Dims output shape | `dims.schema.v1.json`, `check-dims.mjs` (`checkDims`) | same |
| Fixtures (synthetic) | `core/test/fixtures/judge/` | same |

## The bundle

| File | Source | Notes |
| --- | --- | --- |
| `investigate.json`, `evidence.json`, `dimensions.json`, `candidates.json` | the input, `evidence/extract.mjs`, `dimensions/score.mjs`, `causes/candidates.mjs` | called in-process |
| `spec.json` | `linear issue view <KEY> --json`, or the first run's command | see below |
| `transcript.<runId>.jsonl` | `bellows job read <runId> --stream transcript --session <s> --all --json` | the concatenated `data.segments[].text` of every envelope page; cut at 2 MB by default |
| `transcript.<runId>.digest.json` | derived from the transcript | ordered action timeline plus summary |
| `pr.json`, `pr.diff` | `gh pr view`, `gh pr diff` | diff capped at 4000 lines; absent without a PR |
| `manifest.json` | the bundle | each file, its source, `measured`, `unmeasured` (with `reason`) or `absent` |

- **Never read the transcript without `--stream`.** The unfiltered read starts with the `checkpoint`
  stream, a binary git bundle. The main session is the `transcript` stream whose session is not a
  subagent's (`agent-…`).
- **`--json` is an envelope, not JSON lines.** `--all` prints one `{ok, data: {segments, nextCursor}}`
  document per page, back to back; `transcriptOf` in `bundle.mjs` parses each and joins the segment texts.
  A run's follow-up resumes the same session, so its slice starts at a non-zero `offset` (a `gapBefore`
  may precede it): the digest records `offset`, `gapBefore` and `incomplete` (a segment whose state is
  not `ok`), and a judge must not read the slice as the session start.
- **`spec.json`.** The first key shaped `ABC-123` in the earliest run's command is fetched with
  `linear` and written `{state: "measured", source: "linear", key, title, description}`. A GitHub
  reference (`#12`, an issues URL) is not fetched and stays unmeasured; a Jira key goes to `linear`,
  fails, and stays unmeasured. A command with no reference is the spec itself:
  `{state: "measured", source: "task", text}`. A failed fetch or a missing CLI is
  `{state: "unmeasured", reason}`; the bundle is still written.
- **The digest** is `{state: "measured", steps[], summary}`. A step has `index`, `at`, `kind`
  (`edit`, `test_run`, `gate_run`, `command`, `question`) and `files`; an edited path is a `test`
  when it matches `TEST_PATH_PATTERNS` in `digest.mjs` (a `test`/`tests`/`__tests__`/`spec`/`e2e`
  directory, `*.test.*`, `*.spec.*`, `*_test.go|py`, `test_*.py`), else `source`. A run keeps its
  command (200 characters) and `failed`/`exitCode` when the transcript carries them. `summary` holds
  `firstTestEditIndex`, `firstSourceEditIndex`, `testRunsBeforeFirstSourceEdit` (test and gate runs),
  `failingTestRunBeforeFirstSourceEdit` (the test-first signal) and `testRunsAfterLastEdit`.
  A Bash command that writes files (`cat >`/`>>`, `tee`, `sed -i`, `perl -pi`, a Python or Node script that
  opens a file for writing, `git apply`/`apply_patch`) is also an `edit`, marked `via: "shell"`; a tool edit is
  `via: "tool"`. Its paths are resolved against a leading `cd` and made repo-relative under `/task/<repo>/`; when
  they cannot be read the step has `files: []` and `inferred: true`. A command that writes and runs tests yields
  both steps in command order; heredoc bodies are never searched for a test run. `summary.shellEdits` counts them.
  **Shell edits are inferred:** when the test-first signal rests only on `via: "shell"` edits, confirm it
  from the raw transcript before answering `testFirst`.
  Entries that are not `user`/`assistant` (`queue-operation`, `summary`, `system`) and subagent entries
  (`isSidechain`) are skipped. Only a transcript with no Claude Code entry at all is
  `{state: "unmeasured", reason: "unsupported transcript format"}`.
  A truncated raw transcript says `rawTruncated: true` in the digest, which is built from the full read.

## Judge brief

The brief produced repeatable labels (primary-cause kappa 0.81; bands exact on 12 of 20 for discipline
and 16 of 18 for input readiness).

**Inputs per task:** every file in the bundle, `manifest.json` first. Read `../causes/README.md` (judge
protocol), `../causes/taxonomy.v1.json`, `../causes/label.schema.v1.json`, `../dimensions/README.md`
and `../dimensions/spec.v3.json` (discipline, inputReadiness, and the protocols acceptance-criteria,
verification-quality, scope-adherence, test-first, spec-clarity, complexity-stratum, dimension-band).

**Output 1, `t<N>.causes.json`:** a label document valid against `causes/label.schema.v1.json`; one
label per candidate `ref` in `candidates.json`, exactly those refs; causes with confidences,
clarification/correction `kind`, evidence pointers; `unknown` when no cause reaches confidence 0.4;
zero candidates means an empty `labels` array. Validate with ajv and `checkLabelSet`. Quoted lines are
rejected as evidence pointers, so put quotes in the label's note.

**Output 2, `t<N>.dims.json`:** the judgments document `node ../dimensions/score.mjs <evidence.json>
<t<N>.dims.json>` reads, valid against `dims.schema.v1.json`; the values are the protocols' in
`../dimensions/spec.v3.json#/protocols`:

```
{ outcome:        { acceptanceMet: met | partly | not_met },
  discipline:     { verificationQuality: 1-4, scopeAdherence: 1-4, testFirst: yes | no | not-applicable,
                    override?: { value: 1-4, rationale } },
  inputReadiness: { specClarity: 1-4, complexityStratum: <15m | 15-60m | 1-4h | >4h, rationale? },
  reasons?:       { <answer name>: "why it is unmeasured" } }
```

Any answer may be `"unmeasured"` with a reason under `reasons`; never `0` and never a guess. The
scorer derives goal met from `acceptanceMet` and the delivery state (met+merged is met; met but not merged is partly; closed unmerged is not_met) and the discipline band from the three answers; `override` replaces it only with a band 1-4
and a rationale. `rationale` is at most 40 words. `checkDims(dims, spec, evidence)` verifies the
reasons, the spec rule below and that `score()` accepts every answer.

**Rules**

- Judge each dimension on its own. Slow gates and infrastructure are not discipline failures; a vague
  task is an input-readiness problem. No overall grade.
- Judge test-first and verification quality from `transcript.*.digest.json` first; open the raw
  transcript only to confirm a specific step.
- Judge spec clarity from `spec.json`. When `spec.json` is `unmeasured`, `acceptanceMet` and
  `specClarity` are `"unmeasured"`, never `not_met` or band 4: a spec the judge cannot see is a gap in
  the judge's view, not a vague input. `checkDims` enforces it.
- A digest that is `unmeasured` leaves `testFirst` `"unmeasured"` unless the evidence document and PR
  support an answer on their own.
