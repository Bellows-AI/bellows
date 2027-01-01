import type { BoardJob } from './board.js';
import type { ServiceSpec } from '../services/services.js';
import { connectionOutcomesOf } from './board-connection.js';
import { skillHiddenFields, skillPinFields } from './board-skills.js';
import { isExecutorType } from '../executors.js';

/** The claim off the wire: every optional field read defensively, defaulted or dropped (reviewer profiles, the plan, the skill pin). */

/** A claim text field read defensively: the string the board sent, else null. */
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** The claim's `turnContext` when it is a non-empty string, else absent. */
const knownTurnContext = (value: unknown): Pick<BoardJob, 'turnContext'> =>
    typeof value === 'string' && value.length > 0 ? { turnContext: value } : {};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** One stored gate verdict of the claim's `lastGateReports`, as far as `factory-gate --last` relies on it. */
const isLastGateReport = (value: unknown): boolean =>
    isRecord(value) &&
    typeof value.name === 'string' &&
    (value.status === 'passed' || value.status === 'failed') &&
    (value.exitCode === null || typeof value.exitCode === 'number') &&
    (value.output === null || typeof value.output === 'string') &&
    (value.executionId === undefined || typeof value.executionId === 'string');

/** A service entry of the claim's plan, as far as the driver's argv and pod specs rely on it. */
const isServiceSpec = (value: unknown): value is ServiceSpec =>
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.image === 'string' &&
    Array.isArray(value.environment) &&
    value.environment.every(
        (entry) => isRecord(entry) && typeof entry.key === 'string' && typeof entry.value === 'string'
    ) &&
    (value.tmpfs === undefined ||
        (Array.isArray(value.tmpfs) &&
            value.tmpfs.every(
                (mount) => isRecord(mount) && typeof mount.path === 'string' && typeof mount.size === 'string'
            )));

/**
 * The claim's resolved services, read defensively. A malformed list is the board breaking its own
 * contract, never something to start a container from: it refuses the plan like any other.
 */
const servicePlanOf = (value: unknown): Pick<BoardJob, 'services'> & { refusal: string | null } => {
    if (value === undefined || value === null) return { refusal: null };
    if (!Array.isArray(value) || !value.every(isServiceSpec)) {
        return { refusal: 'The board delivered a malformed service list in the execution plan.' };
    }
    return { refusal: null, services: value };
};

type Check = (value: unknown) => boolean;
const isString: Check = (value) => typeof value === 'string';
const isNumber: Check = (value) => typeof value === 'number' && Number.isFinite(value);
const isBoolean: Check = (value) => typeof value === 'boolean';
const orNull =
    (check: Check): Check =>
    (value) =>
        value === null || check(value);
const isStringMap: Check = (value) => isRecord(value) && !Array.isArray(value) && Object.values(value).every(isString);

/** The fields every claim carries: a claim missing or mistyping one is not something to run. */
const REQUIRED: Record<string, Check> = {
    id: isString,
    command: isString,
    attempts: isNumber,
    claimSeq: isNumber,
    leaseToken: isString,
    ingestToken: isString,
    leaseExpiresAt: isString,
};

/** The fields the driver reads when they are present; a present field of the wrong type is the board breaking its contract. */
const TYPED: Record<string, Check> = {
    maxAttempts: isNumber,
    lastAttempt: isBoolean,
    runStartedAt: orNull(isString),
    ownSession: isBoolean,
    continuesInterrupted: isBoolean,
    followUp: isBoolean,
    rootCommand: isString,
    resumeSessionId: orNull(isString),
    userId: orNull(isString),
    workspacePath: orNull(isString),
    rootJobId: orNull(isString),
    baseBranch: orNull(isString),
    repo: orNull(isString),
    runnerClass: orNull(isString),
    gatewayToken: isString,
    replayStartRevision: isString,
    // An unknown access is never taken for `write`.
    access: (value) => value === 'write' || value === 'read',
    env: isStringMap,
    gitIdentity: (value) => isRecord(value) && isString(value.name) && isString(value.email),
    gateEnv: isStringMap,
    supervisorEnv: isStringMap,
    planRevision: isString,
    groupLease: isString,
    claimHolder: isString,
    taskGeneration: isNumber,
    agent: (value) => value === false,
    publish: isBoolean,
    boardTools: isBoolean,
    lastGateReports: (value) => Array.isArray(value) && value.every(isLastGateReport),
    gates: orNull((value) => isRecord(value) && isString(value.image) && Array.isArray(value.gates)),
};

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * The fields whose meaning depends on the access. A read-only claim always says its start commit, null while none is
 * recorded, and never publishes; on any other claim an absent start commit says the same and null is malformed.
 */
