# dt guides

How to use the dt toolkit, from the first install to every setting.

| Guide | Read it to |
| --- | --- |
| [Getting started](getting-started.md) | Install the toolkit, check that it works, and run your first fix |
| [Fixing issues](fixing-issues.md) | Take an issue to a reviewed pull request: `issue`, `fix`, `pr-land`, `github-review-fix` |
| [Planning and specs](planning-and-specs.md) | Plan with a strong model and build with a cheap one: `plan-issue`, `spec-fix` |
| [Requirements contracts](contracts.md) | Settle and check risky behaviour before code exists: `spec-contract` |
| [Evaluating tasks](evaluating-tasks.md) | Score finished work, and see what reviews keep finding: `evaluate-task` |
| [Configuration](configuration.md) | Trackers, repository commands, slow suites, other harnesses |

## Which skill do I need?

| You have | Use |
| --- | --- |
| A bug or a feature in a ticket | `/dt:fix ABC-12` |
| An idea that a cheaper model should build | `/dt:plan-issue <idea>`, then `/dt:spec-fix ABC-13` |
| A change where steps race or fail over data you cannot rebuild | `/dt:spec-contract <behaviour>` first |
| A pull request that waits for CI or review | `/dt:pr-land` |
| Line comments to answer, and nothing else | `/dt:github-review-fix` |
| A question about a ticket | `/dt:issue ABC-12` |
| A finished task, and the question how well it went | `/dt:evaluate-task` |

Outside Claude Code the skills are named `dt-<skill>`, for example `dt-fix`.
