------------------------- MODULE TaskVolume -------------------------
(***************************************************************************)
(* One thread's task volumes: claims that adopt, restore and write them,   *)
(* the checkpoint a finished attempt leaves, and the reaper that deletes.  *)
(*                                                                         *)
(* Reaper half: driver/src/reaper.ts (scan, `volumeDecision`, the re-read  *)
(* right before the delete) and transcript/reaper-export.ts (`isWhole`).   *)
(* Facts: server/src/db/jobs/job-store-reads.ts (`threadFactsOf`).         *)
(* Claim half: driver/src/task-restore.ts (`planTaskVolume`,               *)
(* `restoreTaskTree`) and k8s/k8s-task-volume.ts.                          *)
(*                                                                         *)
(* `ver` numbers the newest work of the thread; a volume and the           *)
(* checkpoint each hold one version. Kubernetes keeps a deleted claim      *)
(* until the pod using it ends (pvc-protection): that is `doomed`.         *)
(*                                                                         *)
(* Four switches turn a bad rule on:                                       *)
(*   LateDelete      - the delete does not notice a claim that adopted the *)
(*                     volume after the reaper's last read.                *)
(*   StaleRestore    - an unschedulable volume is replaced from any        *)
(*                     checkpoint, even one older than the work it holds.  *)
(*   TtlIgnoresWhole - a thread that is not whole goes at the short ttl.   *)
(*   AnyCheckpoint   - an older attempt's checkpoint counts as whole.      *)
(* The code runs none of them. LateDelete is what it did at first:         *)
(* the delete named the uid alone, which an adoption does not change.      *)
(* `touch` stands for the resourceVersion, which it does.                  *)
(*                                                                         *)
(* Left out: truncated checkpoints (they refuse the restore loudly), the   *)
(* transcript export, a volume lost by the storage itself, removed tasks   *)
(* and a second reaper. A claim lists and stamps its volume in one step,   *)
(* so a delete that lands between the two is not here either.              *)
(* README.md beside this file: what is checked, and how to replay it.      *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS MaxClaims, MaxVer, MaxGen,
          LateDelete, StaleRestore, TtlIgnoresWhole, AnyCheckpoint

VARIABLES
    head,       \* newest run of the thread: queued, running, terminal
    seq,        \* claims so far; the newest claim's number
    ver,        \* newest version of the thread's work, 0 = none yet
    session,    \* an agent has run in the thread, so a claim continues its session
    vol,        \* generation -> volume
    ck,         \* the checkpoint pointer: the claim that wrote it (0 = none), and its version
    run,        \* the attempt in flight: its phase and its generation
    age,        \* idle since the last finalize: 0 fresh, 1 past the ttl, 2 past the bound
    reap        \* the reaper's round: its phase, the volumes it listed, the version it may give up

vars == <<head, seq, ver, vol, ck, run, age, reap, session>>

Gens == 1..MaxGen
NoVol == [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]
NoRun == [st |-> "none", g |-> 0]
NoReap == [pc |-> "idle", snap |-> [g \in Gens |-> NoVol], forgive |-> 0]

TypeOK ==
    /\ head \in {"queued", "running", "terminal"}
    /\ seq \in 0..MaxClaims
    /\ ver \in 0..MaxVer
    /\ \A g \in Gens :
        /\ vol[g].st \in {"none", "live", "unschedulable", "doomed"}
        /\ vol[g].v \in 0..MaxVer       \* 0 = an empty volume
        /\ vol[g].uid \in 0..MaxClaims  \* the claim that created it
        /\ vol[g].touch \in 0..MaxClaims \* the last claim that adopted it
        /\ vol[g].by \in 0..MaxClaims   \* the last claim whose agent wrote on it
    /\ ck.s \in 0..MaxClaims /\ ck.v \in 0..MaxVer
    /\ run.st \in {"none", "planned", "up", "ready"} /\ run.g \in 0..MaxGen
    /\ age \in 0..2
    /\ session \in BOOLEAN
    /\ reap.pc \in {"idle", "scanned", "confirmed"}

Init ==
    /\ head = "queued"
    /\ seq = 0
    /\ ver = 0
    /\ vol = [g \in Gens |-> NoVol]
    /\ ck = [s |-> 0, v |-> 0]
    /\ run = NoRun
    /\ age = 0
    /\ reap = NoReap
    /\ session = FALSE

In(st) == {g \in Gens : vol[g].st = st}
Max(S) == CHOOSE x \in S : \A y \in S : y <= x
Listed == {g \in Gens : vol[g].st /= "none"}
NextGen == IF Listed = {} THEN 1 ELSE Max(Listed) + 1

\* A pod that ends lets go of its volume: one already deleted disappears with it.
Unmounted == [g \in Gens |-> IF g = run.g /\ vol[g].st = "doomed" THEN NoVol ELSE vol[g]]

---------------------------------------------------------------------------
\* The claim half.

FollowUp ==
    /\ head = "terminal"
    /\ seq < MaxClaims
    /\ head' = "queued"
    /\ UNCHANGED <<seq, ver, vol, ck, run, age, reap, session>>

Fresh == [st |-> "live", v |-> 0, uid |-> seq + 1, touch |-> seq + 1, by |-> 0]

\* The checkpoint holds everything the unschedulable volumes do.
Covers == \A g \in In("unschedulable") : vol[g].by <= ck.s

\* planTaskVolume: the highest live generation; else a new one, restored when a session continues; else an
\* unschedulable one with its mark cleared; else the thread is unrestorable and the run fails.
Plan ==
    IF In("live") /= {} THEN
        LET g == Max(In("live")) IN
            /\ vol' = [vol EXCEPT ![g].touch = seq + 1]
            /\ run' = [st |-> "planned", g |-> g]
            /\ head' = "running"
    ELSE IF ~session \/ (ck.s > 0 /\ (StaleRestore \/ Covers)) THEN
        /\ NextGen <= MaxGen
        /\ vol' = [vol EXCEPT ![NextGen] = Fresh]
        /\ run' = [st |-> "planned", g |-> NextGen]
        /\ head' = "running"
    ELSE IF In("unschedulable") /= {} THEN
        LET g == Max(In("unschedulable")) IN
            /\ vol' = [vol EXCEPT ![g].st = "live", ![g].touch = seq + 1]
            /\ run' = [st |-> "planned", g |-> g]
            /\ head' = "running"
    ELSE
        /\ head' = "terminal"
        /\ UNCHANGED <<vol, run, session>>

\* A queued run, or a running one whose attempt was lost (takeover).
Claim ==
    /\ head \in {"queued", "running"}
    /\ run = NoRun
    /\ seq < MaxClaims
    /\ Plan
    /\ seq' = seq + 1
    /\ UNCHANGED <<ver, ck, age, reap, session>>

\* The pod is scheduled and holds the volume.
PodUp ==
    /\ run.st = "planned"
    /\ vol[run.g].st = "live"
    /\ run' = [run EXCEPT !.st = "up"]
    /\ UNCHANGED <<head, seq, ver, vol, ck, age, reap, session>>

\* No node reaches the volume's zone: it is labelled, and the claim handed back.
Unschedulable ==
    /\ run.st = "planned"
    /\ vol[run.g].st = "live"
    /\ vol' = [vol EXCEPT ![run.g].st = "unschedulable"]
    /\ run' = NoRun
    /\ UNCHANGED <<head, seq, ver, ck, age, reap, session>>

\* The restore step fills an empty volume and only then deletes the older generations. A tree already there stays.
Ready ==
    /\ run.st = "up"
    /\ LET g == run.g
           filled == IF vol[g].v = 0 THEN ck.v ELSE vol[g].v
       IN vol' = [h \in Gens |->
            IF h = g THEN [vol[g] EXCEPT !.v = filled, !.by = seq]
            ELSE IF h < g THEN NoVol ELSE vol[h]]
    /\ run' = [run EXCEPT !.st = "ready"]
    /\ session' = TRUE
    /\ UNCHANGED <<head, seq, ver, ck, age, reap>>

Work ==
    /\ run.st = "ready"
    /\ ver < MaxVer
    /\ ver' = ver + 1
    /\ vol' = [vol EXCEPT ![run.g].v = ver + 1]
    /\ UNCHANGED <<head, seq, ck, run, age, reap, session>>

\* The verdict. `kept`: the attempt's checkpoint was stored; without it the pointer stays on the older one.
Finish(kept) ==
    /\ run.st = "ready"
    /\ ck' = IF kept THEN [s |-> seq, v |-> vol[run.g].v] ELSE ck
    /\ vol' = Unmounted
    /\ run' = NoRun
    /\ head' = "terminal"
    /\ age' = 0
    /\ UNCHANGED <<seq, ver, reap, session>>

\* The node, or the driver and its pod, vanish: no checkpoint, the row stays running for a takeover.
Lost ==
    /\ run /= NoRun
    /\ vol' = Unmounted
    /\ run' = NoRun
    /\ UNCHANGED <<head, seq, ver, ck, age, reap, session>>

---------------------------------------------------------------------------
\* The reaper half.

Age ==
    /\ head = "terminal"
    /\ age < 2
    /\ age' = age + 1
    /\ UNCHANGED <<head, seq, ver, vol, ck, run, reap, session>>

Whole == ck.s > 0 /\ (AnyCheckpoint \/ ck.s = seq)
Condemned == head = "terminal" /\ (age = 2 \/ (age = 1 /\ (TtlIgnoresWhole \/ Whole)))

Scan ==
    /\ reap.pc = "idle"
    /\ Listed /= {}
    /\ Condemned
    /\ reap' = [pc |-> "scanned", snap |-> vol, forgive |-> 0]
    /\ UNCHANGED <<head, seq, ver, vol, ck, run, age, session>>

\* The root read alone, right before the delete. Past the bound, work with no checkpoint is given up on purpose.
Reread ==
    /\ reap.pc = "scanned"
    /\ reap' = IF Condemned
                 THEN [reap EXCEPT !.pc = "confirmed", !.forgive = IF age = 2 THEN ver ELSE 0]
                 ELSE NoReap
    /\ UNCHANGED <<head, seq, ver, vol, ck, run, age, session>>

\* The listed incarnation (the uid precondition), and, unless LateDelete, one no claim adopted since.
Deletable(g) ==
    /\ reap.snap[g].st /= "none"
    /\ vol[g].st \in {"live", "unschedulable"}
    /\ vol[g].uid = reap.snap[g].uid
    /\ LateDelete \/ vol[g].touch = reap.snap[g].touch

Delete ==
    /\ reap.pc = "confirmed"
    /\ vol' = [g \in Gens |->
        IF ~Deletable(g) THEN vol[g]
        ELSE IF run.g = g /\ run.st \in {"up", "ready"} THEN [vol[g] EXCEPT !.st = "doomed"]
        ELSE NoVol]
    /\ ver' = IF reap.forgive = ver /\ (\E g \in Gens : Deletable(g)) THEN ck.v ELSE ver
    /\ reap' = NoReap
    /\ UNCHANGED <<head, seq, ck, run, age, session>>

\* The round ends without its delete: the board or the API server did not answer, or the driver restarted.
RoundFails ==
    /\ reap.pc /= "idle"
    /\ reap' = NoReap
    /\ UNCHANGED <<head, seq, ver, vol, ck, run, age, session>>

Next ==
    \/ FollowUp \/ Claim \/ PodUp \/ Unschedulable \/ Ready \/ Work \/ Lost
    \/ \E kept \in BOOLEAN : Finish(kept)
    \/ Age \/ Scan \/ Reread \/ Delete \/ RoundFails

Spec == Init /\ [][Next]_vars

\* Time passes and rounds keep starting (A2 of requirements.yaml).
RoundsRun == WF_vars(Age) /\ WF_vars(Scan)
\* A step tried again and again succeeds at last (A3). Weak fairness would not do: each failed round disables the step.
FairSpec == Spec /\ RoundsRun /\ SF_vars(Reread) /\ SF_vars(Delete)
\* The same without the promise about the delete: it may fail every time.
OutageSpec == Spec /\ RoundsRun /\ SF_vars(Reread) /\ WF_vars(Delete)

---------------------------------------------------------------------------
\* The thread's newest work is on a volume that stays, or in the checkpoint.
WorkKept ==
    \/ ver = 0
    \/ ck.v = ver
    \/ \E g \in Gens : vol[g].st \in {"live", "unschedulable"} /\ vol[g].v = ver

\* An agent never starts on an older tree than the thread's newest work.
StartsOnNewest == run.st = "ready" => vol[run.g].v = ver

\* No agent works on a volume that is going away.
NoDoomedRun == run.st = "ready" => vol[run.g].st = "live"

\* The volume a claim adopted stays for as long as its attempt does, from before its pod exists.
AdoptedKept == run /= NoRun => vol[run.g].st = "live"

\* Must be violated: the reaper does get to delete something. Otherwise a reaper that never deletes would pass.
NothingDeletable == ~(reap.pc = "confirmed" /\ \E g \in Gens : Deletable(g))

\* A thread nobody uses again ends up without a volume.
UnusedIsCleaned == (<>[](head = "terminal")) => <>[](Listed = {})
=============================================================================
