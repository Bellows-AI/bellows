-------------------------- MODULE Publish --------------------------
(***************************************************************************)
(* The task branch on the remote, pushed by more than one writer: people,  *)
(* and two checkouts of one task (a lost group whose pod still runs, and   *)
(* the one a later claim restored).                                        *)
(*                                                                         *)
(* driver/src/publish/publish-pr.ts (`pushRecorded`), publish-stale.ts     *)
(* (`pushWithLease`) and publish-reconcile.ts (`reconciled`,               *)
(* `remoteHeadOf`).                                                        *)
(*                                                                         *)
(* A history is the set of its commits. A checkout has a HEAD, a tracking  *)
(* ref, and the commits its HEAD ever held (the reflog). An agent may      *)
(* fetch, merge, commit, or drop commits it held (a rebase) at any moment. *)
(*                                                                         *)
(* Two switches turn a bad rule on:                                        *)
(*   BareLease   - the push checks only that the remote is where the       *)
(*                 tracking ref says, not that HEAD ever held it, so any   *)
(*                 fetch renews the lease.                                 *)
(*   UnreadLands - a push with no answer counts as landed when the remote  *)
(*                 cannot be read.                                         *)
(* THE CODE RUNS BareLease TODAY; see docs/specs.md. Its recovery from a   *)
(* stale lease does check that HEAD holds the remote; the first push does  *)
(* not.                                                                    *)
(*                                                                         *)
(* Left out: the pull request (GitHub allows one open per branch and       *)
(* base) and the board's lease. Safety only.                               *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Checkouts, MaxCommits, BareLease, UnreadLands

VARIABLES
    n,          \* commits made so far, by anyone
    remote,     \* the branch on the remote
    head,       \* checkout -> its HEAD
    track,      \* checkout -> its remote-tracking ref
    seen,       \* checkout -> every commit its HEAD ever held
    push,       \* checkout -> its push: idle, unsure (no answer came); what it pushed, and whether it landed
    discarded,  \* a push removed a commit its checkout never held
    phantom     \* a ledger called a history pushed that never landed

vars == <<n, remote, head, track, seen, push, discarded, phantom>>

Commits == 1..MaxCommits

TypeOK ==
    /\ n \in 0..MaxCommits
    /\ remote \subseteq Commits
    /\ \A c \in Checkouts :
        /\ head[c] \subseteq Commits /\ track[c] \subseteq Commits /\ seen[c] \subseteq Commits
        /\ push[c].st \in {"idle", "unsure"}
    /\ discarded \in BOOLEAN /\ phantom \in BOOLEAN

Idle == [st |-> "idle", h |-> {}, ok |-> FALSE]

Init ==
    /\ n = 0
    /\ remote = {}
    /\ head = [c \in Checkouts |-> {}]
    /\ track = [c \in Checkouts |-> {}]
    /\ seen = [c \in Checkouts |-> {}]
    /\ push = [c \in Checkouts |-> Idle]
    /\ discarded = FALSE
    /\ phantom = FALSE

\* A person pushes a commit on top of the branch.
Person ==
    /\ n < MaxCommits
    /\ n' = n + 1
    /\ remote' = remote \cup {n + 1}
    /\ UNCHANGED <<head, track, seen, push, discarded, phantom>>

Commit(c) ==
    /\ n < MaxCommits
    /\ n' = n + 1
    /\ head' = [head EXCEPT ![c] = @ \cup {n + 1}]
    /\ seen' = [seen EXCEPT ![c] = @ \cup {n + 1}]
    /\ UNCHANGED <<remote, track, push, discarded, phantom>>

Fetch(c) ==
    /\ track[c] /= remote
    /\ track' = [track EXCEPT ![c] = remote]
    /\ UNCHANGED <<n, remote, head, seen, push, discarded, phantom>>

Merge(c) ==
    /\ ~(track[c] \subseteq head[c])
    /\ head' = [head EXCEPT ![c] = @ \cup track[c]]
    /\ seen' = [seen EXCEPT ![c] = @ \cup track[c]]
    /\ UNCHANGED <<n, remote, track, push, discarded, phantom>>

\* A rebase that leaves a commit out on purpose: why the push must force at all.
Rewrite(c) ==
    /\ \E x \in head[c] : head' = [head EXCEPT ![c] = @ \ {x}]
    /\ UNCHANGED <<n, remote, track, seen, push, discarded, phantom>>

Allowed(c) == track[c] = remote /\ (BareLease \/ track[c] \subseteq seen[c])

\* The remote takes the push if the lease holds. Its answer arrives, or is lost either way.
Push(c) ==
    /\ push[c].st = "idle"
    /\ head[c] /= remote
    /\ IF Allowed(c)
         THEN /\ remote' = head[c]
              /\ track' = [track EXCEPT ![c] = head[c]]
              /\ discarded' = (discarded \/ ~((remote \ head[c]) \subseteq seen[c]))
              /\ \/ UNCHANGED push
                 \/ push' = [push EXCEPT ![c] = [st |-> "unsure", h |-> head[c], ok |-> TRUE]]
         ELSE /\ push' = [push EXCEPT ![c] = [st |-> "unsure", h |-> head[c], ok |-> FALSE]]
              /\ UNCHANGED <<remote, track, discarded>>
    /\ UNCHANGED <<n, head, seen, phantom>>

\* `reconciled`: the remote is asked what it holds. Another head, or no answer, is a failed publish.
Reconcile(c) ==
    /\ push[c].st = "unsure"
    /\ push' = [push EXCEPT ![c] = Idle]
    /\ \E read \in BOOLEAN :
        LET counts == IF read THEN remote = push[c].h ELSE UnreadLands
        IN phantom' = (phantom \/ (counts /\ ~push[c].ok /\ remote /= push[c].h))
    /\ UNCHANGED <<n, remote, head, track, seen, discarded>>

Next ==
    \/ Person
    \/ \E c \in Checkouts :
        Commit(c) \/ Fetch(c) \/ Merge(c) \/ Rewrite(c) \/ Push(c) \/ Reconcile(c)

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
\* A push never removes someone else's commit that its checkout never held.
NothingDiscarded == ~discarded

\* The ledger calls a history pushed only if the remote held it.
RecordedLanded == ~phantom
=============================================================================