function malformedByAccess(raw: Record<string, unknown>): string[] {
    const { access, startRevision, publish } = raw;
    if (access !== 'read') return startRevision === undefined || isString(startRevision) ? [] : ['startRevision'];
    const pinned = startRevision === null || (typeof startRevision === 'string' && FULL_SHA.test(startRevision));
    return [...(pinned ? [] : ['startRevision']), ...(publish === false ? [] : ['publish'])];
}

/** The claim's access, a field of `BoardJob`: `read` is a run that holds nothing that can write outside its checkout. Absent is `write`. */
export interface ClaimAccess {
    access?: 'write' | 'read';
    /** Whether the run is given the board's MCP tools, as the board decided; absent from an older board (`boardToolsOf`). */
    boardTools?: boolean;
}

/**
 * The claim's source volume, fields of `BoardJob`: the thread whose volume a subtask reads at `/source`. Absent is a
 * run that is no subtask. A field that is present and not an object with a non-empty string `rootJobId` is no source and says so
 * (`sourceVolumeFault`): the run is handed back, never started without it.
 */
export interface ClaimSource {
    /**
     * `recorded` is the identity the board holds for the source, null while it holds none: the wire's own, compared with
     * `identity` after the first resolve (`confirmSourceIdentity`). `volume` and `identity` are the driver's own: the name
     * and identity the source's volume was resolved to, never read off the wire; so is `beside`, whether a live pod of the
     * source's thread was confirmed (kubernetes: the subtask stands beside it).
     */
    sourceVolume?: {
        rootJobId: string;
        /** The source thread's repository, null when it has none (a coordinator's): the wire's own, never guessed. */
        repo: string | null;
        recorded?: string | null;
        volume?: string;
        identity?: string;
        stale?: number[];
        beside?: boolean;
    };
    sourceVolumeFault?: true;
    /**
     * The run that asked for this subtask, when the claim uses that run's slot (212). Present only as the board's non-empty
     * string: anything else is absent, and an absent one counts in the driver's own slots, the side that never over-commits.
     */
    askerSlotOf?: string;
}

/** The claim's source, or its fault: `null` is present and malformed, like every other wrong shape. */
function sourceVolumeOf(value: unknown): ClaimSource {
    if (value === undefined) return {};
    const wire = isRecord(value) && !Array.isArray(value) ? value : {};
    const { rootJobId: root, identity, repo } = wire;
    // Whether it is a uuid is the first setup step's to say (`sourceVolumeStep`): this file loads none of the task volume's code.
    // A missing `identity` is malformed; null says the board holds none.
    const named = typeof root === 'string' && root !== '';
    const recorded = identity === null || (typeof identity === 'string' && identity !== '');
    // Likewise `repo`: null says the source has none, so a missing or empty one is malformed, never "none".
    const repoKnown = repo === null || (typeof repo === 'string' && repo !== '');
    return named && recorded && repoKnown
        ? { sourceVolume: { rootJobId: root.toLowerCase(), repo, recorded: identity } }
        : { sourceVolumeFault: true };
}

/** A claim read off the wire: the job, or the names of the fields that make it malformed. */
export type ParsedClaim = { claim: BoardJob } | { malformed: string[] };

/**
 * Validates the claim's relied-on fields at the boundary. A malformed claim is
 * inconclusive, never a verdict: the caller logs it and leaves the job to its lease.
 */
