import type { ProviderConnectionMeta } from '@factory-ai/core/contract';
import type { ReactNode } from 'react';
import type { ConnectionModels } from '../api/providerConnections.js';
import { useConnectionModels } from '../api/useProviderConnections.js';
import { Icon } from '../components/Icon.js';
import { ProviderMark } from '../components/ProviderMark.js';
import { type RowAction, RowActions } from '../components/RowActions.js';
import { ScrollRegion } from '../components/ScrollRegion.js';
import { StateNote } from '../components/StateNote.js';
import { executorTypeLabel } from '../workspace/executors.js';
import {
    AGENT_DEFAULT_LABEL,
    canDeactivate,
    canManage,
    CANT_RUN_EFFECT,
    BUDGET_EXHAUSTED_EFFECT,
    cantRunSentence,
    cantRunCause,
    type ExecutorRowView,
    NOT_ALLOWED_FIX,
    type ProviderGroup,
    providerStatePills,
    SCOPE_LABEL,
} from './provider-groups.js';
import { PROVIDER_META } from './providers.js';

/** The unattached group's heading: executors with no provider, which cannot run until they are given one. */
export const NEEDS_PROVIDER = 'Needs a provider';
export const NEEDS_PROVIDER_NOTE =
    'These executors have no provider, so they cannot run. Edit one to choose the provider it runs on.';
export const NO_EXECUTORS_NOTE = 'No executors on this provider yet.';

/** A card's region name: the provider's name and scope, so two providers or a provider and an executor never share one. */
export const cardName = (connection: ProviderConnectionMeta): string =>
    `${connection.name} (${SCOPE_LABEL[connection.scope].toLowerCase()}) provider`;

/** What a card's buttons and menus ask the page to do. The page owns every write and every dialog. */
export interface ProviderActions {
    onEditProvider: (connection: ProviderConnectionMeta) => void;
    onReplaceKey: (connection: ProviderConnectionMeta) => void;
    onRemoveProvider: (connection: ProviderConnectionMeta) => void;
    onDeactivate: (connection: ProviderConnectionMeta) => void;
    onReactivate: (connection: ProviderConnectionMeta) => void;
    onAddExecutor: (connection: ProviderConnectionMeta) => void;
    onEditExecutor: (row: ExecutorRowView) => void;
    onMakeMine: (row: ExecutorRowView) => void;
    onMakeOrgDefault: (row: ExecutorRowView) => void;
    onClearMine: () => void;
    onClearOrgDefault: () => void;
    onSuspend: (row: ExecutorRowView, suspended: boolean) => void;
    onRemoveExecutor: (row: ExecutorRowView) => void;
}

/**
 * One executor row's overflow menu. A suspended executor cannot be a default, and neither can one whose provider cannot
 * run — that one's default actions stay listed, disabled, with the reason; only an admin touches the organization's.
 */
export function executorMenu(row: ExecutorRowView, admin: boolean, actions: ProviderActions): RowAction[] {
    const manage = canManage(row.scope, admin);
    const why = row.cantRun ? { disabledReason: `Not now: ${cantRunCause(row.providerName, row.cantRun.reason)}` } : {};
    const menu: (RowAction | false)[] = [
        !row.suspended && !row.mine && { label: 'Make my default', onSelect: () => actions.onMakeMine(row), ...why },
        admin &&
            row.scope === 'org' &&
            !row.suspended &&
            !row.orgDefault && {
                label: 'Make organization default',
                onSelect: () => actions.onMakeOrgDefault(row),
                ...why,
            },
        row.mine && { label: 'Clear my default', onSelect: actions.onClearMine },
        admin && row.orgDefault && { label: 'Clear organization default', onSelect: actions.onClearOrgDefault },
        manage && {
            label: row.suspended ? 'Resume' : 'Suspend',
            onSelect: () => actions.onSuspend(row, !row.suspended),
        },
        manage && { label: 'Remove', onSelect: () => actions.onRemoveExecutor(row), danger: true },
    ];
    return menu.filter((entry): entry is RowAction => entry !== false);
}

