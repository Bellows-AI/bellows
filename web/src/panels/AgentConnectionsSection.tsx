import type { AgentView } from '@factory-ai/core/contract';
import { useEffect, useState } from 'react';
import {
    delegateConnection,
    type DelegationView,
    type OpsList,
    revokeDelegation,
    useDelegations,
} from '../api/agent-ops.js';
import { type ConnectionView, listConnections } from '../api/connections.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { SearchSelect } from '../components/SearchSelect.js';
import { Skeleton } from '../components/Skeleton.js';
import { StateNote } from '../components/StateNote.js';

type OwnConnections =
    | { status: 'idle' | 'loading' }
    | { status: 'error'; error: string }
    | { status: 'ok'; connections: ConnectionView[] };

/** The caller's own connections, read only when the caller may delegate one. */
function useOwnConnections(canWrite: boolean): OwnConnections {
    const [own, setOwn] = useState<OwnConnections>({ status: canWrite ? 'loading' : 'idle' });
    useEffect(() => {
        if (!canWrite) return;
        let alive = true;
        void listConnections().then((result) => {
            if (!alive) return;
            setOwn(
                result.ok ? { status: 'ok', connections: result.connections } : { status: 'error', error: result.error }
            );
        });
        return () => {
            alive = false;
        };
    }, [canWrite]);
    return own;
}

/** The delegated rows; an admin's rows carry a Revoke button. */
function DelegationTable({
    rows,
    canWrite,
    busy,
    onRevoke,
}: {
    rows: DelegationView[];
    canWrite: boolean;
    busy: boolean;
    onRevoke: (row: DelegationView) => void;
}) {
    return (
        <table className="data data-compact table-cards" aria-label="Delegated connections">
            <thead>
                <tr>
                    <th scope="col">Provider</th>
                    <th scope="col">Site</th>
                    <th scope="col">Owner</th>
                    <th scope="col">Delegated by</th>
                    <th scope="col">Status</th>
                    <th scope="col">Actions</th>
                </tr>
            </thead>
            <tbody>
                {rows.map((row) => (
                    <tr key={row.connectionId}>
                        <td data-label="Provider">{row.provider}</td>
                        <td data-label="Site">{row.site ?? '—'}</td>
                        <td data-label="Owner">{row.ownerLogin}</td>
                        <td data-label="Delegated by">{row.delegatedByLogin}</td>
                        <td data-label="Status">{row.status}</td>
                        <td data-label="Actions">
                            {canWrite ? (
                                <button
                                    type="button"
                                    className="chat-remove"
                                    aria-label={`Revoke ${row.provider}`}
                                    disabled={busy}
                                    onClick={() => onRevoke(row)}
                                >
                                    Revoke
                                </button>
                            ) : null}
                        </td>
                    </tr>
                ))}
            </tbody>
        </table>
    );
}

/** The picker's rows: the caller's own active connections that are not delegated yet; the organization's needs no delegation. */
function delegatable(own: OwnConnections, list: OpsList<DelegationView>): { value: string; label: string }[] {
    if (own.status !== 'ok') return [];
    const delegated = new Set(list.status === 'ok' ? list.items.map((row) => row.connectionId) : []);
    return own.connections
        .filter(
            (row) =>
                row.ownership === 'personal' && row.status === 'active' && !row.needsReconnect && !delegated.has(row.id)
        )
        .map((row) => ({ value: row.id, label: `${row.provider} · ${row.account}` }));
}

/** The list as it reads: loading, a failed read, empty, or the table. A failed read is never "none delegated". */
function DelegationList({
    list,
    canWrite,
    busy,
    onRevoke,
    onRefresh,
}: {
    list: OpsList<DelegationView>;
    onRefresh: () => void;
    canWrite: boolean;
    busy: boolean;
    onRevoke: (row: DelegationView) => void;
}) {
    if (list.status === 'loading') return <Skeleton shape="rows" label="Loading connections…" />;
    if (list.status === 'error') {
        return (
            <>
                <StateNote state="error">{list.error}</StateNote>
                <button type="button" className="tertiary" onClick={onRefresh}>
                    Refresh
                </button>
            </>
        );
    }
    if (list.items.length === 0) return <StateNote state="empty">No connections delegated to this agent.</StateNote>;
    return <DelegationTable rows={list.items} canWrite={canWrite} busy={busy} onRevoke={onRevoke} />;
}

/**
 * The connections lent to the agent's bot. Everyone reads the list; an admin also picks one of their own active
 * connections that is not yet delegated, and revokes after a confirmation.
 */
export function AgentConnectionsSection({ agent, canWrite }: { agent: AgentView; canWrite: boolean }) {
    const { list, reload } = useDelegations(agent.id);
    const own = useOwnConnections(canWrite);
    const [choice, setChoice] = useState('');
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState<string | null>(null);
    const [pending, setPending] = useState<DelegationView | null>(null);

    const options = delegatable(own, list);

    const delegate = async () => {
        if (choice === '') return;
        setBusy(true);
        setNotice(null);
        const result = await delegateConnection(agent.id, choice);
        setBusy(false);
        if (!result.ok) {
            setNotice(`Could not delegate: ${result.error}`);
            return;
        }
        setChoice('');
        void reload();
    };

    const revoke = async () => {
        if (pending === null) return;
        setBusy(true);
        const result = await revokeDelegation(agent.id, pending.connectionId);
        setBusy(false);
        if (!result.ok) {
            setNotice(`Could not revoke the delegation: ${result.error}`);
        } else {
            void reload();
        }
        setPending(null);
    };

    return (
        <section className="panel">
            <div className="panel-head">
                <h2>Delegated connections</h2>
            </div>
            <p className="muted">
                The agent's bot has no connections of its own. A connection an admin lends here is available to every
                task this agent starts until it is revoked.
            </p>
            {notice === null ? null : <StateNote state="error">{notice}</StateNote>}
            <DelegationList
                list={list}
                canWrite={canWrite}
                busy={busy}
                onRevoke={setPending}
                onRefresh={() => void reload()}
            />
            {canWrite ? (
                <div className="picker-field">
                    <SearchSelect
                        field="Connection"
                        icon="sparkles"
                        variant="form"
                        value={choice}
                        valueLabel={
                            choice === ''
                                ? 'Choose a connection'
                                : (options.find((row) => row.value === choice)?.label ?? choice)
                        }
                        options={options}
                        disabled={busy || own.status !== 'ok'}
                        emptyText="No active connection of yours is free to delegate."
                        help="One of your own active connections."
                        onChange={setChoice}
                    />
                    {own.status === 'error' ? <StateNote state="error">{own.error}</StateNote> : null}
                    <div className="picker-actions action-row">
                        <button
                            type="button"
                            className="primary"
                            disabled={busy || choice === ''}
                            onClick={() => void delegate()}
                        >
                            Delegate connection
                        </button>
                    </div>
                </div>
            ) : null}
            {pending === null ? null : (
                <ConfirmDialog
                    open
                    busy={busy}
                    title={`Revoke the ${pending.provider} delegation?`}
                    confirmClassName="chat-remove"
                    confirmText="Revoke delegation"
                    onClose={() => setPending(null)}
                    onConfirm={() => void revoke()}
                >
                    <p className="muted">
                        Tasks this agent starts later no longer get this connection. Tasks already running keep their
                        bindings.
                    </p>
                </ConfirmDialog>
            )}
        </section>
    );
}