export function parseClaim(raw: unknown): ParsedClaim {
    if (!isRecord(raw) || Array.isArray(raw)) return { malformed: ['claim'] };
    const malformed = [
        ...Object.entries(REQUIRED).filter(([name, check]) => !check(raw[name])),
        ...Object.entries(TYPED).filter(([name, check]) => raw[name] !== undefined && !check(raw[name])),
    ].map(([name]) => name);
    if (!malformed.includes('access')) malformed.push(...malformedByAccess(raw));
    return malformed.length > 0 ? { malformed } : { claim: claimOf(raw as Partial<BoardJob>) };
}

/** A claim off the wire, read into the shape the loop works with: every optional field defaulted or dropped. */
export function claimOf(
    wire: Omit<Partial<BoardJob>, 'startRevision' | 'sourceVolume' | 'sourceVolumeFault' | 'askerSlotOf'> & {
        startRevision?: string | null;
        sourceVolume?: unknown;
        askerSlotOf?: unknown;
    }
): BoardJob {
    // Destructured out rather than left in the base spread: an invalid (non-array) value
    // must not survive under exactOptionalPropertyTypes, which refuses assigning
    // `undefined` to this optional property directly — the conditional spread below is
    // the only way to represent "absent".
    const {
        // Never read from a claim: `agent: false` is the driver's own mark of a supervisor-only group.
        agent: _agent,
        turnContext,
        services,
        reviewerProfiles,
        connectionOutcomes,
        skillPin,
        skillHidden,
        orgKey,
        finishRounds,
        startRevision,
        sourceVolume,
        askerSlotOf,
        ...claimed
    } = wire;
    const plan = servicePlanOf(services);
    return {
        ...(claimed as BoardJob),
        ...skillPinFields(skillPin),
        ...skillHiddenFields(skillHidden),
        ...(plan.services ? { services: plan.services } : {}),
        ...reviewerProfilesOf(reviewerProfiles),
        ...connectionOutcomesOf(connectionOutcomes),
        ...knownTurnContext(turnContext),
        ...(typeof orgKey === 'string' && orgKey.length > 0 ? { orgKey } : {}),
        // Null, which only a read-only claim may say, is no recorded commit.
        ...startRevisionOf(startRevision),
        ...sourceVolumeOf(sourceVolume),
        ...askerSlotFields(askerSlotOf),
        // The round cap: a non-negative integer or absent (unknown), never defaulted to 0.
        ...(typeof finishRounds === 'number' && Number.isSafeInteger(finishRounds) && finishRounds >= 0
            ? { finishRounds }
            : {}),
        masterPrompt: textOrNull(claimed.masterPrompt),
        resumeSessionId: claimed.resumeSessionId ?? null,
        followUp: claimed.followUp ?? false,
        userId: claimed.userId ?? null,
        workspacePath: claimed.workspacePath ?? null,
        rootJobId: claimed.rootJobId ?? null,
        executorType: isExecutorType(claimed.executorType) ? claimed.executorType : null,
        executorRefusal: textOrNull(claimed.executorRefusal),
        providerKeyFromConnection: claimed.providerKeyFromConnection === true,
        runnerClass: claimed.runnerClass ?? null,
        skillRefusal: textOrNull(claimed.skillRefusal),
        planRefusal: plan.refusal ?? textOrNull(claimed.planRefusal),
        env: claimed.env ?? {},
    };
}

const askerSlotFields = (value: unknown): { askerSlotOf?: string } =>
    typeof value === 'string' && value !== '' ? { askerSlotOf: value } : {};

const startRevisionOf = (value: unknown): { startRevision?: string } =>
    typeof value === 'string' ? { startRevision: value } : {};

/** The claim's reviewer profile names, or nothing: an empty or malformed list reads as no reviewer. */
function reviewerProfilesOf(value: unknown): { reviewerProfiles?: readonly string[] } {
    const names = Array.isArray(value) ? (value as unknown[]) : [];
    return names.length > 0 && names.every((name) => typeof name === 'string')
        ? { reviewerProfiles: names as string[] }
        : {};
}
