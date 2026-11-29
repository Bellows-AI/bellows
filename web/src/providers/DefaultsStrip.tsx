import type { ProviderConnectionMeta } from '@factory-ai/core/contract';
import type { ReactNode } from 'react';
import { ProviderMark } from '../components/ProviderMark.js';
import { executorTypeLabel } from '../workspace/executors.js';
import {
    AGENT_DEFAULT_LABEL,
    CANT_RUN_EXECUTOR_PILL,
    cantRunDefaultNote,
    type ExecutorRowView,
} from './provider-groups.js';

/** One default as the strip shows it: the executor, and the connection it runs on when the member may see it. */
function DefaultCard({
    label,
    note,
    row,
    connection,
    children,
}: {
    label: string;
    /** What this default means, said under it. */
    note: string;
    row: ExecutorRowView | null;
    connection: ProviderConnectionMeta | null;
    children?: ReactNode;
}) {
    const runs = row
        ? [executorTypeLabel(row.type), row.model ?? AGENT_DEFAULT_LABEL, connection?.name].filter(Boolean).join(' · ')
        : null;
    return (
        <fieldset className={row?.cantRun ? 'default-card is-cant-run' : 'default-card'} aria-label={label}>
            <span className="default-card-key">{label}</span>
            {row ? (
                <span className="default-card-value">
                    {connection ? <ProviderMark provider={connection.provider} decorative /> : null}
                    <span>{row.name}</span>
                    {row.cantRun ? <span className="pill pill-warn">{CANT_RUN_EXECUTOR_PILL}</span> : null}
                </span>
            ) : (
                <span className="default-card-value muted">None</span>
            )}
            {runs ? <span className="default-card-note">{runs}</span> : null}
            {row?.cantRun ? (
                <span className="default-card-note default-card-cant-run">
                    {cantRunDefaultNote(connection?.name ?? row.providerName, row.cantRun.reason)}
                </span>
            ) : null}
            <span className="default-card-note muted">{note}</span>
            {children}
        </fieldset>
    );
}

/**
 * The two defaults a task can run on when it names no executor: the member's own, then the organization's. "Use the
 * organization default instead" clears the member's own; changing the organization's is an admin's, from the row menu.
 */
export function DefaultsStrip({
    mine,
    org,
    connections,
    admin,
    busy,
    onClearMine,
}: {
    mine: ExecutorRowView | null;
    org: ExecutorRowView | null;
    connections: readonly ProviderConnectionMeta[];
    admin: boolean;
    busy: boolean;
    onClearMine: () => void;
}) {
    const connectionOf = (row: ExecutorRowView | null) =>
        connections.find((connection) => connection.id === row?.providerConnectionId) ?? null;
    return (
        <div className="defaults-strip">
            <DefaultCard
                label="Your default"
                note="Falls back to the organization default."
                row={mine}
                connection={connectionOf(mine)}
            >
                {mine ? (
                    <button type="button" className="tertiary" disabled={busy} onClick={onClearMine}>
                        Use the organization default instead
                    </button>
                ) : null}
            </DefaultCard>
            <DefaultCard
                label="Organization default"
                note={
                    admin
                        ? 'Change it from an executor’s menu. Members without their own default run here.'
                        : 'Members without their own default run here.'
                }
                row={org}
                connection={connectionOf(org)}
            />
        </div>
    );
}
