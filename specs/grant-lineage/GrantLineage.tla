------------------------ MODULE GrantLineage ------------------------
(***************************************************************************)
(* One OAuth grant whose refresh token rotates: every exchange spends the  *)
(* token it presents. Holders on any replica claim the grant, exchange,    *)
(* record the store operation, store the new token, finalize.              *)
(*                                                                         *)
(* server/src/integrations/grant-lineage.ts (the refresh, `revokeRefused`),*)
(* lineage-claims.ts (the guarded updates), lineage-commit.ts,             *)
(* lineage-recovery.ts, operation-fence.ts, lineage-destroy.ts, and        *)
(* server/src/db/connection-revocation.ts.                                 *)
(*                                                                         *)
(* No clock: a lease may lapse at any moment, which covers a holder that   *)
(* stalls between any two steps. A holder may vanish at any moment too.    *)
(*                                                                         *)
(* Five switches turn a bad rule on:                                       *)
(*   DropKeepsActive  - a new token dropped because the lease lapsed       *)
(*                      leaves the grant active on the token it spent.     *)
(*   StaleRevoke      - a refused refresh revokes the grant without        *)
(*                      checking that its claim still stands.              *)
(*   AmbiguousRelease - an exchange with no answer frees the claim and     *)
(*                      keeps the grant active.                            *)
(*   RetakeRefresh    - a lapsed refresh that recorded nothing is retaken. *)
(*   NoFence          - recovery reads "no such operation" as "never will  *)
(*                      be" without fencing it in the store.               *)
(* THE CODE RUNS DropKeepsActive AND StaleRevoke TODAY; see docs/specs.md. *)
(*                                                                         *)
(* Left out: wedged references, providers that do not rotate, the          *)
(* authorization flow around a reconsent, the destroy's own claim. Safety  *)
(* only: a grant that always asks the person to reconnect passes.          *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxClaims, MaxTok, DropKeepsActive, StaleRevoke, AmbiguousRelease, RetakeRefresh, NoFence

VARIABLES
    status,     \* integration_grant.status
    claim,      \* lineage_claim (0 = none), whether it lapsed, whether its operation is recorded
    sv,         \* secret_version the grant names, 0 = none
    store,      \* the secret store's active version and the token in it; version 0 = deleted
    op,         \* claim -> its store operation: none, applied, fenced
    h,          \* claim -> its holder: step, kind, token in memory, the version it replaces
    n,          \* claims so far
    minted,     \* tokens the provider issued so far
    dead,       \* tokens the provider no longer takes
    left,       \* the member left or disconnected: the revocation is theirs
    replayed    \* a token an exchange already spent was presented again

vars == <<status, claim, sv, store, op, h, n, minted, dead, left, replayed>>

Claims == 1..MaxClaims
NoClaim == [c |-> 0, lapsed |-> FALSE, rec |-> FALSE]
Gone == [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0]

TypeOK ==
    /\ status \in {"active", "reconnect", "revoked"}
    /\ claim.c \in 0..MaxClaims
    /\ sv \in 0..MaxClaims + 1 /\ store.v \in 0..MaxClaims + 1 /\ store.tok \in 0..MaxTok
    /\ \A c \in Claims : op[c] \in {"none", "applied", "fenced"}
    /\ \A c \in Claims : h[c].pc \in {"gone", "claimed", "read", "refused", "unanswered", "exchanged", "recorded", "stored"}
    /\ minted \in 1..MaxTok /\ dead \subseteq 1..MaxTok

Init ==
    /\ status = "active"
    /\ claim = NoClaim
    /\ sv = 1
    /\ store = [v |-> 1, tok |-> 1]
    /\ op = [c \in Claims |-> "none"]
    /\ h = [c \in Claims |-> Gone]
    /\ n = 0
    /\ minted = 1
    /\ dead = {}
    /\ left = FALSE
    /\ replayed = FALSE

Kind == h[claim.c].kind
Holds(c) == claim.c = c
Step(c, pc) == h' = [h EXCEPT ![c].pc = pc]
Quit(c) == h' = [h EXCEPT ![c].pc = "gone"]

\* endClaim: guarded by the token; `reconnect` never touches a revoked grant.
End(c, reconnect) ==
    IF Holds(c)
        THEN /\ claim' = NoClaim
             /\ status' = IF reconnect /\ status /= "revoked" THEN "reconnect" ELSE status
        ELSE UNCHANGED <<claim, status>>

---------------------------------------------------------------------------
Take(kind) ==
    /\ n < MaxClaims
    /\ n' = n + 1
    /\ claim' = [c |-> n + 1, lapsed |-> FALSE, rec |-> FALSE]
    /\ h' = [h EXCEPT ![n + 1] = [pc |-> "claimed", kind |-> kind, tok |-> 0, from |-> sv]]
    /\ UNCHANGED <<status, sv, store, op, minted, dead, left, replayed>>

ClaimRefresh ==
    /\ status = "active"
    /\ \/ claim.c = 0
       \/ RetakeRefresh /\ claim.lapsed /\ ~claim.rec
    /\ Take("refresh")

\* The person reconnects. A lapsed reconsent that recorded nothing is taken over; a lapsed refresh waits for recovery.
ClaimReconsent ==
    /\ status \in {"active", "reconnect"}
    /\ claim.c = 0 \/ (claim.lapsed /\ ~claim.rec /\ Kind = "reconsent")
    /\ Take("reconsent")

Lapse ==
    /\ claim.c /= 0 /\ ~claim.lapsed
    /\ claim' = [claim EXCEPT !.lapsed = TRUE]
    /\ UNCHANGED <<status, sv, store, op, h, n, minted, dead, left, replayed>>

Vanish(c) ==
    /\ h[c].pc /= "gone"
    /\ Quit(c)
    /\ UNCHANGED <<status, claim, sv, store, op, n, minted, dead, left, replayed>>

\* The refresh token is read from the store, only as the version the claim saw.
Read(c) ==
    /\ h[c].pc = "claimed" /\ h[c].kind = "refresh"
    /\ store.v = h[c].from
    /\ h' = [h EXCEPT ![c].pc = "read", ![c].tok = store.tok]
    /\ UNCHANGED <<status, claim, sv, store, op, n, minted, dead, left, replayed>>

Exchange(c) ==
    /\ h[c].pc = "read"
    /\ LET t == h[c].tok IN
        /\ replayed' = (replayed \/ t \in dead)
        /\ dead' = dead \cup {t}
        /\ \/ /\ t \notin dead /\ minted < MaxTok          \* rotated, and the answer arrives or is lost
              /\ minted' = minted + 1
              /\ \/ h' = [h EXCEPT ![c].pc = "exchanged", ![c].tok = minted + 1]
                 \/ Step(c, "unanswered")
           \/ /\ Step(c, "refused")                        \* spent, or withdrawn at the provider
              /\ UNCHANGED minted
    /\ UNCHANGED <<status, claim, sv, store, op, n, left>>

Consent(c) ==
    /\ h[c].pc = "claimed" /\ h[c].kind = "reconsent"
    /\ minted < MaxTok
    /\ minted' = minted + 1
    /\ h' = [h EXCEPT ![c].pc = "exchanged", ![c].tok = minted + 1]
    /\ UNCHANGED <<status, claim, sv, store, op, n, dead, left, replayed>>

\* A definitive refusal ends the grant (`revokesOnRefusal`).
Refused(c) ==
    /\ h[c].pc = "refused"
    /\ Quit(c)
    /\ status' = IF StaleRevoke \/ Holds(c) THEN "revoked" ELSE status
    /\ claim' = IF Holds(c) THEN NoClaim ELSE claim
    /\ UNCHANGED <<sv, store, op, n, minted, dead, left, replayed>>

Unanswered(c) ==
    /\ h[c].pc = "unanswered"
    /\ Quit(c)
    /\ End(c, ~AmbiguousRelease)
    /\ UNCHANGED <<sv, store, op, n, minted, dead, left, replayed>>

\* recordOperation: inside the lease, on a grant nobody revoked. Refused, the new token is dropped, and a refresh
\* has already spent the old one.
Record(c) ==
    /\ h[c].pc = "exchanged"
    /\ IF Holds(c) /\ ~claim.lapsed /\ status /= "revoked"
         THEN /\ claim' = [claim EXCEPT !.rec = TRUE]
              /\ Step(c, "recorded")
              /\ UNCHANGED status
         ELSE /\ End(c, ~DropKeepsActive /\ h[c].kind = "refresh")
              /\ Quit(c)
    /\ UNCHANGED <<sv, store, op, n, minted, dead, left, replayed>>

\* The store applies a replace only on the version it expects, and never one that was fenced.
Persist(c) ==
    /\ h[c].pc = "recorded"
    /\ IF op[c] = "none" /\ store.v = h[c].from
         THEN /\ store' = [v |-> c + 1, tok |-> h[c].tok]
              /\ op' = [op EXCEPT ![c] = "applied"]
              /\ Step(c, "stored")
              /\ UNCHANGED <<claim, status>>
         ELSE /\ End(c, TRUE)
              /\ Quit(c)
              /\ UNCHANGED <<store, op>>
    /\ UNCHANGED <<sv, n, minted, dead, left, replayed>>

\* finalizeLineage: guarded by the token alone. A revoked grant stays revoked.
Final(c, kind) ==
    /\ claim' = NoClaim
    /\ sv' = c + 1
    /\ status' = IF kind = "reconsent" /\ status /= "revoked" THEN "active" ELSE status

Finalize(c) ==
    /\ h[c].pc = "stored"
    /\ Quit(c)
    /\ IF Holds(c) THEN Final(c, h[c].kind) ELSE UNCHANGED <<claim, sv, status>>
    /\ UNCHANGED <<store, op, n, minted, dead, left, replayed>>

---------------------------------------------------------------------------
\* Recovery, from any replica, only once the claim lapsed.

RecoverUnrecorded ==
    /\ claim.lapsed /\ ~claim.rec
    /\ ~(RetakeRefresh /\ Kind = "refresh")
    /\ End(claim.c, Kind = "refresh")
    /\ UNCHANGED <<sv, store, op, h, n, minted, dead, left, replayed>>

RecoverRecorded ==
    /\ claim.lapsed /\ claim.rec
    /\ IF op[claim.c] = "applied"
         THEN /\ Final(claim.c, Kind)
              /\ UNCHANGED op
         ELSE /\ op' = IF NoFence THEN op ELSE [op EXCEPT ![claim.c] = "fenced"]
              /\ End(claim.c, TRUE)
              /\ UNCHANGED sv
    /\ UNCHANGED <<store, h, n, minted, dead, left, replayed>>

\* The member disconnects or leaves the organization, at any moment.
Leave ==
    /\ ~left
    /\ left' = TRUE
    /\ status' = "revoked"
    /\ UNCHANGED <<claim, sv, store, op, h, n, minted, dead, replayed>>

\* The destroy pass: a revoked grant with no claim standing, at the version the store confirms.
Destroy ==
    /\ status = "revoked" /\ claim.c = 0 /\ sv /= 0
    /\ store' = [v |-> 0, tok |-> 0]
    /\ sv' = 0
    /\ UNCHANGED <<status, claim, op, h, n, minted, dead, left, replayed>>

Next ==
    \/ ClaimRefresh \/ ClaimReconsent \/ Lapse
    \/ RecoverUnrecorded \/ RecoverRecorded \/ Leave \/ Destroy
    \/ \E c \in Claims :
        Vanish(c) \/ Read(c) \/ Exchange(c) \/ Consent(c) \/ Refused(c) \/ Unanswered(c) \/ Record(c) \/ Persist(c) \/ Finalize(c)

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
\* A token that may be spent is never presented again: a provider may end the whole grant for it.
NoReplay == ~replayed

\* The board never revokes a working grant on its own: either the member left or the stored token is dead.
NoWrongRevoke == (status = "revoked" /\ sv /= 0 /\ claim.c = 0) => (left \/ store.tok \in dead)

\* With no claim standing, a grant nobody revoked names the version the store holds.
StoreAgrees == (status /= "revoked" /\ claim.c = 0) => sv = store.v

\* An active grant with no claim standing holds a token no exchange spent.
ActiveUsable == (status = "active" /\ claim.c = 0) => store.tok \notin dead

\* A destroyed secret never comes back.
StaysDestroyed == sv = 0 => store.v = 0
=============================================================================
