import { useEffect, useId, useRef, useState } from 'react';
import {
    bindTaskConnection,
    type ConnectionView,
    dismissRequirement,
    listConnections,
    startAuthorization,
} from '../api/connections.js';
import { listDelegations } from '../api/agent-ops.js';
import type { Job, JobIntegrationRequirement } from '../api/useJobs.js';
import type { FollowUpViewer } from '../task-outcome.js';

/** What the picker needs of a connection: the caller's own, one delegated to the task's bot, or the organization's. */
export type PickableConnection = Pick<
    ConnectionView,
    'id' | 'provider' | 'site' | 'account' | 'status' | 'ownership' | 'needsReconnect'
>;

/** The connections one provider's picker reads: the caller's own, or, for an admin on a bot's task, the bot's. */
export type Candidates =
    | { state: 'loading' }
    | { state: 'error'; error: string }
    | { state: 'ready'; connections: PickableConnection[] };

/** Who is acting on a requirement: the execution user, or an admin answering for an agent's bot. */
export type ConnectActor = 'owner' | 'admin-for-bot';

export type ConnectBusy = 'connect' | 'use' | 'dismiss';

const leadOf = (requirement: JobIntegrationRequirement, actor: ConnectActor | null): string => {
    const { label, reason, source } = requirement;
    const where = source === 'create' ? 'This task has not started' : 'The run is paused';
    if (actor === 'admin-for-bot') {
        return `${where}: it needs a ${label} connection. Use one lent to the agent, or continue without it.`;
    }
    if (reason === 'reconnect') return `${where}: its ${label} connection needs to be reconnected.`;
    if (reason === 'ambiguous') {
        return `${where}: you have more than one ${label} connection. Pick the one this task uses, or connect another.`;
    }
    return `${where}: it needs a ${label} connection. Connect your ${label} account, or continue without it.`;
};

/** What the picker area says while the caller's connections are not (yet) a list. */
function CandidatesNote({ label, candidates, whose }: { label: string; candidates: Candidates; whose: string }) {
    if (candidates.state === 'loading')
        return (
            <p className="question-status">
                Loading {whose} {label} connections…
            </p>
        );
    if (candidates.state === 'error') {
        return (
            <p className="question-error">
                {whose[0]!.toUpperCase() + whose.slice(1)} {label} connections could not be loaded: {candidates.error}
            </p>
        );
    }
    return null;
}

/** The caller's existing connections of the provider, one radio each, and the button that binds the picked one. */
function ConnectionPicker({
    legend,
    connections,
    picked,
    busy,
    onPick,
    onUse,
}: {
    legend: string;
    connections: PickableConnection[];
    picked: string | null;
    busy: ConnectBusy | null;
    onPick: (connectionId: string) => void;
    onUse: () => void;
}) {
    const group = useId();
    return (
        <fieldset className="question-set" disabled={busy !== null}>
            <legend>{legend}</legend>
            {connections.map((connection) => (
                <label key={connection.id} className="question-option">
                    <input
                        type="radio"
                        name={group}
                        value={connection.id}
                        checked={picked === connection.id}
                        onChange={() => onPick(connection.id)}
                    />
                    <span>
                        {connection.ownership === 'organization'
                            ? `Organization · ${connection.account} · ${connection.site}`
                            : `${connection.account} · ${connection.site}`}
                    </span>
                </label>
            ))}
            <div className="connect-actions">
                <button
                    type="button"
                    className="primary"
                    disabled={picked === null || busy !== null}
                    aria-busy={busy === 'use' || undefined}
                    onClick={onUse}
                >
                    Use selected connection
                </button>
            </div>
        </fieldset>
    );
}

/** The two ways past a requirement that need no pick: authorize (again), or go on without. */
function ConnectActions({
    label,
    reconnect,
    connectable,
    busy,
    onConnect,
    onDismiss,
}: {
    label: string;
    reconnect: boolean;
    /** Only the owner can authorize; an admin answering for a bot picks a lent connection or dismisses. */
    connectable: boolean;
    busy: ConnectBusy | null;
    onConnect: () => void;
    onDismiss: () => void;
}) {
    return (
        <div className="connect-actions">
            {connectable ? (
                <button
                    type="button"
                    className="primary"
                    disabled={busy !== null}
                    aria-busy={busy === 'connect' || undefined}
                    onClick={onConnect}
                >
                    {reconnect ? `Reconnect ${label}` : `Connect ${label}`}
                </button>
            ) : null}
            <button
                type="button"
                disabled={busy !== null}
                aria-busy={busy === 'dismiss' || undefined}
                onClick={onDismiss}
            >
                Continue without it
            </button>
        </div>
    );
}

