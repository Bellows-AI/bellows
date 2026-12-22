---- MODULE GrantLineage_TTrace_1797976574 ----
EXTENDS Sequences, TLCExt, Toolbox, Naturals, TLC, GrantLineage

_expression ==
    LET GrantLineage_TEExpression == INSTANCE GrantLineage_TEExpression
    IN GrantLineage_TEExpression!expression
----

_trace ==
    LET GrantLineage_TETrace == INSTANCE GrantLineage_TETrace
    IN GrantLineage_TETrace!trace
----

_inv ==
    ~(
        TLCGet("level") = Len(_TETrace)
        /\
        op = (<<"none", "applied", "none">>)
        /\
        sv = (3)
        /\
        left = (FALSE)
        /\
        h = (<<[pc |-> "gone", kind |-> "refresh", tok |-> 1, from |-> 1], [pc |-> "gone", kind |-> "reconsent", tok |-> 2, from |-> 1], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0]>>)
        /\
        claim = ([c |-> 0, lapsed |-> FALSE, rec |-> FALSE])
        /\
        minted = (2)
        /\
        dead = ({1})
        /\
        store = ([tok |-> 2, v |-> 3])
        /\
        n = (2)
        /\
        status = ("revoked")
        /\
        replayed = (FALSE)
    )
----

_init ==
    /\ store = _TETrace[1].store
    /\ sv = _TETrace[1].sv
    /\ minted = _TETrace[1].minted
    /\ claim = _TETrace[1].claim
    /\ left = _TETrace[1].left
    /\ h = _TETrace[1].h
    /\ n = _TETrace[1].n
    /\ op = _TETrace[1].op
    /\ status = _TETrace[1].status
    /\ dead = _TETrace[1].dead
    /\ replayed = _TETrace[1].replayed
----

_next ==
    /\ \E i,j \in DOMAIN _TETrace:
        /\ \/ /\ j = i + 1
              /\ i = TLCGet("level")
        /\ store  = _TETrace[i].store
        /\ store' = _TETrace[j].store
        /\ sv  = _TETrace[i].sv
        /\ sv' = _TETrace[j].sv
        /\ minted  = _TETrace[i].minted
        /\ minted' = _TETrace[j].minted
        /\ claim  = _TETrace[i].claim
        /\ claim' = _TETrace[j].claim
        /\ left  = _TETrace[i].left
        /\ left' = _TETrace[j].left
        /\ h  = _TETrace[i].h
        /\ h' = _TETrace[j].h
        /\ n  = _TETrace[i].n
        /\ n' = _TETrace[j].n
        /\ op  = _TETrace[i].op
        /\ op' = _TETrace[j].op
        /\ status  = _TETrace[i].status
        /\ status' = _TETrace[j].status
        /\ dead  = _TETrace[i].dead
        /\ dead' = _TETrace[j].dead
        /\ replayed  = _TETrace[i].replayed
        /\ replayed' = _TETrace[j].replayed

\* Uncomment the ASSUME below to write the states of the error trace
\* to the given file in Json format. Note that you can pass any tuple
\* to `JsonSerialize`. For example, a sub-sequence of _TETrace.
    \* ASSUME
    \*     LET J == INSTANCE Json
    \*         IN J!JsonSerialize("GrantLineage_TTrace_1797976574.json", _TETrace)

=============================================================================

 Note that you can extract this module `GrantLineage_TEExpression`
  to a dedicated file to reuse `expression` (the module in the 
  dedicated `GrantLineage_TEExpression.tla` file takes precedence 
  over the module `GrantLineage_TEExpression` below).

---- MODULE GrantLineage_TEExpression ----
EXTENDS Sequences, TLCExt, Toolbox, Naturals, TLC, GrantLineage

