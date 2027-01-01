import { displayTitle, type TaskTitleOrigin } from '@factory-ai/core/contract';
import type { UseTasks } from './api/useTasks.js';

/** A task id is a uuid; the blank-prompt fallback names it by its first block. */
const SHORT_ID_LENGTH = 8;

/** What every surface needs to name a task: the root's stored title and the command the fallback derives from. */
export interface TitledTask {
    id: string;
    command: string;
    title: string | null;
    titleOrigin: TaskTitleOrigin | null;
}

/**
 * The ONE name a task wears in the header, sidebar, inbox and dialogs: the stored title, else the
 * capped first line of the command, else `Task #<short id>` for a prompt with no text — never an empty heading.
 */
export function taskTitleText(task: TitledTask): string {
    const { text } = displayTitle(task);
    return text !== '' ? text : `Task #${task.id.slice(0, SHORT_ID_LENGTH)}`;
}

/** The name the loaded task list and side navigation show for `id`, top task or a line below one; null when neither holds it. */
export function listedTitle(
    { items, asking, navigation }: Pick<UseTasks, 'items' | 'asking' | 'navigation'>,
    id: string | null
): string | null {
    const rows = [...(asking?.items ?? []), ...(items ?? [])];
    const top = [...rows, ...(navigation?.running ?? []), ...(navigation?.review ?? [])].find((task) => task.id === id);
    if (top !== undefined) return taskTitleText(top);
    return rows.flatMap((row) => row.below.lines).find((line) => line.id === id)?.title ?? null;
}
