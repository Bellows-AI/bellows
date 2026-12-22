---- MODULE TaskVolume_TTrace_1797976222 ----
EXTENDS Sequences, TLCExt, Toolbox, TaskVolume, Naturals, TLC

_expression ==
    LET TaskVolume_TEExpression == INSTANCE TaskVolume_TEExpression
    IN TaskVolume_TEExpression!expression
----

_trace ==
    LET TaskVolume_TETrace == INSTANCE TaskVolume_TETrace
    IN TaskVolume_TETrace!trace
----

_inv ==
    ~(
        TLCGet("level") = Len(_TETrace)
        /\
        head = ("running")
        /\
        vol = (<<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "live", v |-> 0, uid |-> 4, touch |-> 4, by |-> 4], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>)
        /\
        ver = (1)
        /\
        reap = ([pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0])
        /\
        ck = ([v |-> 0, s |-> 1])
        /\
        run = ([st |-> "ready", g |-> 2])
        /\
        age = (0)
        /\
        seq = (4)
    )
----

_init ==
    /\ run = _TETrace[1].run
    /\ vol = _TETrace[1].vol
    /\ age = _TETrace[1].age
    /\ reap = _TETrace[1].reap
    /\ seq = _TETrace[1].seq
    /\ ck = _TETrace[1].ck
    /\ ver = _TETrace[1].ver
    /\ head = _TETrace[1].head
----

_next ==
    /\ \E i,j \in DOMAIN _TETrace:
        /\ \/ /\ j = i + 1
              /\ i = TLCGet("level")
        /\ run  = _TETrace[i].run
        /\ run' = _TETrace[j].run
        /\ vol  = _TETrace[i].vol
        /\ vol' = _TETrace[j].vol
        /\ age  = _TETrace[i].age
        /\ age' = _TETrace[j].age
        /\ reap  = _TETrace[i].reap
        /\ reap' = _TETrace[j].reap
        /\ seq  = _TETrace[i].seq
        /\ seq' = _TETrace[j].seq
        /\ ck  = _TETrace[i].ck
        /\ ck' = _TETrace[j].ck
        /\ ver  = _TETrace[i].ver
        /\ ver' = _TETrace[j].ver
        /\ head  = _TETrace[i].head
        /\ head' = _TETrace[j].head

\* Uncomment the ASSUME below to write the states of the error trace
\* to the given file in Json format. Note that you can pass any tuple
\* to `JsonSerialize`. For example, a sub-sequence of _TETrace.
    \* ASSUME
    \*     LET J == INSTANCE Json
    \*         IN J!JsonSerialize("TaskVolume_TTrace_1797976222.json", _TETrace)

=============================================================================

 Note that you can extract this module `TaskVolume_TEExpression`
  to a dedicated file to reuse `expression` (the module in the 
  dedicated `TaskVolume_TEExpression.tla` file takes precedence 
  over the module `TaskVolume_TEExpression` below).

---- MODULE TaskVolume_TEExpression ----
EXTENDS Sequences, TLCExt, Toolbox, TaskVolume, Naturals, TLC

expression == 
    [
        \* To hide variables of the `TaskVolume` spec from the error trace,
        \* remove the variables below.  The trace will be written in the order
        \* of the fields of this record.
        run |-> run
        ,vol |-> vol
        ,age |-> age
        ,reap |-> reap
        ,seq |-> seq
        ,ck |-> ck
        ,ver |-> ver
        ,head |-> head
        
        \* Put additional constant-, state-, and action-level expressions here:
        \* ,_stateNumber |-> _TEPosition
        \* ,_runUnchanged |-> run = run'
        
        \* Format the `run` variable as Json value.
        \* ,_runJson |->
        \*     LET J == INSTANCE Json
        \*     IN J!ToJson(run)
        
        \* Lastly, you may build expressions over arbitrary sets of states by
        \* leveraging the _TETrace operator.  For example, this is how to
        \* count the number of times a spec variable changed up to the current
        \* state in the trace.
        \* ,_runModCount |->
        \*     LET F[s \in DOMAIN _TETrace] ==
        \*         IF s = 1 THEN 0
        \*         ELSE IF _TETrace[s].run # _TETrace[s-1].run
        \*             THEN 1 + F[s-1] ELSE F[s-1]
        \*     IN F[_TEPosition - 1]
    ]

=============================================================================



Parsing and semantic processing can take forever if the trace below is long.
 In this case, it is advised to uncomment the module below to deserialize the
 trace from a generated binary file.

\*
\*---- MODULE TaskVolume_TETrace ----
\*EXTENDS IOUtils, TaskVolume, TLC
\*
\*trace == IODeserialize("TaskVolume_TTrace_1797976222.bin", TRUE)
\*
\*=============================================================================
\*

