/** The interrupt route's body validation, split out of `job-handlers-worker.ts` for its line budget. */

/** The longest interruption reason the board records: one driver sentence. */
const INTERRUPTION_REASON_MAX = 500;

/**
 * The flags only a release carries: a start the runner refused is a released attempt's outcome (an
 * adoption has a runner), and a claim that waits on a leftover still terminating, on a
 * connection the task asked for or on its suspended organization is a release outside the budget.
 * `daemonLoss` (a docker class's dockerd lost under a failed gate) rides beside `nodeLoss`; the
 * store bounds a run of them.
 */
const RELEASE_FLAGS = [
    'refused',
    'blocked',
    'deferred',
    'requirement',
    'nodeLoss',
    'daemonLoss',
    'orgSuspended',
] as const;

/** The release flags a body sets: only the ones it sent `true`. */
type ReleaseFlags = Partial<Record<(typeof RELEASE_FLAGS)[number], true>>;

function releaseFlagsOf(raw: Record<string, unknown>, release: boolean): ReleaseFlags | string {
    const flags: ReleaseFlags = {};
    for (const name of RELEASE_FLAGS) {
        if (raw[name] !== undefined && typeof raw[name] !== 'boolean') return `${name} must be a boolean`;
        if (raw[name] === true && !release) return `${name} applies to a release`;
        if (raw[name] === true) flags[name] = true;
    }
    return flags;
}

type ProviderRefusalField = 'providerKeyRejected' | 'providerBudgetExhausted';

/** `<field>: { message }`: the run's provider refusal (a rejected key, a used-up budget), a release's flag; the message is sanitized when stored. */
function providerRefusalOf(
    field: ProviderRefusalField,
    raw: unknown,
    release: boolean
): { message: string } | null | string {
    if (raw === undefined || raw === null) return null;
    if (!release) return `${field} applies to a release`;
    const message = (raw as { message?: unknown }).message;
    if (typeof raw !== 'object' || typeof message !== 'string' || message.length > INTERRUPTION_REASON_MAX) {
        return `${field} must be { message } with a message of at most ${INTERRUPTION_REASON_MAX} characters`;
    }
    return { message };
}

/** Both provider-refusal fields, at most one of them sent; the refusal message for the first bad one. */
function providerRefusalsOf(
    raw: Record<string, unknown>,
    release: boolean
): { rejected: { message: string } | null; exhausted: { message: string } | null } | string {
    const rejected = providerRefusalOf('providerKeyRejected', raw.providerKeyRejected, release);
    if (typeof rejected === 'string') return rejected;
    const exhausted = providerRefusalOf('providerBudgetExhausted', raw.providerBudgetExhausted, release);
    if (typeof exhausted === 'string') return exhausted;
    if (rejected && exhausted) return 'providerKeyRejected and providerBudgetExhausted are exclusive';
    return { rejected, exhausted };
}

/** The interruption body's fields, or the refusal message for the first bad one. */
export function interruptionOf(raw: Record<string, unknown>):
    | ({
          reason: string;
          release: boolean;
          claimSeq: number | null;
          providerKeyRejected?: { message: string };
          providerBudgetExhausted?: { message: string };
      } & ReleaseFlags)
    | string {
    const { reason, release, claimSeq } = raw;
    if (typeof reason !== 'string' || !reason.trim() || reason.length > INTERRUPTION_REASON_MAX) {
        return `reason must be a non-empty string of at most ${INTERRUPTION_REASON_MAX} characters`;
    }
    if (typeof release !== 'boolean') return 'release must be a boolean';
    if (claimSeq !== undefined && claimSeq !== null && (!Number.isSafeInteger(claimSeq) || (claimSeq as number) < 1)) {
        return 'claimSeq must be a positive integer';
    }
    // An adoption records the earlier claim it adopted, never the adopter's own.
    if (!release && (claimSeq === undefined || claimSeq === null))
        return 'an adoption (release false) names its claimSeq';
    const flagged = releaseFlagsOf(raw, release);
    if (typeof flagged === 'string') return flagged;
    const refusals = providerRefusalsOf(raw, release);
    if (typeof refusals === 'string') return refusals;
    const { rejected, exhausted } = refusals;
    return {
        reason,
        release,
        claimSeq: (claimSeq as number | null | undefined) ?? null,
        ...flagged,
        ...(rejected ? { providerKeyRejected: rejected } : {}),
        ...(exhausted ? { providerBudgetExhausted: exhausted } : {}),
    };
}
