# Task volume model

`TaskVolume.tla` checks that the reaper never deletes a volume a claim has just adopted, and that a volume nobody uses
still goes. `requirements.yaml` beside it is the contract; the model is one way to test it.

Replay one configuration from the repository root:

```bash
npx tla specs/task-volume/TaskVolume.tla -config specs/task-volume/LateDeleteAdopted.cfg
```

`npx vitest run core/test/tla-specs.test.ts` runs them all.

## The race

The reaper's last read and its delete are separate steps, `Reread` and `Delete`. The delete used to name only the
volume's `uid`, which an adoption does not change. `LateDeleteAdopted.cfg` ends with
`Scan -> Reread -> FollowUp -> Claim -> Delete`: the claim owns the volume, and the delete takes it. `LateDelete.cfg`
follows the same rule on to lost work. The model keeps ownership (`touch`, the claim that adopted last) apart from
`uid`; the fix compares both.

## Results

Both protocols run under the same bounds: 5 claims, 3 versions of the work, 3 generations.

| Protocol | Distinct states | Adopted volume kept | Unused volume cleaned |
| --- | --- | --- | --- |
| Original: `uid` only | 161,558 | no, `LateDeleteAdopted.cfg` | yes, `Cleanup.cfg` with `LateDelete = TRUE` |
| Fixed: `uid` and `resourceVersion` | 137,841 | yes, `Safe.cfg` | yes, `Cleanup.cfg` |

- `DeleteReachable.cfg` must fail: it shows the fixed reaper reaching a delete it may send.
- `Cleanup.cfg` assumes that time passes, rounds keep starting, and the last read and the delete, tried again and again,
  each succeed at last (A2 and A3 of the contract).
- `DeleteOutage.cfg` must fail: when every delete may fail, the volume stays for ever.

## Does the check notice a broken protocol?

`mutants.yaml` breaks the model on purpose and asks whether the rules and scenarios of the contract notice:

```bash
sh plugins/dev-toolkit/skills/spec-contract/contract.sh mutants specs/task-volume/mutants.yaml
```

| Mutant | Noticed by |
| --- | --- |
| `no_ownership_check`, `adoption_leaves_no_stamp` | R1 broken: an adopted volume is deleted |
| `released_volume_unprotected` | R1 broken: a volume stamped since the listing is deleted once its attempt is over |
| `no_adoption` | R1.S1 unreachable, so R1 holds with nothing to protect |
| `no_deletion` | R7.S2 unreachable, and R7 broken |
| `no_last_read` | R3, R4 and R5 broken |
| `delete_skips_last_read` | R3 broken: the delete goes out with no last read |
| `ttl_ignored` | R4 broken |
| `no_cleanup_at_ttl` | R7.S1 unreachable |
| `empty_volume_for_a_session` | R11 broken: a session goes on over an empty volume |
| `newest_checkpoint_refused` | R9.S1 unreachable |
| `no_uid_check` | nothing: it is equivalent, because `touch` alone already tells two volumes apart |

- `Safe.cfg` and `Cleanup.cfg` miss five of these: `no_last_read`, `ttl_ignored`, `no_cleanup_at_ttl`,
  `empty_volume_for_a_session` and `newest_checkpoint_refused`. The expectations taken from the contract close that gap.
- The bounds are 4 claims, 3 versions and 3 generations. "Unreachable" and "equivalent" hold within them.
- A mutant is equivalent when the one definition it edits has the same value as before in every state of the model.
- The mutants change the model, not the code. `mutants.yaml` lists the rules the model leaves out, with the reason.
- `--write <dir>` before the file name saves every broken model with its configs, to replay with `npx tla`.

## Limits

- The result covers these bounds only. "Unused" means that from some moment on the thread has no queued or running
  job.
- One thread and one reaper. Transcript exports (A4), removed tasks and docker are left out.
- A failed listing is a round that ends early, not a step of its own; `scripts/spec-realize.mjs` has each step.

## Model and code

This is a model, not a proof of the code: nothing derives one from the other. For the wider pilot on task state
transitions it covers the volume's part of a claim and a finish, not the transitions of the job row.

| Step | Code | Gap |
| --- | --- | --- |
| `Scan`, `Reread` | `driver/src/reaper.ts` | the first read of the board is part of `Scan` |
| `Delete` | `driver/src/k8s/k8s-reaper.ts` | all generations go in one step; the code sends one delete each |
| `Claim` | `driver/src/task-restore.ts`, `driver/src/k8s/k8s-task-volume.ts` | listing and stamping are one step, so a delete between them is tested in `driver/test/k8s-reaper.test.ts` instead |
| `touch` | `resourceVersion` in `driver/src/k8s/k8s-reaper.ts` | anything may move a real `resourceVersion`, which only delays a delete |

The race runs against the real reaper and volume code in `driver/test/k8s-reaper.test.ts`.
