/** One interrupted attempt, as `Board.interrupt` reports it. Split out of `board.ts` for its line budget. */
export interface Interruption {
    reason: string;
    release: boolean;
    claimSeq?: number;
    /** The runner never started: the released claim's launch is `refused`, not merely unproven. */
    refused?: boolean;
    /** A claim held back by a leftover that will not go away: released outside the interruption budget, its retry deferred. */
    blocked?: boolean;
    /** A read-only run whose commit nobody answered for: its retry deferred like `blocked`, inside the interruption budget. */
    deferred?: boolean;
    /**
     * The agent's helper asked for a connection the task lacks: released outside the interruption
     * budget with no retry deferral, and held by the board's claim gate until the requirement closes.
     */
    requirement?: boolean;
    /**
     * The platform took the attempt away (a drained driver, an evicted runner): released outside the
     * poison interruption budget, counted against the board's far looser node-loss bound.
     */
    nodeLoss?: boolean;
    /**
     * A docker class's dockerd lost under a failed gate, sent beside `nodeLoss`: the board refunds two in a
     * row and records the third consecutive one on as an ordinary interruption that spends an attempt.
     */
    daemonLoss?: boolean;
    /**
     * The task's organization is suspended (the heartbeat's `release`): released outside every budget, never a node
     * loss, and held by the board's claim until the organization is reactivated.
     */
    orgSuspended?: boolean;
    /**
     * The run ended on the provider's auth refusal of its key (docs/jobs.md): the board marks the connection its
     * executor selects as key-rejected with this message and holds the task queued, spending no attempt. Sent only on
     * explicit 401/403 evidence, never for a timeout or a 5xx.
     */
    providerKeyRejected?: { message: string };
    /**
     * The run ended on the provider's refusal for spend (docs/jobs.md): the board marks the connection its executor
     * selects as out of budget with this message and holds the task queued, spending no attempt.
     */
    providerBudgetExhausted?: { message: string };
}