const waitingLine = (
    actor: ConnectActor | null,
    source: JobIntegrationRequirement['source'],
    who: string,
    label: string
) => {
    if (actor === null) return `Waiting for ${who} to connect their ${label} account`;
    if (actor === 'admin-for-bot') return `Waiting for an admin to decide for ${who}`;
    return source === 'create' ? 'Waiting to start until you decide' : 'Waiting for you to decide';
};

/**
 * One open connection requirement in its run's exchange, where a decision sits. Props in, markup
 * out: the provider's name arrives in the requirement, so nothing here knows a provider. Only the
 * task's execution user, or an admin when that user is an agent's bot, is offered the actions; anyone else reads who has to act.
 */
export function TaskConnectView({
    requirement,
    owner,
    actor,
    candidates,
    picked,
    busy,
    error,
    onPick,
    onConnect,
    onUse,
    onDismiss,
}: {
    requirement: JobIntegrationRequirement;
    /** Who the requirement waits on: the execution user's name, else null. */
    owner: string | null;
    actor: ConnectActor | null;
    candidates: Candidates;
    picked: string | null;
    busy: ConnectBusy | null;
    error: string | null;
    onPick: (connectionId: string) => void;
    onConnect: () => void;
    onUse: () => void;
    onDismiss: () => void;
}) {
    const errorId = useId();
    const { label, reason, source } = requirement;
    const canAct = actor !== null;
    const offered = candidates.state === 'ready' ? candidates.connections : [];
    // A person reconnects their own account; a bot cannot, so an admin picks a usable replacement lent to it. The
    // organization's connection can always be picked instead.
    const picking =
        canAct &&
        (reason !== 'reconnect' || actor === 'admin-for-bot' || offered.some((c) => c.ownership === 'organization'));
    return (
        <section
            className="question"
            aria-label={`${label} connection needed`}
            aria-describedby={error !== null ? errorId : undefined}
        >
            <p>
                <span className="pill question-chip">{label}</span> {leadOf(requirement, actor)}
            </p>
            {requirement.target !== null ? (
                <p className="question-status">The task needs: {requirement.target}</p>
            ) : null}
            {picking ? (
                <CandidatesNote
                    label={label}
                    candidates={candidates}
                    whose={actor === 'admin-for-bot' ? 'the agent’s' : 'your'}
                />
            ) : null}
            {picking && offered.length > 0 ? (
                <ConnectionPicker
                    legend={
                        actor === 'admin-for-bot'
                            ? `Use a ${label} connection lent to the agent`
                            : `Use one of your ${label} connections`
                    }
                    connections={offered}
                    picked={picked}
                    busy={busy}
                    onPick={onPick}
                    onUse={onUse}
                />
            ) : null}
            {canAct ? (
                <ConnectActions
                    label={label}
                    reconnect={reason === 'reconnect'}
                    connectable={actor === 'owner'}
                    busy={busy}
                    onConnect={onConnect}
                    onDismiss={onDismiss}
                />
            ) : null}
            {error !== null ? (
                <p className="question-error" id={errorId}>
                    {error}
                </p>
            ) : null}
            <p className="question-status" aria-live="polite">
                {waitingLine(actor, source, owner ?? 'the task owner', label)}
            </p>
        </section>
    );
}

/**
 * The pick a block starts with: the organization's connection when it is the only one offered and nothing personal is,
 * the same fallback the board stamps at create. Otherwise nothing is picked for the caller.
 */
export const fallbackPick = (candidates: Candidates): string | null => {
    if (candidates.state !== 'ready') return null;
    if (candidates.connections.some((c) => c.ownership === 'personal')) return null;
    const shared = candidates.connections.filter((c) => c.ownership === 'organization');
    return shared.length === 1 ? shared[0]!.id : null;
};

/** One block's state: the pick, the one request in flight, and why the last one did not land. */
function TaskConnectBlock({
    job,
    requirement,
    owner,
    actor,
    candidates,
    onChanged,
}: {
    job: Job;
    requirement: JobIntegrationRequirement;
    owner: string | null;
    actor: ConnectActor | null;
    candidates: Candidates;
    onChanged: () => void;
}) {
    const [picked, setPicked] = useState<string | null>(null);
    const [busy, setBusy] = useState<ConnectBusy | null>(null);
    const [error, setError] = useState<string | null>(null);
    const inFlight = useRef(false);
    const fallback = fallbackPick(candidates);
    useEffect(() => {
        if (fallback !== null) setPicked((current) => current ?? fallback);
    }, [fallback]);

    const run = async (kind: ConnectBusy, action: () => Promise<string | null>) => {
        if (inFlight.current) return;
        inFlight.current = true;
        setBusy(kind);
        setError(null);
        const refusal = await action().catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
        inFlight.current = false;
        setBusy(null);
        if (refusal === null) onChanged();
        else setError(refusal);
    };

    const connect = () =>
        run('connect', async () => {
            const started = await startAuthorization(requirement.provider, {
                jobId: job.id,
                returnTo: `/tasks/${job.rootJobId}`,
                ...(requirement.connectionId !== null ? { connectionId: requirement.connectionId } : {}),
            });
            if (!started.ok) return started.error;
            window.location.assign(started.authorizeUrl);
            return null;
        });

    return (
        <TaskConnectView
            requirement={requirement}
            owner={owner}
            actor={actor}
            candidates={candidates}
            picked={picked}
            busy={busy}
            error={error}
            onPick={setPicked}
            onConnect={() => void connect()}
            onUse={() => {
                if (picked !== null) {
                    void run('use', () => bindTaskConnection(job.id, picked, job.bindingRevision));
                }
            }}
            onDismiss={() => void run('dismiss', () => dismissRequirement(job.id, requirement.provider))}
        />
    );
}

