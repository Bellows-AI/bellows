import { ADMIN_ROLE } from '@factory-ai/core/contract';
import { useMemo } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import { draftOf, emptyDraft } from '../agents/agent-draft.js';
import { useAgent } from '../api/useAgents.js';
import { trackedRepos } from '../api/useRepos.js';
import { PageHeader } from '../components/PageHeader.js';
import { Skeleton } from '../components/Skeleton.js';
import { StateNote } from '../components/StateNote.js';
import { AgentDetailHeader } from '../panels/AgentDetailHeader.js';
import { AgentForm } from '../panels/AgentForm.js';
import { useSettingsPage } from './SettingsLayout.js';

/** The create form (`/settings/agents/new`) and the edit form (`/settings/agents/:id`); a member reads, an admin writes. */
export function SettingsAgentPage() {
    const { id } = useParams();
    const { session, workspace, repos } = useSettingsPage();
    const orgExecutors = workspace.data?.orgExecutors ?? [];
    const tracked = trackedRepos(repos);
    const read = useAgent(id);
    const fresh = useMemo(() => emptyDraft(), []);
    const loaded = useMemo(() => (read.status === 'ok' ? draftOf(read.agent) : null), [read]);
    const isAdmin = session?.role === ADMIN_ROLE;
    if (id === undefined && session !== null && !isAdmin) return <Navigate to="/settings/agents" replace />;
    const title = id === undefined ? 'New agent' : read.status === 'ok' ? read.agent.name : 'Agent';
    return (
        <>
            {id === undefined ? (
                <PageHeader eyebrow="Settings · Agents" title={title} />
            ) : (
                <AgentDetailHeader
                    agentId={id}
                    agent={read.status === 'ok' ? read.agent : null}
                    title={title}
                    isAdmin={isAdmin}
                />
            )}
            {read.status === 'loading' ? <Skeleton shape="card" size="form" label="Loading the agent…" /> : null}
            {read.status === 'error' ? <StateNote state="error">{read.error}</StateNote> : null}
            {id === undefined ? (
                <AgentForm
                    key="new"
                    agentId={null}
                    initial={fresh}
                    readOnly={!isAdmin}
                    orgExecutors={orgExecutors}
                    tracked={tracked}
                />
            ) : null}
            {read.status === 'ok' && loaded !== null ? (
                <AgentForm
                    key={read.agent.id}
                    agentId={read.agent.id}
                    initial={loaded}
                    readOnly={!isAdmin}
                    orgExecutors={orgExecutors}
                    tracked={tracked}
                />
            ) : null}
        </>
    );
}
