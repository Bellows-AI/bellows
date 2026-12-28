import { Link } from 'react-router-dom';
import type { DataTableColumn } from '../components/DataTable.js';
import { DataTable } from '../components/DataTable.js';
import { RelativeTime } from '../components/RelativeTime.js';
import type { Job } from '../api/useJobs.js';
import { TaskStatus } from '../components/TaskStatus.js';
import { isPlainSuccess, taskStatusLabel, taskTone } from '../task-tree.js';
import { taskTime } from '../format.js';
import { taskTitleText } from '../task-title.js';
import { Skeleton } from '../components/Skeleton.js';
import { StateNote } from '../components/StateNote.js';

/** The task's one-line identity: its stored title, else the root command's first non-empty line — the
 * agent's closing summary is outcome text, not task identity. Truncation is visual (a two-line clamp). */
const title = taskTitleText;

/** The link's tooltip: the title, then the exact finish time the relative stamp cannot show. */
const linkTitle = (job: Job): string =>
    job.finishedAt === null ? title(job) : `${title(job)} · ${taskTime(job.finishedAt)}`;

/** The columns take the panel's injected `now` so the relative stamps stay pure in tests. */
const columns = (now: Date | undefined): DataTableColumn<Job>[] => [
    {
        key: 'command',
        label: 'Task',
        cell: (job) => (
            // The stretched link covers the row's tooltips, so its own title carries the exact finish time.
            <Link className="task-title row-link-target" to={`/tasks/${job.id}`} title={linkTitle(job)}>
                {title(job)}
            </Link>
        ),
        sortValue: (job) => title(job),
    },
    {
        key: 'status',
        label: 'Status',
        cell: (job) => <TaskStatus label={taskStatusLabel(job)} tone={taskTone(job)} quiet={isPlainSuccess(job)} />,
        sortValue: (job) => taskStatusLabel(job),
    },
    {
        key: 'author',
        label: 'Author',
        // The login as text beside a decorative avatar: the stretched row link covers tooltips.
        cell: (job) =>
            job.author ? (
                <span className="by-user-user">
                    {job.author.avatarUrl !== null ? (
                        <img className="task-avatar" src={job.author.avatarUrl} alt="" />
                    ) : null}
                    {job.author.login}
                </span>
            ) : (
                'unknown'
            ),
        sortValue: (job) => job.author?.name ?? job.author?.login ?? '',
    },
    {
        key: 'finishedAt',
        label: 'Finished',
        align: 'end',
        cell: (job) => <RelativeTime at={job.finishedAt} now={now} />,
        sortValue: (job) => (job.finishedAt === null ? null : Date.parse(job.finishedAt)),
    },
];

/**
 * The board's recently completed tasks, newest first — the dashboard's Recent tasks.
 * This is the board's own audit rows, not the telemetry above: it counts only runs the board
 * ran, it is never filtered by the analytics range or scope, and it says so. The list is
 * bounded at the source — the hook asks the server for eight grouped task rows — and a failed
 * poll keeps the last good rows on screen beside its alert, because a board read failure must
 * not blank a section that was answering a moment ago.
 */
export function RecentTasksPanel({ jobs, error, now }: { jobs: Job[] | null; error: string | null; now?: Date }) {
    return (
        <section className="panel recent-tasks">
            <div className="recent-tasks-head">
                <h2 id="task-board-heading">Recent tasks</h2>
                {jobs !== null && jobs.length > 0 ? (
                    <Link className="recent-tasks-all" to="/tasks">
                        View all tasks
                    </Link>
                ) : null}
            </div>
            {error !== null ? <StateNote state="error">The board could not be read — {error}.</StateNote> : null}
            {jobs === null ? (
                error === null ? (
                    <Skeleton shape="rows" label="Loading…" />
                ) : null
            ) : (
                <DataTable
                    labelledBy="task-board-heading"
                    columns={columns(now)}
                    rows={jobs}
                    rowKey={(job) => job.id}
                    rowClassName={() => 'row-link'}
                    initialSort={{ key: 'finishedAt', direction: 'descending' }}
                    empty={<p className="muted">No completed tasks yet.</p>}
                />
            )}
        </section>
    );
}
