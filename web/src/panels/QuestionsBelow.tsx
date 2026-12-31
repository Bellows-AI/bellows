import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { AnswerOutcome } from '../api/answer-question.js';
import type { TaskTree, TreeQuestion } from '../api/useTaskTree.js';
import { TaskQuestion } from './TaskQuestion.js';

/** Answers one question of the task that asks it: the page sends it on that run's own route. */
export type OnAnswerBelow = (
    jobId: string,
    questionId: string,
    answers: Record<string, string>
) => Promise<AnswerOutcome>;

/** The id of the first question a task asks, the target of that task's "Needs answer" link. */
export const askAnchorId = (taskId: string): string => `below-ask-${taskId}`;

/** Scrolls to a task's first open question in the conversation and focuses its first control. */
export function focusAsk(taskId: string): void {
    const target = document.getElementById(askAnchorId(taskId));
    if (target === null) return;
    target.scrollIntoView({ block: 'center' });
    const control = target.querySelector<HTMLElement>(
        'input:not([disabled]), textarea, select, button:not([disabled])'
    );
    (control ?? target).focus();
}

/** A question is kept by the run that asked it and its own id, so a poll never replaces a draft. */
const keyOf = (item: TreeQuestion): string => `${item.jobId}:${item.question.id}`;

/** The most questions the main column lists; the rest are said as a count and answered on their own task. */
export const MORE_OPEN_TEXT = (more: number): string =>
    `${more} more ${more === 1 ? 'question is' : 'questions are'} open. Open the task that asks.`;

/**
 * The open questions of the tasks below, at the end of the conversation, oldest first, each under "<task> asks". The
 * read lists only open questions, so one answered in this tab is kept (with its "Answered by …") until the page
 * changes; one answered elsewhere leaves. Keyed by run and question id, so a poll never clears a half-written answer.
 */
export function QuestionsBelow({ tree, onAnswer }: { tree: TaskTree | null; onAnswer: OnAnswerBelow }) {
    const [kept, setKept] = useState<ReadonlyMap<string, TreeQuestion>>(new Map());
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    if (tree === null) return null;

    const live = tree.questions.items;
    const liveKeys = new Set(live.map(keyOf));
    const items = [...live, ...[...kept.values()].filter((item) => !liveKeys.has(keyOf(item)))].sort(
        (a, b) => Date.parse(a.question.askedAt) - Date.parse(b.question.askedAt)
    );
    if (items.length === 0) return null;
    const more = tree.questions.total - live.length;
    const firstOf = new Set<string>();

    return (
        <section className="tasks-below-asks" aria-label="Questions from tasks below">
            {/* One polite line that says only how many are open, so a new question is announced. */}
            <p className="visually-hidden" role="status">
                {tree.questions.total} open {tree.questions.total === 1 ? 'question' : 'questions'} from tasks below
            </p>
            {items.map((item) => {
                const first = !firstOf.has(item.taskId);
                firstOf.add(item.taskId);
                return (
                    <div
                        key={keyOf(item)}
                        className="tasks-below-ask"
                        id={first ? askAnchorId(item.taskId) : undefined}
                        tabIndex={-1}
                    >
                        <h3>
                            <Link to={`/tasks/${item.taskId}`}>{item.title}</Link> asks
                        </h3>
                        <TaskQuestion
                            question={item.question}
                            onAnswer={async (questionId, answers) => {
                                const outcome = await onAnswer(item.jobId, questionId, answers);
                                if (outcome.state !== 'failed' && mounted.current) {
                                    setKept((previous) => new Map(previous).set(keyOf(item), item));
                                }
                                return outcome;
                            }}
                        />
                    </div>
                );
            })}
            {more > 0 ? <p className="muted">{MORE_OPEN_TEXT(more)}</p> : null}
        </section>
    );
}
