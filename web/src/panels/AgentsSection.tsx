import { ERROR_CODES, type AgentView } from '@factory-ai/core/contract';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { deleteAgent, setAgentEnabled } from '../api/agents.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { RowActions } from '../components/RowActions.js';
import { ScrollRegion } from '../components/ScrollRegion.js';
import { StateNote } from '../components/StateNote.js';

/**
 * The organization's saved agents as a table: name, repositories, runtime and model, the enabled switch and the row
 * actions. Admins edit, switch and delete; members read. The enable switch sends the flag only (`PATCH`), so a
 * suspended executor never blocks a disable, and a refusal shows above the table while the switch keeps its value.
 */

const IN_USE = 'This agent is in use, so it cannot be deleted. Disable it instead.';

interface Pending {
    agent: AgentView;
    error: string | null;
}

export function AgentsSection({
    agents,
    canWrite,
    runtimeOf,
    onChanged,
}: {
    agents: readonly AgentView[];
    canWrite: boolean;
    runtimeOf: (executor: string) => string | null;
    onChanged: () => void;
}) {
    const navigate = useNavigate();
    const [busyId, setBusyId] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [pending, setPending] = useState<Pending | null>(null);
    const [deleting, setDeleting] = useState(false);

    const toggle = async (agent: AgentView) => {
        setBusyId(agent.id);
        setNotice(null);
        const result = await setAgentEnabled(agent.id, !agent.enabled);
        setBusyId(null);
        if (!result.ok) {
            setNotice(`Could not ${agent.enabled ? 'disable' : 'enable'} “${agent.name}”: ${result.error}`);
            return;
        }
        onChanged();
    };
    const confirmDelete = async () => {
        if (pending === null) return;
        setDeleting(true);
        const result = await deleteAgent(pending.agent.id);
        setDeleting(false);
        if (!result.ok) {
            setPending({
                agent: pending.agent,
                error: result.code === ERROR_CODES.AGENT_IN_USE ? IN_USE : result.error,
            });
            return;
        }
        setPending(null);
        onChanged();
    };

    return (
        <section className="panel">
            {notice === null ? null : <StateNote state="error">{notice}</StateNote>}
            <ScrollRegion className="table-wrap" aria-label="Agents list">
                <table className="data data-compact table-cards" aria-label="Agents">
                    <thead>
                        <tr>
                            <th scope="col">Name</th>
                            <th scope="col">Repositories</th>
                            <th scope="col">Runtime and model</th>
                            <th scope="col">Enabled</th>
                            <th scope="col">
                                <span className="muted">Actions</span>
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {agents.map((agent) => (
                            <tr key={agent.id}>
                                <td data-label="Name">
                                    <Link to={`/settings/agents/${agent.id}`}>{agent.name}</Link>{' '}
                                    <span className="mono">{agent.slug}</span>
                                    {agent.description === '' ? null : <p className="muted">{agent.description}</p>}
                                </td>
                                <td data-label="Repositories">
                                    {agent.repo}
                                    {agent.repos.length > 1 ? ` +${agent.repos.length - 1}` : ''}
                                </td>
                                <td data-label="Runtime and model">
                                    {runtimeOf(agent.executor) ?? '—'}
                                    <span className="muted"> · {agent.model ?? 'Executor default'}</span>
                                </td>
                                <td data-label="Enabled">
                                    <label className="settings-toggle">
                                        <input
                                            type="checkbox"
                                            role="switch"
                                            className="switch"
                                            aria-label={`Enable ${agent.name}`}
                                            aria-checked={agent.enabled}
                                            checked={agent.enabled}
                                            disabled={!canWrite || busyId !== null}
                                            onChange={() => void toggle(agent)}
                                        />
                                    </label>
                                </td>
                                <td data-label="Actions">
                                    <RowActions
                                        rowName={agent.name}
                                        primary={{
                                            label: canWrite ? 'Edit' : 'View',
                                            onSelect: () => navigate(`/settings/agents/${agent.id}`),
                                        }}
                                        actions={
                                            canWrite
                                                ? [
                                                      {
                                                          label: 'Delete',
                                                          danger: true,
                                                          onSelect: () => setPending({ agent, error: null }),
                                                      },
                                                  ]
                                                : []
                                        }
                                        disabled={busyId !== null}
                                    />
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </ScrollRegion>
            {pending === null ? null : (
                <ConfirmDialog
                    open
                    busy={deleting}
                    title={`Delete “${pending.agent.name}”?`}
                    confirmClassName="chat-remove"
                    confirmText="Delete agent"
                    onClose={() => setPending(null)}
                    onConfirm={() => void confirmDelete()}
                >
                    <p className="muted">
                        This removes the saved agent. An agent that is in use cannot be deleted: disable it instead.
                    </p>
                    {pending.error === null ? null : <StateNote state="error">{pending.error}</StateNote>}
                </ConfirmDialog>
            )}
        </section>
    );
}
