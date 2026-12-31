# The task tree

The tasks below a task, what each waits for, the open questions of the whole tree and its tokens, read together for the task page: `GET /api/jobs/:id/tree`.

| Concern | Code | Test |
| --- | --- | --- |
| The read: four statements in one repeatable-read snapshot (the walk, the waits, the open questions, the path up); open and finished decided once, on the server; cut at 200 tasks and 50 questions | `server/src/db/jobs/job-store-tree.ts`, `server/src/db/jobs/job-store-questions.ts` (`openQuestionsBelow`), `server/src/db/jobs/job-store-thread-state.ts` (`awaitedAnsweredFragment`) | `server/test-db/job-store.base-branch.test.ts`, `server/test-db/job-store.questions.test.ts` |
| Tokens: the sum over the threads counts each run once (a review counts for the thread it reviews, a replay nowhere); a thread without a row is unknown, never zero | `server/src/db/plan-allowances.ts` (`recordTokenUsage`), `server/src/db/jobs/job-store-tree.ts` | `server/test-db/plan-allowances.test.ts` |
| The route: every member reads it as a thread; a task caller outside its subtree is refused, and its path up ends at its own thread | `server/src/routes/jobs/job-handlers-tree.ts`, `server/src/route-class.ts` | `server/test/routes.jobs.test.ts`, `server/test/auth.enforcement.test.ts`, `e2e/task-tree-auth.spec.ts` |
| The status word "Waiting for tasks": `waitsForTasks` on the task list rows, `waitingFor` on the thread, `waits` in the tree; a waiting task offers Stop task (ends the wait; the cascade stops the tasks below) and names no deletion day | `web/src/task-tree.ts`, `server/src/db/jobs/job-store-reads.ts`, `web/src/panels/TaskHeader.tsx`, `web/src/components/TaskDeletionNote.tsx` | `web/test/task-tree.test.ts`, `web/test/task-header.render.test.tsx`, `server/test-db/job-store.tasks.test.ts` |
| The page: the "Tasks below" tile, the questions of those tasks at the end of the conversation, the path up, the thread that follows the tree | `web/src/panels/TasksBelow.tsx`, `web/src/panels/QuestionsBelow.tsx`, `web/src/api/useTaskTree.ts`, `web/src/pages/TaskDetailPage.tsx` | `web/test/tasks-below.dom.test.tsx`, `e2e/task-tree.spec.ts` |
| Who answered: a person by name, a task by a link, a removed task by its words | `web/src/panels/TaskQuestion.tsx`, `web/src/api/answer-question.ts` | `web/test/task-question.render.test.tsx` |

## Invariants

- A failed, malformed or incomplete read is an error, never an empty tree, zero tokens, "finished" or "top task": the server answers 503, the browser's guard (`isTaskTree`) checks every field the page uses, and the tile says "Not read" with Retry. A later failed read keeps the last rows under its error.
- A task is open while its newest run is unfinished, a wait of either kind is pending or a question is open, and also when its newest run failed and it is neither done nor archived. Everything else is finished.
- The cut drops finished work first: tasks are ordered by a question in the branch, then open work in the branch, then depth, so a listed task always has its parent listed. Total, counts, tokens and questions cover everything, listed or not.
- Answering needs no server change: a question is answered on the asking run's own route by any member, and the board judges the answer, never the list; a 409 shows who was first.
- The tree is asked for the thread root of the page, polled while anything moves, and stops when the task has ended and nothing is below it; the thread poll goes on while a wait is pending.

## Limits

- A run that waits inside its run (`wait_task`) reads "Running": the board does not record that wait.
- A queued task held by a provider or a missing connection reads "Queued" in the tree; its own page says why.
- Tokens count from migration 206 on; work before it reads as not reported.
