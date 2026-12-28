# Task volume model

`TaskVolume.tla` checks that the reaper never deletes a volume a claim has just adopted, and that a volume nobody uses
still goes. `requirements.yaml` beside it is the contract; the model is one way to test it.

Replay one configuration from the repository root:

```bash
npx tla specs/task-volume/TaskVolume.tla -config specs/task-volume/LateDeleteAdopted.cfg
```

`npx vitest run core/test/tla-specs.test.ts` runs them all.

## The race (BEL-932)

The reaper's last read and its delete are separate steps, `Reread` and `Delete`. The delete used to name only the
volume's `uid`, which an adoption does not change. `LateDeleteAdopted.cfg` ends with
`Scan -> Reread -> FollowUp -> Claim -> Delete`: the claim owns the volume, and the delete takes it. `LateDelete.cfg`
follows the same rule on to lost work. The model keeps ownership (`touch`, the claim that adopted last) apart from
`uid`; the fix compares both.

## Results

Both protocols run under the same bounds: 5 claims, 3 versions of the work, 3 generations.

| Protocol | Distinct states | Adopted volume kept | Unused volume cleaned |
| --- | --- | --- | --- |
| Original: `uid` only | 172,379 | no, `LateDeleteAdopted.cfg` | yes, `Cleanup.cfg` with `LateDelete = TRUE` |
| Fixed: `uid` and `resourceVersion` | 148,029 | yes, `Safe.cfg` | yes, `Cleanup.cfg` |

- `DeleteReachable.cfg` must fail: it shows the fixed reaper reaching a delete it may send.
- `Cleanup.cfg` assumes that time passes, rounds keep starting, and the last read and the delete, tried again and again,
  each succeed at last (A2 and A3 of the contract).
- `DeleteOutage.cfg` must fail: when every delete may fail, the volume stays for ever.

## Limits

- The result covers these bounds only. "Unused" means that from some moment on the thread has no queued or running
  job.
- One thread and one reaper. Transcript exports (A4), removed tasks and docker are left out.
- A failed listing is a round that ends early, not a step of its own; `scripts/spec-realize.mjs` has each step.

## Model and code

This is a model, not a proof of the code: nothing derives one from the other. For the wider pilot on task state
transitions (BEL-823) it covers the volume's part of a claim and a finish, not the transitions of the job row.

| Step | Code | Gap |
| --- | --- | --- |
| `Scan`, `Reread` | `driver/src/reaper.ts` | the first read of the board is part of `Scan` |
| `Delete` | `driver/src/k8s/k8s-reaper.ts` | all generations go in one step; the code sends one delete each |
| `Claim` | `driver/src/task-restore.ts`, `driver/src/k8s/k8s-task-volume.ts` | listing and stamping are one step, so a delete between them (BEL-970) is tested in `driver/test/k8s-reaper.test.ts` instead |
| `touch` | `resourceVersion` in `driver/src/k8s/k8s-reaper.ts` | anything may move a real `resourceVersion`, which only delays a delete |

The race runs against the real reaper and volume code in `driver/test/k8s-reaper.test.ts`.
