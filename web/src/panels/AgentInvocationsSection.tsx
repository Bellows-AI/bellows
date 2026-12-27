import type { AgentView, InvocationStatus } from '@factory-ai/core/contract';
import { Link } from 'react-router-dom';
import { AGENT_SOURCE_LABELS, INVOCATION_STATUS_LABELS, useInvocations } from '../api/agent-ops.js';
import { RelativeTime } from '../components/RelativeTime.js';
import { taskTime } from '../format.js';
import { Skeleton } from '../components/Skeleton.js';
import { StateNote } from '../components/StateNote.js';

/** The exceptions that keep a pill: a failure, a question and a live run. Every other outcome is plain text. */
const STATUS_PILL: Partial<Record<InvocationStatus, string>> = {
    running: 'pill pill-ok',
    failed: 'pill pill-bad',
    blocked: 'pill pill-accent',
    question: 'pill pill-accent',
};

const REPLY_LABELS = { pending: 'Reply pending', delivered: 'Reply posted', failed: 'Reply failed' } as const;

/** What the agent ran, newest first: source, status, the reply it left on GitHub, and the task. Read on demand, never polled. */
export function AgentInvocationsSection({ agent }: { agent: AgentView }) {
    const { history, moreError, reload, loadMore } = useInvocations(agent.id);
    return (
        <section className="panel">
            <div className="panel-head">
                <h2>Invocations</h2>
                <button type="button" className="tertiary" onClick={() => void reload()}>
                    Refresh
                </button>
            </div>
            {history.status === 'loading' ? <Skeleton shape="rows" label="Loading invocations…" /> : null}
            {history.status === 'error' ? <StateNote state="error">{history.error}</StateNote> : null}
            {history.status === 'ok' && history.items.length === 0 ? (
                <StateNote state="empty">No invocations yet.</StateNote>
            ) : null}
            {history.status === 'ok' && history.items.length > 0 ? (
                <table className="data data-compact table-cards" aria-label="Invocations">
                    <thead>
                        <tr>
                            <th scope="col">Started</th>
                            <th scope="col">Source</th>
                            <th scope="col">Status</th>
                            <th scope="col">Reply</th>
                            <th scope="col">Task</th>
                        </tr>
                    </thead>
                    <tbody>
                        {history.items.map((row) => (
                            <tr key={row.invocation_id} className={row.task_id === null ? undefined : 'row-link'}>
                                <td data-label="Started">
                                    <RelativeTime at={row.created_at} />
                                </td>
                                <td data-label="Source">{AGENT_SOURCE_LABELS[row.source]}</td>
                                <td data-label="Status">
                                    <span className={STATUS_PILL[row.status]}>
                                        {INVOCATION_STATUS_LABELS[row.status]}
                                    </span>
                                </td>
                                <td data-label="Reply">
                                    {row.reply === null ? (
                                        '—'
                                    ) : row.reply.comment_url === null ? (
                                        REPLY_LABELS[row.reply.state]
                                    ) : (
                                        <a href={row.reply.comment_url} target="_blank" rel="noreferrer">
                                            {REPLY_LABELS[row.reply.state]}
                                        </a>
                                    )}
                                </td>
                                <td data-label="Task">
                                    {row.task_id === null ? (
                                        '—'
                                    ) : (
                                        <Link
                                            className="row-link-target"
                                            to={`/tasks/${row.task_id}`}
                                            aria-label={`Open task from ${taskTime(row.created_at)}`}
                                        >
                                            Open task
                                        </Link>
                                    )}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            ) : null}
            {moreError === null ? null : <StateNote state="error">{moreError}</StateNote>}
            {history.status === 'ok' && history.next !== null ? (
                <div className="picker-actions action-row">
                    <button type="button" className="tertiary" onClick={() => void loadMore()}>
                        Load more
                    </button>
                </div>
            ) : null}
        </section>
    );
}
