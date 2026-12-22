---- MODULE Takeover_TTrace_1797977144 ----
EXTENDS Sequences, Takeover, TLCExt, Toolbox, Naturals, TLC

_expression ==
    LET Takeover_TEExpression == INSTANCE Takeover_TEExpression
    IN Takeover_TEExpression!expression
----

_trace ==
    LET Takeover_TETrace == INSTANCE Takeover_TETrace
    IN Takeover_TETrace!trace
----

_inv ==
    ~(
        TLCGet("level") = Len(_TETrace)
        /\
        grp = (<<[st |-> "ended", follows |-> 2, contact |-> 2, file |-> 2], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>)
        /\
        due = (<<2, 6, 0>>)
        /\
        now = (6)
        /\
        wasted = (FALSE)
        /\
        ask = ([st |-> "none", to |-> 0])
        /\
        drv = (<<[st |-> "gone", g |-> 1], [st |-> "rebinding", g |-> 1], [st |-> "none", g |-> 0]>>)
        /\
        done = (FALSE)
        /\
        early = (TRUE)
        /\
        seq = (2)
    )
----

_init ==
    /\ now = _TETrace[1].now
    /\ early = _TETrace[1].early
    /\ done = _TETrace[1].done
    /\ wasted = _TETrace[1].wasted
    /\ drv = _TETrace[1].drv
    /\ ask = _TETrace[1].ask
    /\ grp = _TETrace[1].grp
    /\ seq = _TETrace[1].seq
    /\ due = _TETrace[1].due
----

_next ==
    /\ \E i,j \in DOMAIN _TETrace:
        /\ \/ /\ j = i + 1
              /\ i = TLCGet("level")
        /\ now  = _TETrace[i].now
        /\ now' = _TETrace[j].now
        /\ early  = _TETrace[i].early
        /\ early' = _TETrace[j].early
        /\ done  = _TETrace[i].done
        /\ done' = _TETrace[j].done
        /\ wasted  = _TETrace[i].wasted
        /\ wasted' = _TETrace[j].wasted
        /\ drv  = _TETrace[i].drv
        /\ drv' = _TETrace[j].drv
        /\ ask  = _TETrace[i].ask
        /\ ask' = _TETrace[j].ask
        /\ grp  = _TETrace[i].grp
        /\ grp' = _TETrace[j].grp
        /\ seq  = _TETrace[i].seq
        /\ seq' = _TETrace[j].seq
        /\ due  = _TETrace[i].due
        /\ due' = _TETrace[j].due

\* Uncomment the ASSUME below to write the states of the error trace
\* to the given file in Json format. Note that you can pass any tuple
\* to `JsonSerialize`. For example, a sub-sequence of _TETrace.
    \* ASSUME
    \*     LET J == INSTANCE Json
    \*         IN J!JsonSerialize("Takeover_TTrace_1797977144.json", _TETrace)

=============================================================================

 Note that you can extract this module `Takeover_TEExpression`
  to a dedicated file to reuse `expression` (the module in the 
  dedicated `Takeover_TEExpression.tla` file takes precedence 
  over the module `Takeover_TEExpression` below).

---- MODULE Takeover_TEExpression ----
EXTENDS Sequences, Takeover, TLCExt, Toolbox, Naturals, TLC

expression == 
    [
        \* To hide variables of the `Takeover` spec from the error trace,
        \* remove the variables below.  The trace will be written in the order
        \* of the fields of this record.
        now |-> now
        ,early |-> early
        ,done |-> done
        ,wasted |-> wasted
        ,drv |-> drv
        ,ask |-> ask
        ,grp |-> grp
        ,seq |-> seq
        ,due |-> due
        
        \* Put additional constant-, state-, and action-level expressions here:
        \* ,_stateNumber |-> _TEPosition
        \* ,_nowUnchanged |-> now = now'
        
        \* Format the `now` variable as Json value.
        \* ,_nowJson |->
        \*     LET J == INSTANCE Json
        \*     IN J!ToJson(now)
        
        \* Lastly, you may build expressions over arbitrary sets of states by
        \* leveraging the _TETrace operator.  For example, this is how to
        \* count the number of times a spec variable changed up to the current
        \* state in the trace.
        \* ,_nowModCount |->
        \*     LET F[s \in DOMAIN _TETrace] ==
        \*         IF s = 1 THEN 0
        \*         ELSE IF _TETrace[s].now # _TETrace[s-1].now
        \*             THEN 1 + F[s-1] ELSE F[s-1]
        \*     IN F[_TEPosition - 1]
    ]

=============================================================================



Parsing and semantic processing can take forever if the trace below is long.
 In this case, it is advised to uncomment the module below to deserialize the
 trace from a generated binary file.