function ExecutorRow({
    row,
    admin,
    busy,
    actions,
}: {
    row: ExecutorRowView;
    admin: boolean;
    busy: boolean;
    actions: ProviderActions;
}) {
    const manage = canManage(row.scope, admin);
    const menu = executorMenu(row, admin, actions);
    return (
        <tr
            className={
                [row.suspended && 'is-suspended', row.cantRun && 'is-cant-run'].filter(Boolean).join(' ') || undefined
            }
        >
            <td data-label="Executor">
                <span className="pill-list provider-exec-name">
                    <span title={row.name}>{row.name}</span>
                    {row.mine || row.orgDefault ? (
                        <span className="muted">
                            {[row.mine && 'Your default', row.orgDefault && 'Organization default']
                                .filter(Boolean)
                                .join(' · ')}
                        </span>
                    ) : null}
                    {row.suspended ? (
                        <span className="pill pill-warn" title={row.suspendedReason ?? undefined}>
                            Suspended
                        </span>
                    ) : null}
                </span>
                {row.suspended && row.suspendedReason ? (
                    <span className="provider-exec-reason muted">{row.suspendedReason}</span>
                ) : null}
            </td>
            <td data-label="Agent">{executorTypeLabel(row.type)}</td>
            <td data-label="Model" className="mono">
                {row.model ?? <span className="muted">{AGENT_DEFAULT_LABEL}</span>}
            </td>
            <td data-label={manage || menu.length > 0 ? 'Actions' : undefined}>
                <RowActions
                    rowName={`executor ${row.name}`}
                    primary={manage ? { label: 'Edit', onSelect: () => actions.onEditExecutor(row) } : null}
                    actions={menu}
                    disabled={busy}
                />
            </td>
        </tr>
    );
}

function ExecutorsTable({
    rows,
    label,
    admin,
    busy,
    actions,
}: {
    rows: readonly ExecutorRowView[];
    label: string;
    admin: boolean;
    busy: boolean;
    actions: ProviderActions;
}) {
    return (
        <ScrollRegion className="table-wrap" aria-label={`Executors on ${label}`}>
            <table className="data data-compact table-cards">
                <thead>
                    <tr>
                        <th scope="col">Executor</th>
                        <th scope="col">Agent</th>
                        <th scope="col">Model</th>
                        <th scope="col">
                            <span className="muted">Actions</span>
                        </th>
                    </tr>
                </thead>
                <tbody>
                    {rows.map((row) => (
                        <ExecutorRow key={row.id} row={row} admin={admin} busy={busy} actions={actions} />
                    ))}
                </tbody>
            </table>
        </ScrollRegion>
    );
}

/** One connection's live models, read with its stored key: a catalog, an empty one, none to list, or a failed read. */
function ModelsBody({
    connection,
    models,
    onRetry,
}: {
    connection: ProviderConnectionMeta;
    models: ConnectionModels | null;
    onRetry: () => void;
}): ReactNode {
    if (models === null || models.state === 'loading') {
        return <StateNote state="loading">Loading the models {connection.name} offers…</StateNote>;
    }
    if (models.state === 'failed') {
        return (
            <>
                <StateNote state="error">
                    Could not list the models {connection.name} offers: {models.message}
                </StateNote>
                <button type="button" className="tertiary" onClick={onRetry}>
                    Try again
                </button>
            </>
        );
    }
    if (models.state === 'unsupported') {
        return (
            <p className="muted">
                {PROVIDER_META[connection.provider].label} does not list its models, so there is nothing to show here.
                Type any model name it serves when you pick one for an executor.
            </p>
        );
    }
    if (models.models.length === 0) {
        return (
            <p className="muted">
                {connection.name} answered, and it lists no models. Type the name of the model to use when you pick one
                for an executor.
            </p>
        );
    }
    return (
        <>
            <p className="muted">
                {models.models.length} {models.models.length === 1 ? 'model' : 'models'} available.
            </p>
            <ul className="provider-models-list">
                {models.models.map((model) => (
                    <li key={model} className="mono">
                        {model}
                    </li>
                ))}
            </ul>
        </>
    );
}

function InlineModels({ connection }: { connection: ProviderConnectionMeta }) {
    const { models, retry } = useConnectionModels(connection.id);
    return (
        <fieldset className="provider-models" aria-label={`Models from ${connection.name}`}>
            <ModelsBody connection={connection} models={models} onRetry={retry} />
        </fieldset>
    );
}

function providerMenu(input: {
    connection: ProviderConnectionMeta;
    viewing: boolean;
    admin: boolean;
    onToggleModels: () => void;
    actions: ProviderActions;
}): RowAction[] {
    const { connection, viewing, admin, onToggleModels, actions } = input;
    return [
        { label: viewing ? 'Hide models' : 'Show models', onSelect: onToggleModels },
        ...(canManage(connection.scope, admin)
            ? [{ label: 'Replace key', onSelect: () => actions.onReplaceKey(connection) }]
            : []),
        ...(canDeactivate(connection, admin)
            ? [
                  connection.cantRun?.reason === 'deactivated'
                      ? { label: 'Reactivate', onSelect: () => actions.onReactivate(connection) }
                      : { label: 'Deactivate', onSelect: () => actions.onDeactivate(connection) },
              ]
            : []),
        ...(canManage(connection.scope, admin)
            ? [{ label: 'Remove', onSelect: () => actions.onRemoveProvider(connection), danger: true }]
            : []),
    ];
}

