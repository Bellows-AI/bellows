import { ADMIN_ROLE, type AgentView } from '@factory-ai/core/contract';
import { Navigate, useParams } from 'react-router-dom';
import { useAccessTokens } from '../api/useAccessTokens.js';
import { useAgent } from '../api/useAgents.js';
import { StateNote } from '../components/StateNote.js';
import { AccessTokensPanel } from '../panels/AccessTokensPanel.js';
import { AgentConnectionsSection } from '../panels/AgentConnectionsSection.js';
import { AGENT_TABS, AgentDetailHeader, type AgentTabPath, isAgentTab } from '../panels/AgentDetailHeader.js';
import { AgentInvocationsSection } from '../panels/AgentInvocationsSection.js';
import { AgentTriggersSection } from '../panels/AgentTriggersSection.js';
import { useSettingsPage } from './SettingsLayout.js';

/** An agent's `agt_` tokens: the organization-token panel over the agent's routes. A failed read is an error, never "no tokens". */
function AgentTokensSection({ agentId }: { agentId: string }) {
    const access = useAccessTokens('agent', agentId);
    if (access.error !== null && access.tokens === null) {
        return (
            <>
                <StateNote state="error">{access.error}</StateNote>
                <button type="button" className="tertiary" onClick={access.refresh}>
                    Refresh
                </button>
            </>
        );
    }
    return (
        <AccessTokensPanel
            scope="agent"
            title="Agent tokens"
            hint="A token starts this agent and reads its own invocations, from a CI job. It reaches nothing else. Shown once at creation; revoke any time."
            tokens={access.tokens ?? []}
            loading={access.loading}
            error={access.error}
            onCreate={access.create}
            onRevoke={access.revoke}
            onRefresh={access.refresh}
        />
    );
}

/** The body of the tab that is open. */
function AgentTabBody({ agent, tab, isAdmin }: { agent: AgentView; tab: AgentTabPath; isAdmin: boolean }) {
    if (tab === 'tokens') return <AgentTokensSection agentId={agent.id} />;
    if (tab === 'triggers') return <AgentTriggersSection agent={agent} canWrite={isAdmin} />;
    if (tab === 'connections') return <AgentConnectionsSection agent={agent} canWrite={isAdmin} />;
    return <AgentInvocationsSection agent={agent} />;
}

/** One operate tab of an agent: `/settings/agents/:id/:tab`. An unknown tab, or Tokens for a member, goes back to Configuration. */
export function SettingsAgentTabPage() {
    const { id, tab } = useParams();
    const { session } = useSettingsPage();
    const read = useAgent(id);
    const isAdmin = session?.role === ADMIN_ROLE;
    const adminOnly = AGENT_TABS.find((candidate) => candidate.path === tab)?.adminOnly ?? false;
    if (id === undefined) return <Navigate to="/settings/agents" replace />;
    if (!isAgentTab(tab) || (adminOnly && session !== null && !isAdmin)) {
        return <Navigate to={`/settings/agents/${id}`} replace />;
    }
    // Nothing below the header mounts until the role is known: an admin-only read or control must never flash for a member.
    const agent = read.status === 'ok' && session !== null ? read.agent : null;
    return (
        <>
            <AgentDetailHeader
                agentId={id}
                agent={agent}
                title={agent === null ? 'Agent' : agent.name}
                isAdmin={isAdmin}
            />
            {read.status === 'loading' || session === null ? (
                <StateNote state="loading">Loading the agent…</StateNote>
            ) : null}
            {read.status === 'error' ? <StateNote state="error">{read.error}</StateNote> : null}
            {agent === null ? null : <AgentTabBody agent={agent} tab={tab} isAdmin={isAdmin} />}
        </>
    );
}