---- MODULE TaskVolume_TETrace ----
EXTENDS TaskVolume, TLC

trace == 
    <<
    ([head |-> "queued",vol |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 0,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 0],run |-> [st |-> "none", g |-> 0],age |-> 0,seq |-> 0]),
    ([head |-> "running",vol |-> <<[st |-> "live", v |-> 0, uid |-> 1, touch |-> 1, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 0,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 0],run |-> [st |-> "planned", g |-> 1],age |-> 0,seq |-> 1]),
    ([head |-> "running",vol |-> <<[st |-> "live", v |-> 0, uid |-> 1, touch |-> 1, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 0,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 0],run |-> [st |-> "up", g |-> 1],age |-> 0,seq |-> 1]),
    ([head |-> "running",vol |-> <<[st |-> "live", v |-> 0, uid |-> 1, touch |-> 1, by |-> 1], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 0,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 0],run |-> [st |-> "ready", g |-> 1],age |-> 0,seq |-> 1]),
    ([head |-> "terminal",vol |-> <<[st |-> "live", v |-> 0, uid |-> 1, touch |-> 1, by |-> 1], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 0,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 1],run |-> [st |-> "none", g |-> 0],age |-> 0,seq |-> 1]),
    ([head |-> "queued",vol |-> <<[st |-> "live", v |-> 0, uid |-> 1, touch |-> 1, by |-> 1], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 0,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 1],run |-> [st |-> "none", g |-> 0],age |-> 0,seq |-> 1]),
    ([head |-> "running",vol |-> <<[st |-> "live", v |-> 0, uid |-> 1, touch |-> 2, by |-> 1], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 0,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 1],run |-> [st |-> "planned", g |-> 1],age |-> 0,seq |-> 2]),
    ([head |-> "running",vol |-> <<[st |-> "live", v |-> 0, uid |-> 1, touch |-> 2, by |-> 1], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 0,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 1],run |-> [st |-> "up", g |-> 1],age |-> 0,seq |-> 2]),
    ([head |-> "running",vol |-> <<[st |-> "live", v |-> 0, uid |-> 1, touch |-> 2, by |-> 2], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 0,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 1],run |-> [st |-> "ready", g |-> 1],age |-> 0,seq |-> 2]),
    ([head |-> "running",vol |-> <<[st |-> "live", v |-> 1, uid |-> 1, touch |-> 2, by |-> 2], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 1,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 1],run |-> [st |-> "ready", g |-> 1],age |-> 0,seq |-> 2]),
    ([head |-> "running",vol |-> <<[st |-> "live", v |-> 1, uid |-> 1, touch |-> 2, by |-> 2], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 1,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 1],run |-> [st |-> "none", g |-> 0],age |-> 0,seq |-> 2]),
    ([head |-> "running",vol |-> <<[st |-> "live", v |-> 1, uid |-> 1, touch |-> 3, by |-> 2], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 1,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 1],run |-> [st |-> "planned", g |-> 1],age |-> 0,seq |-> 3]),
    ([head |-> "running",vol |-> <<[st |-> "unschedulable", v |-> 1, uid |-> 1, touch |-> 3, by |-> 2], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 1,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 1],run |-> [st |-> "none", g |-> 0],age |-> 0,seq |-> 3]),
    ([head |-> "running",vol |-> <<[st |-> "unschedulable", v |-> 1, uid |-> 1, touch |-> 3, by |-> 2], [st |-> "live", v |-> 0, uid |-> 4, touch |-> 4, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 1,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 1],run |-> [st |-> "planned", g |-> 2],age |-> 0,seq |-> 4]),
    ([head |-> "running",vol |-> <<[st |-> "unschedulable", v |-> 1, uid |-> 1, touch |-> 3, by |-> 2], [st |-> "live", v |-> 0, uid |-> 4, touch |-> 4, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 1,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 1],run |-> [st |-> "up", g |-> 2],age |-> 0,seq |-> 4]),
    ([head |-> "running",vol |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "live", v |-> 0, uid |-> 4, touch |-> 4, by |-> 4], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>,ver |-> 1,reap |-> [pc |-> "idle", snap |-> <<[st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0], [st |-> "none", v |-> 0, uid |-> 0, touch |-> 0, by |-> 0]>>, forgive |-> 0],ck |-> [v |-> 0, s |-> 1],run |-> [st |-> "ready", g |-> 2],age |-> 0,seq |-> 4])
    >>
----


=============================================================================

---- CONFIG TaskVolume_TTrace_1797976222 ----
CONSTANTS
    MaxClaims = 5
    MaxVer = 3
    MaxGen = 3
    LateDelete = FALSE
    StaleRestore = TRUE
    TtlIgnoresWhole = FALSE
    AnyCheckpoint = FALSE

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
\* Generated on Tue Dec 22 22:50:22 GMT+1 2026