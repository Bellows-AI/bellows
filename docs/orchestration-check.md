# Orchestration check

The final check of the orchestration project: a coordinator with a goal and no steps, two repositories and a subtask at depth two, run as two cases of the `subtasks` phase and once with a real model.

| Criterion | Step | Lane check | Database test |
| --- | --- | --- | --- |
| Tasks in two repositories; a read-only subtask at depth two | The coordinator creates `other` and `lead`; `lead` starts a subtask; the tree has four rows | `subtasks: goal: the coordinator started two tasks and waits`, `…the subtask is at depth two below lead` | `server/test-db/mcp.tools-write.test.ts` (the goal case) |
| The parent waits for several tasks and answers one question | One `await_children` for both; `other` asks; the board starts the coordinator, whose wait stays | `subtasks: goal: the board started the coordinator for the question, its wait stays`, `…the wait for both ended, naming both` | same |
| Each revision is pinned on its own | `start_revision` of each task equals the tip read before the origins moved | `subtasks: goal: the first repository is pinned at its tip`, `…the two pins differ` | same |
| Sibling access and a create in another repository are refused | `lead` reads `other` and creates in the second repository | `subtasks: goal: reading a sibling is refused with the board’s words`, `…a create in another repository is refused with the board’s words` | same |
| A repository task starts a full task in its own repository, waits, and goes on on its branch with its change | `parent` changes a file, creates `child`, waits; the board continues it | `subtasks: own: the continuation is on the branch of its thread`, `…its earlier change is still there`, `…exactly one run besides the root` | `server/test-db/agent-reply-delivery.test.ts` |
| A scripted version in CI on Docker and Kubernetes | Phase `subtasks` of `lanes-nightly.yml`: docker with the real `claude-executor` and a scripted model, kind with the stub agent | both lanes check the same names, pinned by `server/test/test-jobs.phases.test.ts` | — |

The lanes are unrun in the task that wrote them: start `lanes-nightly.yml` on the branch and read the cells `kind (subtasks)` and `jobs`. A check that could not read its evidence fails with the reason.

## Once with a real model

1. Needs: a board with MCP and task delegation on, the GitHub App on two throwaway repositories, an executor with a real connection, two free slots.
2. Create a task with **No repository** and this prompt: "Make a small change in each of two repositories, A and B, so that both use one new name for the same thing. The task in B has to ask which name to use. Have a subtask read the change in A and try to break it. Each task states the commit it started from. Decide the rest yourself."
3. Do not answer the question yourself. A person's answer counts first and spoils the check.
4. On the task page read the tree (two repositories, the subtask below one), **Answered by task**, "Waiting for tasks" with both names, one pull request per repository, and the start commits against the tips you noted before.
5. Refusals are not forced with a real model; the lanes prove them. If the model starts no subtask or waits for nothing, that is a result: record it and change the prompt, not the product.
6. Record in the issue: date, version, model, tokens of the tree and which points held. No repository names, ids or hosts.
