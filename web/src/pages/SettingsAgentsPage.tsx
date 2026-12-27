import { ADMIN_ROLE } from '@factory-ai/core/contract';
import { useNavigate } from 'react-router-dom';
import { useAgents } from '../api/useAgents.js';
import { PageHeader } from '../components/PageHeader.js';
import { Skeleton } from '../components/Skeleton.js';
import { StateNote } from '../components/StateNote.js';
import { AgentsSection } from '../panels/AgentsSection.js';
import { executorTypeLabel } from '../workspace/executors.js';
import { useSettingsPage } from './SettingsLayout.js';

/** The Agents section of the settings tree: the organization's saved agents; admins write, members read. */
export function SettingsAgentsPage() {
    const { session, workspace } = useSettingsPage();
    const navigate = useNavigate();
    const { list, reload } = useAgents();
    const isAdmin = session?.role === ADMIN_ROLE;
    const orgExecutors = workspace.data?.orgExecutors ?? [];
    /** The runtime of an executor profile; null when the workspace read does not list it. */
    const runtimeOf = (executor: string): string | null => {
        const row = orgExecutors.find((candidate) => candidate.name === executor);
        return row === undefined ? null : executorTypeLabel(row.type);
    };
    return (
        <>
            <PageHeader
                eyebrow="Settings"
                title="Agents"
                description="Saved, reusable agent configurations: a prompt template, the repositories it may use and the runtime that runs it."
                actions={
                    isAdmin ? (
                        <button type="button" className="primary" onClick={() => navigate('/settings/agents/new')}>
                            New agent
                        </button>
                    ) : undefined
                }
            />
            {list.status === 'loading' ? <Skeleton shape="rows" label="Loading agents…" /> : null}
            {list.status === 'error' ? <StateNote state="error">{list.error}</StateNote> : null}
            {list.status === 'ok' && list.agents.length === 0 ? (
                <StateNote state="empty">
                    No agents yet. Create one to save a reusable prompt, its repositories and its runtime.
                </StateNote>
            ) : null}
            {list.status === 'ok' && list.agents.length > 0 ? (
                <AgentsSection
                    agents={list.agents}
                    canWrite={isAdmin}
                    runtimeOf={runtimeOf}
                    onChanged={() => void reload()}
                />
            ) : null}
        </>
    );
}
