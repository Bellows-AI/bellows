------------------------- MODULE DurableWait -------------------------
(***************************************************************************)
(* A parent that waits for its children (`await_children`): its run ends,  *)
(* and a continuation is queued once the wait is satisfied. The wait is    *)
(* BUILT: the rules below are those of server/src/db/task-wait-store.ts,   *)
(* server/src/orchestration/wait-pass.ts and continue-parent.ts, on the    *)
(* wake loop (wake-store.ts, wake-loop.ts) and the claim path              *)
(* (caller-claim.ts, job-store-claim.ts, job-store-run-control.ts). The    *)
(* model keeps the parent HELD while it waits; the board ends the run of   *)
(* the coordinator instead (holding the same run without a runner is a     *)
(* later slice), which the model does not distinguish. A new wait of the   *)
(* same request replaces its pending one; the model has one wait.          *)
(*                                                                         *)
(* One parent, two children, two replicas, one deadline, one stop, at most *)
(* MaxClaims claims. A child's result is recorded in the step that settles *)
(* it and a notification is sent; a notification may be delivered twice or *)
(* lost, and one sent before the wait was registered finds no wait. The    *)
(* safe rules: registering and a periodic reconcile read the RECORDED      *)
(* results, never the notifications; a commit re-checks `pending` and the  *)
(* absence of a stop in the step that commits; a claim and a consume check *)
(* the stop and the current claim sequence.                                *)
(*                                                                         *)
(* Seven switches turn a bad rule on, each one invariant (or Fair.cfg):    *)
(*   BlindCommit      - a replica commits on what it read earlier.         *)
(*   CountsDeliveries - "all" counts notifications, so a duplicate counts  *)
(*                      twice.                                             *)
(*   ClaimIgnoresStop - a claim does not check the stop.                   *)
(*   StaleConsumes    - an older claim may consume.                        *)
(*   ConsumeIgnoresStop - a consume does not check the stop.               *)
(*   TimeoutOverwrites- the deadline rewrites a resolved wait.             *)
(*   DropsEarly       - a result that arrived before the wait was          *)
(*                      registered is not seen, by reconciliation either.  *)
(*                                                                         *)
(* COUNTEREXAMPLE, DropsEarly (DropsEarly.cfg, DropsEarlyFair.cfg): both   *)
(* children settle and their notifications are delivered while the parent  *)
(* still runs; the parent then registers a wait for all. Nothing is        *)
(* delivered again, and a reconcile that reads only what arrived after     *)
(* the registration sees an empty set. The wait stays pending although     *)
(* every result is recorded, until a deadline that need not pass.          *)
(*                                                                         *)
(* Left out: the content of a result, a second wait, more than one parent, *)
(* and how long anything takes. Fairness is assumed of reconcile alone.    *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Children, Replicas, MaxClaims,
    BlindCommit, CountsDeliveries, ClaimIgnoresStop, StaleConsumes, ConsumeIgnoresStop,
    TimeoutOverwrites, DropsEarly

VARIABLES
    child,      \* child -> running, settled (the result is recorded in the same step)
    inflight,   \* child -> notifications in flight
    duped,      \* child -> its notification was duplicated
    wst,        \* the wait: none, pending, resolved, cancelled
    wmode,      \* all, any (- before the wait)
    whow,       \* how it resolved: complete, timeout (- before)
    snap,       \* the result snapshot the continuation carries
    post,       \* children settled while the wait was pending (what DropsEarly sees)
    dcount,     \* notifications delivered while the wait was pending (what CountsDeliveries counts)
    rep,        \* replica -> what it last read of the wait: the decision and the snapshot
    parent,     \* running, held, queued, claimed, stopped
    seq,        \* the claim sequence
    live,       \* claim sequences whose runner still lives
    conts,      \* continuations committed for the wait
    stop,       \* the stop fence
    late,       \* the deadline has passed
    first,      \* history: how and snapshot of the first resolve
    claimedStopped, \* history: a claim was granted after the stop
    staleConsumed,  \* history: a consume by a claim that was not the newest
    took,       \* history: a takeover happened
    stoppedConsumed \* history: a continuation was consumed after the stop

vars == <<child, inflight, duped, wst, wmode, whow, snap, post, dcount, rep, parent, seq, live, conts,
          stop, late, first, claimedStopped, staleConsumed, took, stoppedConsumed>>

Settled == {c \in Children : child[c] = "settled"}
Readable == IF DropsEarly THEN post ELSE Settled

\* What a replica concludes from the results (or counts) it can see.
SatisfiedBy(m, seen, n) ==
    IF CountsDeliveries
        THEN IF m = "all" THEN n >= Cardinality(Children) ELSE n >= 1
        ELSE IF m = "all" THEN seen = Children ELSE seen /= {}
ViewReady == SatisfiedBy(wmode, Readable, dcount)
Recorded == IF wmode = "all" THEN Settled = Children ELSE Settled /= {}

Decide ==
    IF wst /= "pending" THEN "none"
    ELSE IF ViewReady THEN "complete"
    ELSE IF late THEN "timeout"
    ELSE "none"

NoRead == [go |-> "none", snap |-> {}]

TypeOK ==
    /\ child \in [Children -> {"running", "settled"}]
    /\ inflight \in [Children -> 0..2]
    /\ duped \in [Children -> BOOLEAN]
    /\ wst \in {"none", "pending", "resolved", "cancelled"}
    /\ wmode \in {"-", "all", "any"}
    /\ whow \in {"-", "complete", "timeout"}
    /\ snap \subseteq Children /\ post \subseteq Children
    /\ dcount \in 0..4
    /\ \A r \in Replicas : rep[r].go \in {"none", "complete", "timeout"} /\ rep[r].snap \subseteq Children
    /\ parent \in {"running", "held", "queued", "claimed", "stopped"}
    /\ seq \in 0..MaxClaims /\ live \subseteq 1..MaxClaims
    /\ conts \in 0..3
    /\ stop \in BOOLEAN /\ late \in BOOLEAN
    /\ first.how \in {"-", "complete", "timeout"} /\ first.snap \subseteq Children
    /\ claimedStopped \in BOOLEAN /\ staleConsumed \in BOOLEAN /\ took \in BOOLEAN
    /\ stoppedConsumed \in BOOLEAN

Init ==
    /\ child = [c \in Children |-> "running"]
    /\ inflight = [c \in Children |-> 0]
    /\ duped = [c \in Children |-> FALSE]
    /\ wst = "none" /\ wmode = "-" /\ whow = "-" /\ snap = {} /\ post = {} /\ dcount = 0
    /\ rep = [r \in Replicas |-> NoRead]
    /\ parent = "running" /\ seq = 0 /\ live = {} /\ conts = 0
    /\ stop = FALSE /\ late = FALSE
    /\ first = [how |-> "-", snap |-> {}]
    /\ claimedStopped = FALSE /\ staleConsumed = FALSE /\ took = FALSE
    /\ stoppedConsumed = FALSE

---------------------------------------------------------------------------
\* The parent parks itself on a wait. It reads the recorded results, not the notifications.
Register ==
    /\ parent = "running" /\ wst = "none" /\ ~stop
    /\ wst' = "pending"
    /\ \E m \in {"all", "any"} : wmode' = m
    /\ parent' = "held"
    /\ UNCHANGED <<child, inflight, duped, whow, snap, post, dcount, rep, seq, live, conts, stop, late, first,
                   claimedStopped, staleConsumed, took, stoppedConsumed>>

\* A child ends: its result is recorded and a notification is sent.
Settle(c) ==
    /\ child[c] = "running"
    /\ child' = [child EXCEPT ![c] = "settled"]
    /\ inflight' = [inflight EXCEPT ![c] = 1]
    /\ post' = IF DropsEarly /\ wst = "pending" THEN post \cup {c} ELSE post
    /\ UNCHANGED <<duped, wst, wmode, whow, snap, dcount, rep, parent, seq, live, conts, stop, late, first,
                   claimedStopped, staleConsumed, took, stoppedConsumed>>

\* A notification reaches a replica. With no wait pending it finds nothing and is gone.
Deliver(c) ==
    /\ inflight[c] > 0
    /\ inflight' = [inflight EXCEPT ![c] = @ - 1]
    /\ dcount' = IF CountsDeliveries /\ wst = "pending" THEN dcount + 1 ELSE dcount
    /\ UNCHANGED <<child, duped, wst, wmode, whow, snap, post, rep, parent, seq, live, conts, stop, late, first,
                   claimedStopped, staleConsumed, took, stoppedConsumed>>

Duplicate(c) ==
    /\ inflight[c] = 1 /\ ~duped[c]
    /\ inflight' = [inflight EXCEPT ![c] = 2]
    /\ duped' = [duped EXCEPT ![c] = TRUE]
    /\ UNCHANGED <<child, wst, wmode, whow, snap, post, dcount, rep, parent, seq, live, conts, stop, late, first,
                   claimedStopped, staleConsumed, took, stoppedConsumed>>

Lose(c) ==
    /\ inflight[c] > 0
    /\ inflight' = [inflight EXCEPT ![c] = @ - 1]
    /\ UNCHANGED <<child, duped, wst, wmode, whow, snap, post, dcount, rep, parent, seq, live, conts, stop, late,
                   first, claimedStopped, staleConsumed, took, stoppedConsumed>>

\* The deadline passes.
Tick ==
    /\ ~late
    /\ late' = TRUE
    /\ UNCHANGED <<child, inflight, duped, wst, wmode, whow, snap, post, dcount, rep, parent, seq, live, conts,
                   stop, first, claimedStopped, staleConsumed, took, stoppedConsumed>>

\* A replica reads the wait; its commit comes later.
ReplicaRead(r) ==
    /\ rep' = [rep EXCEPT ![r] = [go |-> Decide, snap |-> Settled]]
    /\ UNCHANGED <<child, inflight, duped, wst, wmode, whow, snap, post, dcount, parent, seq, live, conts, stop,
                   late, first, claimedStopped, staleConsumed, took, stoppedConsumed>>

\* The resolve itself: the wait takes the decision and the snapshot its replica read, and the parent is queued.
Resolve(r) ==
    /\ wst' = "resolved"
    /\ whow' = rep[r].go
    /\ snap' = rep[r].snap
    /\ conts' = conts + 1
    /\ parent' = IF parent = "held" THEN "queued" ELSE parent
    /\ first' = IF first.how = "-" THEN [how |-> rep[r].go, snap |-> rep[r].snap] ELSE first
    /\ rep' = [rep EXCEPT ![r] = NoRead]
    /\ UNCHANGED <<child, inflight, duped, wmode, post, dcount, seq, live, stop, late, claimedStopped,
                   staleConsumed, took, stoppedConsumed>>

\* Safe: the commit re-checks `pending` and the absence of a stop in the same step.
ReplicaCommit(r) ==
    /\ rep[r].go /= "none"
    /\ BlindCommit \/ (wst = "pending" /\ ~stop)
    /\ Resolve(r)

\* The periodic reconcile: read the recorded results and commit in one step, under the same check.
Reconcile(r) ==
    /\ Decide /= "none" /\ ~stop
    /\ LET d == Decide IN
       /\ wst' = "resolved"
       /\ whow' = d
       /\ snap' = Settled
       /\ first' = IF first.how = "-" THEN [how |-> d, snap |-> Settled] ELSE first
    /\ conts' = conts + 1
    /\ parent' = IF parent = "held" THEN "queued" ELSE parent
    /\ UNCHANGED <<child, inflight, duped, wmode, post, dcount, rep, seq, live, stop, late, claimedStopped,
                   staleConsumed, took, stoppedConsumed>>

\* Bad rule: the deadline rewrites a wait that already resolved.
Overwrite ==
    /\ TimeoutOverwrites /\ wst = "resolved" /\ late /\ whow = "complete"
    /\ whow' = "timeout"
    /\ UNCHANGED <<child, inflight, duped, wst, wmode, snap, post, dcount, rep, parent, seq, live, conts, stop,
                   late, first, claimedStopped, staleConsumed, took, stoppedConsumed>>

\* The stop fence: a pending wait is cancelled in the same step.
Stop ==
    /\ ~stop
    /\ stop' = TRUE
    /\ wst' = IF wst = "pending" THEN "cancelled" ELSE wst
    /\ UNCHANGED <<child, inflight, duped, wmode, whow, snap, post, dcount, rep, parent, seq, live, conts, late,
                   first, claimedStopped, staleConsumed, took, stoppedConsumed>>

\* A stopped parent is retired wherever it was.
Retire ==
    /\ stop /\ parent /= "stopped"
    /\ parent' = "stopped" /\ live' = {}
    /\ UNCHANGED <<child, inflight, duped, wst, wmode, whow, snap, post, dcount, rep, seq, conts, stop, late, first,
                   claimedStopped, staleConsumed, took, stoppedConsumed>>

\* A claim, and a takeover of a claim whose runner may still run (a zombie).
Granted ==
    /\ seq < MaxClaims
    /\ ClaimIgnoresStop \/ ~stop
    /\ seq' = seq + 1
    /\ live' = live \cup {seq + 1}
    /\ parent' = "claimed"
    /\ claimedStopped' = (claimedStopped \/ stop)
Claim ==
    /\ parent = "queued"
    /\ Granted
    /\ UNCHANGED <<child, inflight, duped, wst, wmode, whow, snap, post, dcount, rep, conts, stop, late, first,
                   staleConsumed, took, stoppedConsumed>>
TakeOver ==
    /\ parent = "claimed"
    /\ Granted
    /\ took' = TRUE
    /\ UNCHANGED <<child, inflight, duped, wst, wmode, whow, snap, post, dcount, rep, conts, stop, late, first,
                   staleConsumed, stoppedConsumed>>

\* The runner is lost: its claim is released and the run is claimable again.
LoseRunner ==
    /\ parent = "claimed"
    /\ live' = live \ {seq}
    /\ parent' = "queued"
    /\ UNCHANGED <<child, inflight, duped, wst, wmode, whow, snap, post, dcount, rep, seq, conts, stop, late,
                   first, claimedStopped, staleConsumed, took, stoppedConsumed>>

\* A runner takes the continuation and the parent runs again.
Consume(s) ==
    /\ s \in live /\ parent = "claimed"
    /\ ConsumeIgnoresStop \/ ~stop
    /\ StaleConsumes \/ s = seq
    /\ parent' = "running"
    /\ live' = {}
    /\ staleConsumed' = (staleConsumed \/ s /= seq)
    /\ stoppedConsumed' = (stoppedConsumed \/ stop)
    /\ UNCHANGED <<child, inflight, duped, wst, wmode, whow, snap, post, dcount, rep, seq, conts, stop, late,
                   first, claimedStopped, took>>

Next ==
    \/ Register \/ Tick \/ Stop \/ Retire \/ Overwrite \/ Claim \/ TakeOver \/ LoseRunner
    \/ \E c \in Children : Settle(c) \/ Deliver(c) \/ Duplicate(c) \/ Lose(c)
    \/ \E r \in Replicas : ReplicaRead(r) \/ ReplicaCommit(r) \/ Reconcile(r)
    \/ \E s \in 1..MaxClaims : Consume(s)

Spec == Init /\ [][Next]_vars /\ WF_vars(\E r \in Replicas : Reconcile(r))

---------------------------------------------------------------------------
\* The wait is resolved at most once: one continuation.
OneContinuation == conts <= 1

\* A wait for all resolves by completion only when every child settled.
NoEarlyAll == (wst = "resolved" /\ wmode = "all" /\ whow = "complete") => snap = Children

\* No claim is granted once the stop is set.
NoClaimAfterStop == ~claimedStopped

\* Only the newest claim consumes.
ConsumedByCurrent == ~staleConsumed

\* No continuation is consumed once the stop is set, also not by the newest claim.
NoConsumeAfterStop == ~stoppedConsumed

\* A resolved wait never changes its decision or its snapshot.
SnapshotFixed == wst = "resolved" => (whow = first.how /\ snap = first.snap)

\* A pending, unstopped wait whose recorded results satisfy it has a reconcile step that can resolve it.
NotStuck ==
    (wst = "pending" /\ ~stop /\ Recorded) => (Decide /= "none")

\* Eventual eligibility, under weak fairness of reconcile: a due wait is resolved, or the parent was stopped.
Due == wst = "pending" /\ (Recorded \/ late)
Eventually == Due ~> (wst = "resolved" \/ stop)

\* Probes, run by hand: each asserts the opposite of a state Safe.cfg must reach, so it must fail.
ProbeNoResolve == wst /= "resolved"
ProbeNoStopAfterResolve == ~(wst = "resolved" /\ stop)
ProbeNoTakeover == ~took
=============================================================================