expression == 
    [
        \* To hide variables of the `GrantLineage` spec from the error trace,
        \* remove the variables below.  The trace will be written in the order
        \* of the fields of this record.
        store |-> store
        ,sv |-> sv
        ,minted |-> minted
        ,claim |-> claim
        ,left |-> left
        ,h |-> h
        ,n |-> n
        ,op |-> op
        ,status |-> status
        ,dead |-> dead
        ,replayed |-> replayed
        
        \* Put additional constant-, state-, and action-level expressions here:
        \* ,_stateNumber |-> _TEPosition
        \* ,_storeUnchanged |-> store = store'
        
        \* Format the `store` variable as Json value.
        \* ,_storeJson |->
        \*     LET J == INSTANCE Json
        \*     IN J!ToJson(store)
        
        \* Lastly, you may build expressions over arbitrary sets of states by
        \* leveraging the _TETrace operator.  For example, this is how to
        \* count the number of times a spec variable changed up to the current
        \* state in the trace.
        \* ,_storeModCount |->
        \*     LET F[s \in DOMAIN _TETrace] ==
        \*         IF s = 1 THEN 0
        \*         ELSE IF _TETrace[s].store # _TETrace[s-1].store
        \*             THEN 1 + F[s-1] ELSE F[s-1]
        \*     IN F[_TEPosition - 1]
    ]

=============================================================================



Parsing and semantic processing can take forever if the trace below is long.
 In this case, it is advised to uncomment the module below to deserialize the
 trace from a generated binary file.

\*
\*---- MODULE GrantLineage_TETrace ----
\*EXTENDS IOUtils, TLC, GrantLineage
\*
\*trace == IODeserialize("GrantLineage_TTrace_1797976574.bin", TRUE)
\*
\*=============================================================================
\*

---- MODULE GrantLineage_TETrace ----
EXTENDS TLC, GrantLineage

