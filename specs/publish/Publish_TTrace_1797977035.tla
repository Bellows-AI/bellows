---- MODULE Publish_TTrace_1797977035 ----
EXTENDS Publish_TEConstants, Sequences, TLCExt, Toolbox, Naturals, TLC, Publish

_expression ==
    LET Publish_TEExpression == INSTANCE Publish_TEExpression
    IN Publish_TEExpression!expression
----

_trace ==
    LET Publish_TETrace == INSTANCE Publish_TETrace
    IN Publish_TETrace!trace
----

_inv ==
    ~(
        TLCGet("level") = Len(_TETrace)
        /\
        head = ((a :> {2} @@ b :> {}))
        /\
        discarded = (FALSE)
        /\
        remote = ({1})
        /\
        recorded = ((a :> {2} @@ b :> {}))
        /\
        track = ((a :> {} @@ b :> {}))
        /\
        seen = ((a :> {2} @@ b :> {}))
        /\
        n = (2)
        /\
        push = ((a :> [st |-> "idle", h |-> {}] @@ b :> [st |-> "idle", h |-> {}]))
        /\
        landed = ({{}, {1}})
    )
----

_init ==
    /\ seen = _TETrace[1].seen
    /\ remote = _TETrace[1].remote
    /\ recorded = _TETrace[1].recorded
    /\ discarded = _TETrace[1].discarded
    /\ track = _TETrace[1].track
    /\ n = _TETrace[1].n
    /\ landed = _TETrace[1].landed
    /\ head = _TETrace[1].head
    /\ push = _TETrace[1].push
----

_next ==
    /\ \E i,j \in DOMAIN _TETrace:
        /\ \/ /\ j = i + 1
              /\ i = TLCGet("level")
        /\ seen  = _TETrace[i].seen
        /\ seen' = _TETrace[j].seen
        /\ remote  = _TETrace[i].remote
        /\ remote' = _TETrace[j].remote
        /\ recorded  = _TETrace[i].recorded
        /\ recorded' = _TETrace[j].recorded
        /\ discarded  = _TETrace[i].discarded
        /\ discarded' = _TETrace[j].discarded
        /\ track  = _TETrace[i].track
        /\ track' = _TETrace[j].track
        /\ n  = _TETrace[i].n
        /\ n' = _TETrace[j].n
        /\ landed  = _TETrace[i].landed
        /\ landed' = _TETrace[j].landed
        /\ head  = _TETrace[i].head
        /\ head' = _TETrace[j].head
        /\ push  = _TETrace[i].push
        /\ push' = _TETrace[j].push

\* Uncomment the ASSUME below to write the states of the error trace
\* to the given file in Json format. Note that you can pass any tuple
\* to `JsonSerialize`. For example, a sub-sequence of _TETrace.
    \* ASSUME
    \*     LET J == INSTANCE Json
    \*         IN J!JsonSerialize("Publish_TTrace_1797977035.json", _TETrace)

=============================================================================

 Note that you can extract this module `Publish_TEExpression`
  to a dedicated file to reuse `expression` (the module in the 
  dedicated `Publish_TEExpression.tla` file takes precedence 
  over the module `Publish_TEExpression` below).

---- MODULE Publish_TEExpression ----
EXTENDS Publish_TEConstants, Sequences, TLCExt, Toolbox, Naturals, TLC, Publish

