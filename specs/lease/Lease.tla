---------------------------- MODULE Lease ----------------------------
(***************************************************************************)
(* One job row leased by competing drivers over a lossy, delayed network.  *)
(*                                                                         *)
(* Board half: server/src/db/jobs/job-store-claim.ts (reserve + acquire),  *)
(* job-store-worker.ts (heartbeat, complete), job-store-run-control.ts     *)
(* (interrupt/release). Every lease-guarded write is                       *)
(* `status = 'running' and lease_token = $tok`, with NO expiry check.      *)
(* Acquire takes a row whose lease expired, mints a fresh token and bumps  *)
(* claim_seq; takeover is simply that claim on an expired running row.     *)
(*                                                                         *)
(* Driver half: driver/src/loop/loop-lease.ts. The driver keeps its own    *)
(* lease clock and stands down when it lapses; a held beat re-arms it from *)
(* the beat's SEND time. Two switches turn a known-bad rule back on:       *)
(*   ArmAtReceive - the first arm reads the clock when the claim answer    *)
(*                  arrives, not when the claim was sent.                  *)
(*   StallRearm   - a timer that fires >= StallLate late re-arms for       *)
(*                  StallWindow instead of lapsing.                        *)
(*                                                                         *)
(* Safe.cfg turns both off and must pass; ArmAtReceive.cfg and             *)
(* StallRearm.cfg turn one on each and must reach two live holders.        *)
(* The code arms from the claim's send, never later than the grant used    *)
(* here, so it lapses no later than this model. Safety only: a driver that *)
(* always stands down passes. core/test/tla-specs.test.ts runs all three.  *)
(*                                                                         *)
(* Time is discrete: `now` is one shared clock (no drift), Tick advances   *)
(* it. A host stall is a run of Ticks in which a driver's timer does not  *)
(* fire. MaxClaims stands in for the interruption budgets.                *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Drivers, TTL, MaxT, MaxAttempts, MaxClaims, StallLate, StallWindow,
          ArmAtReceive, StallRearm

NoTok == 0

VARIABLES
    now,        \* shared wall clock
    status,     \* job.status
    tok,        \* job.lease_token (claim_seq doubles as the fresh token)
    seq,        \* job.claim_seq
    exp,        \* job.lease_expires_at
    attempts,   \* job.attempts
    dTok,       \* driver -> token it believes it holds (NoTok = none)
    due,        \* driver -> when its lease clock lapses
    net         \* in-flight messages, both directions

vars == <<now, status, tok, seq, exp, attempts, dTok, due, net>>

Terminal == {"succeeded", "failed", "dead", "stopped"}

Msg == [kind : {"claimed"}, d : Drivers, t : 1..MaxClaims, at : 0..MaxT]
       \cup [kind : {"beat", "held", "lost"}, d : Drivers, t : 1..MaxClaims, at : 0..MaxT]

TypeOK ==
    /\ now \in 0..MaxT
    /\ status \in {"queued", "running"} \cup Terminal
    /\ tok \in 0..MaxClaims
    /\ dTok \in [Drivers -> 0..MaxClaims]
    /\ net \subseteq Msg

\* The driver believes it holds a live lease and may act on the run. Belief ends AT the deadline here; the
\* code's ends when the timer callback runs. In that gap a stalled driver can still act beside a new holder,
\* and only the board's token guard refuses its writes: no driver-side clock closes it.
Live(d) == dTok[d] /= NoTok /\ now < due[d]

Outstanding(d) == \E m \in net : m.d = d

Init ==
    /\ now = 0
    /\ status = "queued"
    /\ tok = NoTok
    /\ seq = 0
    /\ exp = 0
    /\ attempts = 0
    /\ dTok = [d \in Drivers |-> NoTok]
    /\ due = [d \in Drivers |-> 0]
    /\ net = {}

Tick ==
    /\ now < MaxT
    /\ now' = now + 1
    /\ UNCHANGED <<status, tok, seq, exp, attempts, dTok, due, net>>

\* reserve + acquire in one transaction: expired lease, attempts left.
Claim(d) ==
    /\ dTok[d] = NoTok
    /\ ~Outstanding(d)
    /\ status \in {"queued", "running"}
    /\ exp <= now
    /\ attempts < MaxAttempts
    /\ seq < MaxClaims          \* stands in for the interruption budgets
    /\ seq' = seq + 1
    /\ tok' = seq + 1
    /\ status' = "running"
    /\ exp' = now + TTL
    /\ attempts' = attempts + 1
    /\ net' = net \cup {[kind |-> "claimed", d |-> d, t |-> seq + 1, at |-> now]}
    /\ UNCHANGED <<now, dTok, due>>

RecvClaimed(m) ==
    /\ m \in net /\ m.kind = "claimed"
    /\ dTok' = [dTok EXCEPT ![m.d] = m.t]
    /\ due' = [due EXCEPT ![m.d] = IF ArmAtReceive THEN now + TTL ELSE m.at + TTL]
    /\ net' = net \ {m}
    /\ UNCHANGED <<now, status, tok, seq, exp, attempts>>

\* One message in flight per driver (more explodes the search): a retry follows a Drop, so an old beat
\* landing after a newer one is not covered.
SendBeat(d) ==
    /\ Live(d)
    /\ ~Outstanding(d)
    /\ net' = net \cup {[kind |-> "beat", d |-> d, t |-> dTok[d], at |-> now]}
    /\ UNCHANGED <<now, status, tok, seq, exp, attempts, dTok, due>>

\* Heartbeat: token guard only; a late beat on an unclaimed expired row revives it.
RecvBeat(m) ==
    /\ m \in net /\ m.kind = "beat"
    /\ IF status = "running" /\ tok = m.t
         THEN /\ exp' = now + TTL
              /\ net' = (net \ {m}) \cup {[m EXCEPT !.kind = "held"]}
         ELSE /\ net' = (net \ {m}) \cup {[m EXCEPT !.kind = "lost"]}
              /\ UNCHANGED exp
    /\ UNCHANGED <<now, status, tok, seq, attempts, dTok, due>>

\* `renewed(sentAt)`: ignored once the clock lapsed (dTok cleared).
RecvHeld(m) ==
    /\ m \in net /\ m.kind = "held"
    /\ due' = IF dTok[m.d] = m.t THEN [due EXCEPT ![m.d] = m.at + TTL] ELSE due
    /\ net' = net \ {m}
    /\ UNCHANGED <<now, status, tok, seq, exp, attempts, dTok>>

RecvLost(m) ==
    /\ m \in net /\ m.kind = "lost"
    /\ dTok' = IF dTok[m.d] = m.t THEN [dTok EXCEPT ![m.d] = NoTok] ELSE dTok
    /\ net' = net \ {m}
    /\ UNCHANGED <<now, status, tok, seq, exp, attempts, due>>

\* The network loses any message, either way.
Drop(m) ==
    /\ m \in net
    /\ net' = net \ {m}
    /\ UNCHANGED <<now, status, tok, seq, exp, attempts, dTok, due>>

\* The lease-clock timer fires, possibly late.
Timer(d) ==
    /\ dTok[d] /= NoTok
    /\ now >= due[d]
    /\ IF StallRearm /\ now - due[d] >= StallLate
         THEN /\ due' = [due EXCEPT ![d] = now + StallWindow]
              /\ UNCHANGED dTok
         ELSE /\ dTok' = [dTok EXCEPT ![d] = NoTok]
              /\ UNCHANGED due
    /\ UNCHANGED <<now, status, tok, seq, exp, attempts, net>>

\* Verdict (complete) under the token guard; a refused one stands the driver down.
Complete(d) ==
    /\ Live(d)
    /\ IF status = "running" /\ tok = dTok[d]
         THEN status' \in {"succeeded", "failed"}
         ELSE UNCHANGED status
    /\ dTok' = [dTok EXCEPT ![d] = NoTok]
    /\ UNCHANGED <<now, tok, seq, exp, attempts, due, net>>

\* Interrupt with release (node loss hand-back): back to queued, attempt refunded.
Release(d) ==
    /\ Live(d)
    /\ status = "running" /\ tok = dTok[d]
    /\ status' = "queued"
    /\ tok' = NoTok
    /\ exp' = now
    /\ attempts' = attempts - 1
    /\ dTok' = [dTok EXCEPT ![d] = NoTok]
    /\ UNCHANGED <<now, seq, due, net>>

\* The driver process vanishes (node reclaimed): no message, nothing told.
Crash(d) ==
    /\ dTok[d] /= NoTok
    /\ dTok' = [dTok EXCEPT ![d] = NoTok]
    /\ UNCHANGED <<now, status, tok, seq, exp, attempts, due, net>>

\* Claim-start sweep: an expired running row with no attempts left ends dead.
Retire ==
    /\ status = "running" /\ exp <= now /\ attempts >= MaxAttempts
    /\ status' = "dead"
    /\ UNCHANGED <<now, tok, seq, exp, attempts, dTok, due, net>>

Next ==
    \/ Tick
    \/ Retire
    \/ \E d \in Drivers : Claim(d) \/ SendBeat(d) \/ Timer(d) \/ Complete(d) \/ Release(d) \/ Crash(d)
    \/ \E m \in net : RecvClaimed(m) \/ RecvBeat(m) \/ RecvHeld(m) \/ RecvLost(m) \/ Drop(m)

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
\* A driver that believes it is live really holds the board's live lease.
BeliefSound ==
    \A d \in Drivers : Live(d) => (status = "running" /\ tok = dTok[d] /\ now < exp)

\* Never two drivers acting on the run at once.
OneLiveHolder ==
    \A d1, d2 \in Drivers : (Live(d1) /\ Live(d2)) => d1 = d2

\* A dead row never strands a live holder.
NoDeadWhileLive ==
    status = "dead" => \A d \in Drivers : ~Live(d)
=============================================================================