trace == 
    <<
    ([op |-> <<"none", "none", "none">>,sv |-> 1,left |-> FALSE,h |-> <<[pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0]>>,claim |-> [c |-> 0, lapsed |-> FALSE, rec |-> FALSE],minted |-> 1,dead |-> {},store |-> [tok |-> 1, v |-> 1],n |-> 0,status |-> "active",replayed |-> FALSE]),
    ([op |-> <<"none", "none", "none">>,sv |-> 1,left |-> FALSE,h |-> <<[pc |-> "claimed", kind |-> "refresh", tok |-> 0, from |-> 1], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0]>>,claim |-> [c |-> 1, lapsed |-> FALSE, rec |-> FALSE],minted |-> 1,dead |-> {},store |-> [tok |-> 1, v |-> 1],n |-> 1,status |-> "active",replayed |-> FALSE]),
    ([op |-> <<"none", "none", "none">>,sv |-> 1,left |-> FALSE,h |-> <<[pc |-> "claimed", kind |-> "refresh", tok |-> 0, from |-> 1], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0]>>,claim |-> [c |-> 1, lapsed |-> TRUE, rec |-> FALSE],minted |-> 1,dead |-> {},store |-> [tok |-> 1, v |-> 1],n |-> 1,status |-> "active",replayed |-> FALSE]),
    ([op |-> <<"none", "none", "none">>,sv |-> 1,left |-> FALSE,h |-> <<[pc |-> "claimed", kind |-> "refresh", tok |-> 0, from |-> 1], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0]>>,claim |-> [c |-> 0, lapsed |-> FALSE, rec |-> FALSE],minted |-> 1,dead |-> {},store |-> [tok |-> 1, v |-> 1],n |-> 1,status |-> "reconnect",replayed |-> FALSE]),
    ([op |-> <<"none", "none", "none">>,sv |-> 1,left |-> FALSE,h |-> <<[pc |-> "claimed", kind |-> "refresh", tok |-> 0, from |-> 1], [pc |-> "claimed", kind |-> "reconsent", tok |-> 0, from |-> 1], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0]>>,claim |-> [c |-> 2, lapsed |-> FALSE, rec |-> FALSE],minted |-> 1,dead |-> {},store |-> [tok |-> 1, v |-> 1],n |-> 2,status |-> "reconnect",replayed |-> FALSE]),
    ([op |-> <<"none", "none", "none">>,sv |-> 1,left |-> FALSE,h |-> <<[pc |-> "read", kind |-> "refresh", tok |-> 1, from |-> 1], [pc |-> "claimed", kind |-> "reconsent", tok |-> 0, from |-> 1], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0]>>,claim |-> [c |-> 2, lapsed |-> FALSE, rec |-> FALSE],minted |-> 1,dead |-> {},store |-> [tok |-> 1, v |-> 1],n |-> 2,status |-> "reconnect",replayed |-> FALSE]),
    ([op |-> <<"none", "none", "none">>,sv |-> 1,left |-> FALSE,h |-> <<[pc |-> "refused", kind |-> "refresh", tok |-> 1, from |-> 1], [pc |-> "claimed", kind |-> "reconsent", tok |-> 0, from |-> 1], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0]>>,claim |-> [c |-> 2, lapsed |-> FALSE, rec |-> FALSE],minted |-> 1,dead |-> {1},store |-> [tok |-> 1, v |-> 1],n |-> 2,status |-> "reconnect",replayed |-> FALSE]),
    ([op |-> <<"none", "none", "none">>,sv |-> 1,left |-> FALSE,h |-> <<[pc |-> "refused", kind |-> "refresh", tok |-> 1, from |-> 1], [pc |-> "exchanged", kind |-> "reconsent", tok |-> 2, from |-> 1], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0]>>,claim |-> [c |-> 2, lapsed |-> FALSE, rec |-> FALSE],minted |-> 2,dead |-> {1},store |-> [tok |-> 1, v |-> 1],n |-> 2,status |-> "reconnect",replayed |-> FALSE]),
    ([op |-> <<"none", "none", "none">>,sv |-> 1,left |-> FALSE,h |-> <<[pc |-> "refused", kind |-> "refresh", tok |-> 1, from |-> 1], [pc |-> "recorded", kind |-> "reconsent", tok |-> 2, from |-> 1], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0]>>,claim |-> [c |-> 2, lapsed |-> FALSE, rec |-> TRUE],minted |-> 2,dead |-> {1},store |-> [tok |-> 1, v |-> 1],n |-> 2,status |-> "reconnect",replayed |-> FALSE]),
    ([op |-> <<"none", "none", "none">>,sv |-> 1,left |-> FALSE,h |-> <<[pc |-> "gone", kind |-> "refresh", tok |-> 1, from |-> 1], [pc |-> "recorded", kind |-> "reconsent", tok |-> 2, from |-> 1], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0]>>,claim |-> [c |-> 2, lapsed |-> FALSE, rec |-> TRUE],minted |-> 2,dead |-> {1},store |-> [tok |-> 1, v |-> 1],n |-> 2,status |-> "revoked",replayed |-> FALSE]),
    ([op |-> <<"none", "applied", "none">>,sv |-> 1,left |-> FALSE,h |-> <<[pc |-> "gone", kind |-> "refresh", tok |-> 1, from |-> 1], [pc |-> "stored", kind |-> "reconsent", tok |-> 2, from |-> 1], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0]>>,claim |-> [c |-> 2, lapsed |-> FALSE, rec |-> TRUE],minted |-> 2,dead |-> {1},store |-> [tok |-> 2, v |-> 3],n |-> 2,status |-> "revoked",replayed |-> FALSE]),
    ([op |-> <<"none", "applied", "none">>,sv |-> 3,left |-> FALSE,h |-> <<[pc |-> "gone", kind |-> "refresh", tok |-> 1, from |-> 1], [pc |-> "gone", kind |-> "reconsent", tok |-> 2, from |-> 1], [pc |-> "gone", kind |-> "refresh", tok |-> 0, from |-> 0]>>,claim |-> [c |-> 0, lapsed |-> FALSE, rec |-> FALSE],minted |-> 2,dead |-> {1},store |-> [tok |-> 2, v |-> 3],n |-> 2,status |-> "revoked",replayed |-> FALSE])
    >>
----


=============================================================================

---- CONFIG GrantLineage_TTrace_1797976574 ----
CONSTANTS
    MaxClaims = 3
    MaxTok = 4
    DropKeepsActive = FALSE
    StaleRevoke = TRUE
    AmbiguousRelease = FALSE
    RetakeRefresh = FALSE
    NoFence = FALSE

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
\* Generated on Tue Dec 22 22:56:15 GMT+1 2026