expression == 
    [
        \* To hide variables of the `Publish` spec from the error trace,
        \* remove the variables below.  The trace will be written in the order
        \* of the fields of this record.
        seen |-> seen
        ,remote |-> remote
        ,recorded |-> recorded
        ,discarded |-> discarded
        ,track |-> track
        ,n |-> n
        ,landed |-> landed
        ,head |-> head
        ,push |-> push
        
        \* Put additional constant-, state-, and action-level expressions here:
        \* ,_stateNumber |-> _TEPosition
        \* ,_seenUnchanged |-> seen = seen'
        
        \* Format the `seen` variable as Json value.
        \* ,_seenJson |->
        \*     LET J == INSTANCE Json
        \*     IN J!ToJson(seen)
        
        \* Lastly, you may build expressions over arbitrary sets of states by
        \* leveraging the _TETrace operator.  For example, this is how to
        \* count the number of times a spec variable changed up to the current
        \* state in the trace.
        \* ,_seenModCount |->
        \*     LET F[s \in DOMAIN _TETrace] ==
        \*         IF s = 1 THEN 0
        \*         ELSE IF _TETrace[s].seen # _TETrace[s-1].seen
        \*             THEN 1 + F[s-1] ELSE F[s-1]
        \*     IN F[_TEPosition - 1]
    ]

=============================================================================



Parsing and semantic processing can take forever if the trace below is long.
 In this case, it is advised to uncomment the module below to deserialize the
 trace from a generated binary file.

\*
\*---- MODULE Publish_TETrace ----
\*EXTENDS Publish_TEConstants, IOUtils, TLC, Publish
\*
\*trace == IODeserialize("Publish_TTrace_1797977035.bin", TRUE)
\*
\*=============================================================================
\*

---- MODULE Publish_TETrace ----
EXTENDS Publish_TEConstants, TLC, Publish

trace == 
    <<
    ([head |-> (a :> {} @@ b :> {}),discarded |-> FALSE,remote |-> {},recorded |-> (a :> {} @@ b :> {}),track |-> (a :> {} @@ b :> {}),seen |-> (a :> {} @@ b :> {}),n |-> 0,push |-> (a :> [st |-> "idle", h |-> {}] @@ b :> [st |-> "idle", h |-> {}]),landed |-> {{}}]),
    ([head |-> (a :> {} @@ b :> {}),discarded |-> FALSE,remote |-> {1},recorded |-> (a :> {} @@ b :> {}),track |-> (a :> {} @@ b :> {}),seen |-> (a :> {} @@ b :> {}),n |-> 1,push |-> (a :> [st |-> "idle", h |-> {}] @@ b :> [st |-> "idle", h |-> {}]),landed |-> {{}, {1}}]),
    ([head |-> (a :> {2} @@ b :> {}),discarded |-> FALSE,remote |-> {1},recorded |-> (a :> {} @@ b :> {}),track |-> (a :> {} @@ b :> {}),seen |-> (a :> {2} @@ b :> {}),n |-> 2,push |-> (a :> [st |-> "idle", h |-> {}] @@ b :> [st |-> "idle", h |-> {}]),landed |-> {{}, {1}}]),
    ([head |-> (a :> {2} @@ b :> {}),discarded |-> FALSE,remote |-> {1},recorded |-> (a :> {} @@ b :> {}),track |-> (a :> {} @@ b :> {}),seen |-> (a :> {2} @@ b :> {}),n |-> 2,push |-> (a :> [st |-> "unsure", h |-> {2}] @@ b :> [st |-> "idle", h |-> {}]),landed |-> {{}, {1}}]),
    ([head |-> (a :> {2} @@ b :> {}),discarded |-> FALSE,remote |-> {1},recorded |-> (a :> {2} @@ b :> {}),track |-> (a :> {} @@ b :> {}),seen |-> (a :> {2} @@ b :> {}),n |-> 2,push |-> (a :> [st |-> "idle", h |-> {}] @@ b :> [st |-> "idle", h |-> {}]),landed |-> {{}, {1}}])
    >>
----


=============================================================================

---- MODULE Publish_TEConstants ----
EXTENDS Publish

CONSTANTS a, b

=============================================================================

---- CONFIG Publish_TTrace_1797977035 ----
CONSTANTS
    Checkouts = { a , b }
    MaxCommits = 3
    BareLease = FALSE
    UnreadLands = TRUE
    a = a
    b = b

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
\* Generated on Tue Dec 22 23:03:56 GMT+1 2026