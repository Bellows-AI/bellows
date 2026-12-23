-------------------------- MODULE Takeover --------------------------
(***************************************************************************)
(* A run outlives its driver: the group (supervisor and agent) keeps       *)
(* working, and the next claim finds it, rebinds it and serves it.         *)
(*                                                                         *)
(* Group half: driver/src/scripts/supervisor.cjs (`followBinding`,         *)
(* `orphaned`, `waitsForHolder`), bounds from supervisor-plan.ts.          *)
(* Driver half: driver/src/loop/loop-adopt.ts (`adopt`, `takeOver`),       *)
(* loop-conclusion.ts (what a lost lease leaves), k8s/k8s-adopt.ts.        *)
(* Reaper: driver/src/reaper.ts, k8s/k8s-reaper.ts.                        *)
(*                                                                         *)
(* The board lease is one step here (specs/lease models its messages):     *)
(* claim c is live while now < due[c], and the next claim comes only after.*)
(* Contact is healthy: a group polls a live driver that serves it at every *)
(* tick, so silence means the driver is gone.                              *)
(*                                                                         *)
(* Five switches turn a bad rule on:                                       *)
(*   ShortBound     - a released group waits one lease, with no grace.     *)
(*   UnreadStarts   - a claim that cannot read the earlier group starts    *)
(*                    its own.                                             *)
(*   EndsOnLoss     - a driver that lost its lease ends the group.         *)
(*   ReapSuperseded - the reaper takes a live job's group whose lease is   *)
(*                    not the current one.                                 *)
(*   KeepsPosted    - a rebind keeps a question marked delivered though    *)
(*                    the new holder never saw it.                         *)
(*                                                                         *)
(* Left out: groups lost with their node, a group never released, a claim  *)
(* that hands back. Safety only: the group may still end unadopted once    *)
(* the grace is over, and its finished run is then read.                   *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxT, MaxClaims, Lease, Grace,
          ShortBound, UnreadStarts, EndsOnLoss, ReapSuperseded, KeepsPosted

VARIABLES
    now,
    seq,        \* the newest claim
    due,        \* claim -> when its lease ends, on the board and in its driver
    drv,        \* claim -> its driver: none, claimed, rebinding, serving, gone; and the group it is on
    grp,        \* claim -> the group it created: none, up, ended (its result unread), gone; the holder it follows,
                \* its last contact, and the holder its binding file names
    ask,        \* the agent's question: none, owed to the holder, or posted to claim `to`
    done,       \* the verdict landed
    early,      \* a group gave up on a holder before the grace after its lease was over
    wasted      \* a group was swept with its run unread, before any verdict

vars == <<now, seq, due, drv, grp, ask, done, early, wasted>>

Claims == 1..MaxClaims
NoGrp == [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]
Bound == IF ShortBound THEN Lease ELSE Lease + Grace

TypeOK ==
    /\ now \in 0..MaxT /\ seq \in 0..MaxClaims
    /\ \A c \in Claims :
        /\ due[c] \in 0..MaxT + Lease
        /\ drv[c].st \in {"none", "claimed", "rebinding", "serving", "gone"} /\ drv[c].g \in 0..MaxClaims
        /\ grp[c].st \in {"none", "up", "ended", "gone"}
        /\ grp[c].follows \in 0..MaxClaims /\ grp[c].file \in 0..MaxClaims
    /\ ask.st \in {"none", "owed", "posted"} /\ ask.to \in 0..MaxClaims

Init ==
    /\ now = 0
    /\ seq = 0
    /\ due = [c \in Claims |-> 0]
    /\ drv = [c \in Claims |-> [st |-> "none", g |-> 0]]
    /\ grp = [c \in Claims |-> NoGrp]
    /\ ask = [st |-> "none", to |-> 0]
    /\ done = FALSE
    /\ early = FALSE
    /\ wasted = FALSE

Here(c) == drv[c].st \in {"claimed", "rebinding", "serving"}
Live(c) == Here(c) /\ now < due[c]
\* Its control endpoint answers the group: from the rebind on, before the driver has seen the first poll.
Serves(c, g) == Live(c) /\ drv[c].st \in {"rebinding", "serving"} /\ drv[c].g = g
Left == {g \in Claims : grp[g].st \in {"up", "ended"}}
Gives(g) == now - grp[g].contact > Bound

\* Time waits for what is prompt: the poll of a served group, a lapsed driver's stand-down, an orphan's end.
Tick ==
    /\ now < MaxT
    /\ \A g \in Claims : grp[g].st = "up" =>
        /\ ~Gives(g)
        /\ (grp[g].follows /= 0 /\ Serves(grp[g].follows, g)) => grp[g].contact = now
    /\ \A c \in Claims : Here(c) => now < due[c]
    /\ now' = now + 1
    /\ UNCHANGED <<seq, due, drv, grp, ask, done, early, wasted>>

---------------------------------------------------------------------------
\* The driver half.

Claim ==
    /\ ~done
    /\ seq < MaxClaims
    /\ IF seq = 0 THEN TRUE ELSE due[seq] <= now
    /\ seq' = seq + 1
    /\ due' = [due EXCEPT ![seq + 1] = now + Lease]
    /\ drv' = [drv EXCEPT ![seq + 1] = [st |-> "claimed", g |-> 0]]
    /\ UNCHANGED <<now, grp, ask, done, early, wasted>>

Beat(c) ==
    /\ Live(c) /\ seq = c /\ ~done
    /\ due[c] < now + Lease
    /\ due' = [due EXCEPT ![c] = now + Lease]
    /\ UNCHANGED <<now, seq, drv, grp, ask, done, early, wasted>>

StartOwn(c) ==
    /\ grp' = [grp EXCEPT ![c] = [st |-> "up", follows |-> c, contact |-> now, file |-> 0]]
    /\ drv' = [drv EXCEPT ![c] = [st |-> "serving", g |-> c]]

\* adopt: the earlier group is read. Up: its binding file is written. Ended: its result is read. None: a fresh one.
Adopt(c) ==
    /\ Live(c) /\ drv[c].st = "claimed"
    /\ IF Left = {} THEN StartOwn(c)
       ELSE \E g \in Left :
            IF grp[g].st = "up"
                THEN /\ grp' = [grp EXCEPT ![g].file = c]
                     /\ drv' = [drv EXCEPT ![c] = [st |-> "rebinding", g |-> g]]
                ELSE /\ drv' = [drv EXCEPT ![c] = [st |-> "serving", g |-> g]]
                     /\ UNCHANGED grp
    /\ UNCHANGED <<now, seq, due, ask, done, early, wasted>>

\* The read proved nothing: the attempt is left to its lease.
CannotRead(c) ==
    /\ Live(c) /\ drv[c].st = "claimed"
    /\ IF UnreadStarts THEN StartOwn(c)
       ELSE /\ drv' = [drv EXCEPT ![c].st = "gone"]
            /\ UNCHANGED grp
    /\ UNCHANGED <<now, seq, due, ask, done, early, wasted>>

\* The first poll of the rebound group, or its end met on the way: adopted as a finished run.
Reached(c) ==
    /\ Live(c) /\ drv[c].st = "rebinding"
    /\ LET g == drv[c].g IN grp[g].st = "ended" \/ grp[g].follows = c
    /\ drv' = [drv EXCEPT ![c].st = "serving"]
    /\ UNCHANGED <<now, seq, due, grp, ask, done, early, wasted>>

\* The verdict, once the run is over and read; then the group goes.
Complete(c) ==
    /\ Live(c) /\ seq = c /\ drv[c].st = "serving" /\ ~done
    /\ grp[drv[c].g].st = "ended"
    /\ done' = TRUE
    /\ grp' = [grp EXCEPT ![drv[c].g].st = "gone"]
    /\ drv' = [drv EXCEPT ![c].st = "gone"]
    /\ UNCHANGED <<now, seq, due, ask, early, wasted>>

\* The lease lapsed: the group is left for the next claim.
StandDown(c) ==
    /\ Here(c) /\ now >= due[c]
    /\ drv' = [drv EXCEPT ![c].st = "gone"]
    /\ IF EndsOnLoss /\ drv[c].g /= 0 /\ grp[drv[c].g].st \in {"up", "ended"}
         THEN /\ grp' = [grp EXCEPT ![drv[c].g].st = "gone"]
              /\ wasted' = (wasted \/ ~done)
         ELSE UNCHANGED <<grp, wasted>>
    /\ UNCHANGED <<now, seq, due, ask, done, early>>

Crash(c) ==
    /\ Here(c)
    /\ drv' = [drv EXCEPT ![c].st = "gone"]
    /\ UNCHANGED <<now, seq, due, grp, ask, done, early, wasted>>

---------------------------------------------------------------------------
\* The group half.

Poll(g) ==
    /\ grp[g].st = "up" /\ grp[g].contact < now
    /\ grp[g].follows /= 0 /\ Serves(grp[g].follows, g)
    /\ grp' = [grp EXCEPT ![g].contact = now]
    /\ UNCHANGED <<now, seq, due, drv, ask, done, early, wasted>>

\* followBinding: only a strictly newer holder; the orphan bound starts afresh and the questions are owed again.
Follow(g) ==
    /\ grp[g].st = "up" /\ grp[g].file > grp[g].follows
    /\ grp' = [grp EXCEPT ![g].follows = grp[g].file, ![g].contact = now]
    /\ ask' = IF ask.st = "posted" /\ ~KeepsPosted THEN [st |-> "owed", to |-> 0] ELSE ask
    /\ UNCHANGED <<now, seq, due, drv, done, early, wasted>>

Asks(g) ==
    /\ grp[g].st = "up" /\ ask.st = "none"
    /\ ask' = [st |-> "owed", to |-> 0]
    /\ UNCHANGED <<now, seq, due, drv, grp, done, early, wasted>>

Posts(g) ==
    /\ grp[g].st = "up" /\ ask.st = "owed"
    /\ grp[g].follows /= 0 /\ Serves(grp[g].follows, g)
    /\ ask' = [st |-> "posted", to |-> grp[g].follows]
    /\ UNCHANGED <<now, seq, due, drv, grp, done, early, wasted>>

\* The agent finished: the supervisor closes, and its result waits to be read.
Ends(g) ==
    /\ grp[g].st = "up" /\ ask.st /= "owed"
    /\ grp' = [grp EXCEPT ![g].st = "ended"]
    /\ ask' = [st |-> "none", to |-> 0]
    /\ UNCHANGED <<now, seq, due, drv, done, early, wasted>>

\* Nobody answered for longer than the bound.
Orphan(g) ==
    /\ grp[g].st = "up" /\ Gives(g)
    /\ grp' = [grp EXCEPT ![g].st = "ended"]
    /\ early' = (early \/ now < due[grp[g].follows] + Grace)
    /\ ask' = [st |-> "none", to |-> 0]
    /\ UNCHANGED <<now, seq, due, drv, done, wasted>>

\* A live job's runner is its next claim's, whatever lease it carries.
Reap(g) ==
    /\ g \in Left
    /\ done \/ (ReapSuperseded /\ g /= seq)
    /\ grp' = [grp EXCEPT ![g].st = "gone"]
    /\ wasted' = (wasted \/ ~done)
    /\ UNCHANGED <<now, seq, due, drv, ask, done, early>>

Next ==
    \/ Tick \/ Claim
    \/ \E c \in Claims :
        \/ Beat(c) \/ Adopt(c) \/ CannotRead(c) \/ Reached(c) \/ Complete(c) \/ StandDown(c) \/ Crash(c)
        \/ Poll(c) \/ Follow(c) \/ Asks(c) \/ Posts(c) \/ Ends(c) \/ Orphan(c) \/ Reap(c)

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
\* Never two agents on one checkout.
OneGroup == Cardinality({g \in Claims : grp[g].st = "up"}) <= 1

\* A group outlives its holder's lease by the whole grace, so the next claim can find it running.
WaitsForTakeover == ~early

\* A run is read before it is swept.
NothingWasted == ~wasted

\* Two live drivers never serve one group.
OneServer == \A c, d \in Claims : \A g \in Claims : (Serves(c, g) /\ Serves(d, g)) => c = d

\* A question marked delivered was delivered to the holder the group follows: anyone else cannot answer it.
QuestionReachesHolder ==
    \A g \in Claims : (grp[g].st = "up" /\ ask.st = "posted") => ask.to = grp[g].follows
=============================================================================