/**
 * Every open requirement of the thread, one block each, rendered on the newest run. The caller's
 * connections are read once, and only for the execution user — nobody else can bind.
 */
/**
 * Whether a connection at `site` serves a requirement with `target`: no target takes any, a target takes its site
 * (any case). A web copy of the board's rule (`requirementMatches`), which the web cannot import.
 */
const servesTarget = (target: string | null, site: string): boolean =>
    target === null || site.toLowerCase() === target.toLowerCase();

/** The active connections the person may pick for `requirement`: its provider, its target, not already bound, and no organization connection whose token Jira rejected. */
export const candidatesFor = (
    requirement: JobIntegrationRequirement,
    connections: readonly PickableConnection[],
    bound: ReadonlySet<string | null>
): PickableConnection[] =>
    connections.filter(
        (c) =>
            c.provider === requirement.provider &&
            c.status === 'active' &&
            !(c.ownership === 'organization' && c.needsReconnect) &&
            !bound.has(c.id) &&
            servesTarget(requirement.target, c.site)
    );

/**
 * Who may answer the task's requirements: its execution user; or an org admin when that user is an agent's bot,
 * which cannot sign in (an agent task carries `agent`). The server applies the same rule.
 */
export const actorOf = (job: Job, viewer: FollowUpViewer): ConnectActor | null => {
    if (viewer.loading || viewer.id === null || !job.executionUser) return null;
    if (job.executionUser.id === viewer.id) return 'owner';
    return viewer.admin && job.agent ? 'admin-for-bot' : null;
};

/** An admin's picks on a bot's task: the connections lent to the agent, then the organization's, which needs no delegation. */
const botCandidates = async (agentId: string): Promise<Candidates> => {
    const [lent, own] = await Promise.all([listDelegations(agentId), listConnections()]);
    if (!lent.ok) return { state: 'error', error: lent.error };
    if (!own.ok) return { state: 'error', error: own.error };
    return {
        state: 'ready',
        connections: [
            ...lent.items
                .filter((d) => d.bindable)
                .map((d) => ({
                    id: d.connectionId,
                    provider: d.provider,
                    site: d.site ?? '',
                    account: d.ownerLogin,
                    status: 'active' as const,
                    ownership: 'personal' as const,
                    needsReconnect: false,
                })),
            ...own.connections.filter((c) => c.ownership === 'organization'),
        ],
    };
};

export function TaskConnect({ job, viewer, onChanged }: { job: Job; viewer: FollowUpViewer; onChanged: () => void }) {
    const requirements = job.integrationRequirements;
    const agentId = job.agent?.id ?? null;
    const actor = actorOf(job, viewer);
    const [read, setRead] = useState<Candidates>({ state: 'loading' });
    const wanted = actor !== null && requirements.length > 0;

    useEffect(() => {
        if (!wanted) return;
        let live = true;
        const reading: Promise<Candidates> =
            actor === 'admin-for-bot' && agentId !== null
                ? botCandidates(agentId)
                : listConnections().then((result) =>
                      result.ok
                          ? { state: 'ready', connections: result.connections }
                          : { state: 'error', error: result.error }
                  );
        void reading.then((next) => {
            if (live) setRead(next);
        });
        return () => {
            live = false;
        };
    }, [wanted, actor, agentId]);

    if (requirements.length === 0) return null;
    const bound = new Set(job.connections.filter((c) => c.live).map((c) => c.connectionId));
    const owner = job.executionUser?.name ?? job.executionUser?.login ?? null;
    return (
        <>
            {requirements.map((requirement) => (
                <TaskConnectBlock
                    key={requirement.provider}
                    job={job}
                    requirement={requirement}
                    owner={owner}
                    actor={actor}
                    candidates={
                        read.state === 'ready'
                            ? {
                                  state: 'ready',
                                  connections: candidatesFor(requirement, read.connections, bound),
                              }
                            : read
                    }
                    onChanged={onChanged}
                />
            ))}
        </>
    );
}