/** What a provider that cannot run says: why, what that does to its executors, and the way out the member may take. */
function CantRunNote({
    connection,
    admin,
    busy,
    actions,
}: {
    connection: ProviderConnectionMeta;
    admin: boolean;
    busy: boolean;
    actions: ProviderActions;
}) {
    if (!connection.cantRun) return null;
    const { reason } = connection.cantRun;
    return (
        <div className="provider-cant-run" role="note">
            <span>
                {cantRunSentence(connection, reason)}
                {reason === 'key_rejected'
                    ? ''
                    : ` ${reason === 'budget_exhausted' ? BUDGET_EXHAUSTED_EFFECT : CANT_RUN_EFFECT}`}
                {reason === 'not_allowed' ? ` ${NOT_ALLOWED_FIX}` : ''}
            </span>
            {(reason === 'key_rejected' || reason === 'budget_exhausted') && canManage(connection.scope, admin) ? (
                <button
                    type="button"
                    className="tertiary"
                    disabled={busy}
                    onClick={() => actions.onReplaceKey(connection)}
                >
                    Replace key
                </button>
            ) : null}
            {reason === 'deactivated' && canManage(connection.scope, admin) ? (
                <button
                    type="button"
                    className="tertiary"
                    disabled={busy}
                    onClick={() => actions.onReactivate(connection)}
                >
                    Reactivate
                </button>
            ) : null}
        </div>
    );
}

/**
 * One provider and the executors on it: the head (mark, name, provider and scope, a custom endpoint or a missing key, Edit and its menu), the state sentence
 * a provider that cannot run adds (`providerStatePills`, the one place those are decided), the inline models, the
 * executors table and the footer action. The group with no connection is the "Needs a provider" card.
 */
export function ProviderCard({
    group,
    admin,
    busy,
    viewing,
    onToggleModels,
    actions,
}: {
    group: ProviderGroup;
    admin: boolean;
    busy: boolean;
    viewing: boolean;
    onToggleModels: () => void;
    actions: ProviderActions;
}) {
    const { connection, executors } = group;
    if (connection === null) {
        return (
            <section className="provider-card" aria-label={NEEDS_PROVIDER}>
                <div className="provider-head">
                    <div className="provider-title">
                        <b>{NEEDS_PROVIDER}</b>
                        <span className="muted">{NEEDS_PROVIDER_NOTE}</span>
                    </div>
                </div>
                <ExecutorsTable rows={executors} label={NEEDS_PROVIDER} admin={admin} busy={busy} actions={actions} />
            </section>
        );
    }
    const manage = canManage(connection.scope, admin);
    const pills = providerStatePills(connection);
    return (
        <section className="provider-card" aria-label={cardName(connection)}>
            <div className="provider-head">
                <ProviderMark provider={connection.provider} decorative />
                <div className="provider-title">
                    <b>{connection.name}</b>
                    <span className="muted">
                        {[
                            PROVIDER_META[connection.provider].label,
                            SCOPE_LABEL[connection.scope],
                            connection.baseUrl,
                            !connection.hasKey && 'no key',
                        ]
                            .filter(Boolean)
                            .join(' · ')}
                    </span>
                </div>
                {pills.map((pill) => (
                    <span key={pill} className="pill pill-warn">
                        {pill}
                    </span>
                ))}
                <span className="provider-head-gap" />
                <RowActions
                    rowName={`provider ${connection.name}`}
                    primary={manage ? { label: 'Edit', onSelect: () => actions.onEditProvider(connection) } : null}
                    actions={providerMenu({ connection, viewing, admin, onToggleModels, actions })}
                    disabled={busy}
                />
            </div>
            <CantRunNote connection={connection} admin={admin} busy={busy} actions={actions} />
            {viewing ? <InlineModels connection={connection} /> : null}
            {executors.length > 0 ? (
                <ExecutorsTable rows={executors} label={connection.name} admin={admin} busy={busy} actions={actions} />
            ) : (
                <p className="provider-empty muted">{NO_EXECUTORS_NOTE}</p>
            )}
            {/* Any member may add a personal executor on a provider they can see; the dialog sets the scope. */}
            <div className="provider-foot">
                <button type="button" className="tertiary" onClick={() => actions.onAddExecutor(connection)}>
                    <Icon name="plus" />
                    Add executor on {connection.name}
                </button>
            </div>
        </section>
    );
}