\*
\*---- MODULE Takeover_TETrace ----
\*EXTENDS IOUtils, Takeover, TLC
\*
\*trace == IODeserialize("Takeover_TTrace_1797977144.bin", TRUE)
\*
\*=============================================================================
\*

---- MODULE Takeover_TETrace ----
EXTENDS Takeover, TLC

trace == 
    <<
    ([grp |-> <<[st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<0, 0, 0>>,now |-> 0,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "none", g |-> 0], [st |-> "none", g |-> 0], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 0]),
    ([grp |-> <<[st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 0, 0>>,now |-> 0,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "claimed", g |-> 0], [st |-> "none", g |-> 0], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 1]),
    ([grp |-> <<[st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 0, 0>>,now |-> 1,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "claimed", g |-> 0], [st |-> "none", g |-> 0], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 1]),
    ([grp |-> <<[st |-> "up", follows |-> 1, contact |-> 1, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 0, 0>>,now |-> 1,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "serving", g |-> 1], [st |-> "none", g |-> 0], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 1]),
    ([grp |-> <<[st |-> "up", follows |-> 1, contact |-> 1, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 0, 0>>,now |-> 2,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "serving", g |-> 1], [st |-> "none", g |-> 0], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 1]),
    ([grp |-> <<[st |-> "up", follows |-> 1, contact |-> 1, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 4, 0>>,now |-> 2,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "serving", g |-> 1], [st |-> "claimed", g |-> 0], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 2]),
    ([grp |-> <<[st |-> "up", follows |-> 1, contact |-> 1, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 4, 0>>,now |-> 2,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "gone", g |-> 1], [st |-> "claimed", g |-> 0], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 2]),
    ([grp |-> <<[st |-> "up", follows |-> 1, contact |-> 1, file |-> 2], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 4, 0>>,now |-> 2,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "gone", g |-> 1], [st |-> "rebinding", g |-> 1], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 2]),
    ([grp |-> <<[st |-> "up", follows |-> 2, contact |-> 2, file |-> 2], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 4, 0>>,now |-> 2,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "gone", g |-> 1], [st |-> "rebinding", g |-> 1], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 2]),
    ([grp |-> <<[st |-> "up", follows |-> 2, contact |-> 2, file |-> 2], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 4, 0>>,now |-> 3,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "gone", g |-> 1], [st |-> "rebinding", g |-> 1], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 2]),
    ([grp |-> <<[st |-> "up", follows |-> 2, contact |-> 2, file |-> 2], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 5, 0>>,now |-> 3,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "gone", g |-> 1], [st |-> "rebinding", g |-> 1], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 2]),
    ([grp |-> <<[st |-> "up", follows |-> 2, contact |-> 2, file |-> 2], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 5, 0>>,now |-> 4,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "gone", g |-> 1], [st |-> "rebinding", g |-> 1], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 2]),
    ([grp |-> <<[st |-> "up", follows |-> 2, contact |-> 2, file |-> 2], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 6, 0>>,now |-> 4,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "gone", g |-> 1], [st |-> "rebinding", g |-> 1], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 2]),
    ([grp |-> <<[st |-> "up", follows |-> 2, contact |-> 2, file |-> 2], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 6, 0>>,now |-> 5,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "gone", g |-> 1], [st |-> "rebinding", g |-> 1], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 2]),
    ([grp |-> <<[st |-> "up", follows |-> 2, contact |-> 2, file |-> 2], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 6, 0>>,now |-> 6,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "gone", g |-> 1], [st |-> "rebinding", g |-> 1], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> FALSE,seq |-> 2]),
    ([grp |-> <<[st |-> "ended", follows |-> 2, contact |-> 2, file |-> 2], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0], [st |-> "none", follows |-> 0, contact |-> 0, file |-> 0]>>,due |-> <<2, 6, 0>>,now |-> 6,wasted |-> FALSE,ask |-> [st |-> "none", to |-> 0],drv |-> <<[st |-> "gone", g |-> 1], [st |-> "rebinding", g |-> 1], [st |-> "none", g |-> 0]>>,done |-> FALSE,early |-> TRUE,seq |-> 2])
    >>
----


=============================================================================

---- CONFIG Takeover_TTrace_1797977144 ----
CONSTANTS
    MaxT = 9
    MaxClaims = 3
    Lease = 2
    Grace = 1
    ShortBound = FALSE
    UnreadStarts = FALSE
    EndsOnLoss = FALSE
    ReapSuperseded = FALSE
    KeepsPosted = FALSE

INVARIANT
    _inv

CHECK_DEADLOCK
    \* CHECK_DEADLOCK off because of PROPERTY or INVARIANT above.
    FALSE

INIT
    _init

NEXT
    _next

CONSTANT
    _TETrace <- _trace

ALIAS
    _expression
=============================================================================
\* Generated on Tue Dec 22 23:05:45 GMT+1 2026