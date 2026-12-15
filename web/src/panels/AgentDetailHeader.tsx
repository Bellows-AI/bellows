import type { AgentView } from '@factory-ai/core/contract';
import { useState } from 'react';
import { NavLink } from 'react-router-dom';
import { PageHeader } from '../components/PageHeader.js';
import { AgentRunDialog } from './AgentRunDialog.js';

/** The operate tabs after Configuration, in display order: the path under `/settings/agents/:id`, the label, whether only an admin sees it. */
export const AGENT_TABS = [
    { path: 'tokens', label: 'Tokens', adminOnly: true },
    { path: 'triggers', label: 'Triggers', adminOnly: false },
    { path: 'connections', label: 'Connections', adminOnly: false },
    { path: 'invocations', label: 'Invocations', adminOnly: false },
] as const;

export type AgentTabPath = (typeof AGENT_TABS)[number]['path'];

export const isAgentTab = (value: string | undefined): value is AgentTabPath =>
    AGENT_TABS.some((tab) => tab.path === value);

/**
 * The head of one agent's pages: its name, Run now (any member; off while the agent is disabled) and the tab strip,
 * links over the shared `.tabs` skin. `agent` is null while it loads or when its read failed.
 */
export function AgentDetailHeader({
    agentId,
    agent,
    title,
    isAdmin,
}: {
    agentId: string;
    agent: AgentView | null;
    title: string;
    isAdmin: boolean;
}) {
    const [running, setRunning] = useState(false);
    const root = `/settings/agents/${agentId}`;
    return (
        <>
            <PageHeader
                eyebrow="Settings · Agents"
                title={title}
                actions={
                    agent === null ? undefined : (
                        <button
                            type="button"
                            className="tertiary"
                            disabled={!agent.enabled}
                            title={agent.enabled ? undefined : 'Enable the agent to run it.'}
                            onClick={() => setRunning(true)}
                        >
                            Run now
                        </button>
                    )
                }
            />
            <nav className="tabs" aria-label="Agent sections">
                <NavLink to={root} end>
                    Configuration
                </NavLink>
                {AGENT_TABS.filter((tab) => isAdmin || !tab.adminOnly).map((tab) => (
                    <NavLink key={tab.path} to={`${root}/${tab.path}`}>
                        {tab.label}
                    </NavLink>
                ))}
            </nav>
            {agent === null ? null : <AgentRunDialog agent={agent} open={running} onClose={() => setRunning(false)} />}
        </>
    );
}
