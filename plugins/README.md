# Bellows dev toolkit

Development workflows for coding agents: fix an issue test-first with planner, implementer and
reviewer agents, turn an idea into a spec a cheap model can execute, settle and check risky behaviour
before code exists, land a pull request through CI and review, and answer review comments — over
GitHub, Linear or Jira. Repository-agnostic: the skills follow your repository's own commands
(`AGENTS.md`, `CLAUDE.md`, or an overlay file).

Runs in **Claude Code** as the `dt` plugin, and in **OpenCode**, **Codex** and other
[Agent Skills](https://agentskills.io) harnesses through `install.sh`.

| Plugin | What it is |
| --- | --- |
| `dt` | The skills and agents below. |
| `agent-telemetry` | Claude Code only: reports each session's git repo and branch to a local Factory Stats dashboard, so token usage can be attributed to pull requests. Sends repo and branch only. |

## Guides

New here? Start with [Getting started](https://github.com/Bellows-AI/dev-toolkit/blob/main/plugins/dev-toolkit/guides/getting-started.md). This page is the overview; the guides
explain how to work with each skill, when it stops to ask, and what to do when something goes wrong.

| Guide | Covers |
| --- | --- |
| [Getting started](https://github.com/Bellows-AI/dev-toolkit/blob/main/plugins/dev-toolkit/guides/getting-started.md) | Install, first run, your repository's commands |
| [Fixing issues](https://github.com/Bellows-AI/dev-toolkit/blob/main/plugins/dev-toolkit/guides/fixing-issues.md) | `issue`, `fix`, `pr-land`, `github-review-fix` |
| [Planning and specs](https://github.com/Bellows-AI/dev-toolkit/blob/main/plugins/dev-toolkit/guides/planning-and-specs.md) | `plan-issue`, `spec-fix` |
| [Requirements contracts](https://github.com/Bellows-AI/dev-toolkit/blob/main/plugins/dev-toolkit/guides/contracts.md) | `spec-contract` |
| [Evaluating tasks](https://github.com/Bellows-AI/dev-toolkit/blob/main/plugins/dev-toolkit/guides/evaluating-tasks.md) | `evaluate-task` |
| [Configuration](https://github.com/Bellows-AI/dev-toolkit/blob/main/plugins/dev-toolkit/guides/configuration.md) | Trackers, the overlay, slow suites, other harnesses |

## Install

### Claude Code

```bash
claude plugin marketplace add Bellows-AI/dev-toolkit
claude plugin install dt@bellows-ai
```

Skills are invoked as `/dt:<skill>`. Updates arrive with `claude plugin marketplace update bellows-ai`.
To enable it for everyone working in a repository, commit this to its `.claude/settings.json`:

```json
{
    "extraKnownMarketplaces": {
        "bellows-ai": { "source": { "source": "github", "repo": "Bellows-AI/dev-toolkit" } }
    },
    "enabledPlugins": { "dt@bellows-ai": true }
}
```

### OpenCode

```bash
git clone --depth 1 https://github.com/Bellows-AI/dev-toolkit /tmp/dt-toolkit
sh /tmp/dt-toolkit/plugins/dev-toolkit/install.sh --harness opencode
```

Installs the skills into `~/.config/opencode/skills/dt-*` and the three agents as OpenCode
subagents into `~/.config/opencode/agents/dt-*.md` (the read-only ones with `edit` and `bash`
denied). Skills are named `dt-<skill>`.

### Codex and other Agent Skills harnesses

```bash
git clone --depth 1 https://github.com/Bellows-AI/dev-toolkit /tmp/dt-toolkit
sh /tmp/dt-toolkit/plugins/dev-toolkit/install.sh
```

Installs the skills into `~/.agents/skills/dt-*`, the user-level directory Codex, OpenCode and
other harnesses that follow the Agent Skills layout read. Agents are not installed: the skills run
the planner and reviewer roles on the harness's general agent (OpenCode: `general`).

### How `install.sh` works

- The toolkit (skills, agent prompts, tracker scripts) is copied to `$DT_HOME`, by default
  `~/.local/share/dt`, with every plugin-root path in it resolved to that directory.
- Each skill is copied to the harness's skills directory as `dt-<skill>`, its `name:` and every
  `dt:<name>` reference renamed to match, since these harnesses share one flat namespace.
- Re-running replaces an earlier install. It refuses to touch a `dt-*` entry or a `$DT_HOME` that
  it did not create.
- **Pin a release:** `git clone --depth 1 --branch vX.Y.Z ...`. **Update:** clone again and re-run.
- **Uninstall:** `rm -rf ~/.local/share/dt ~/.agents/skills/dt-*`, or for OpenCode
  `rm -rf ~/.local/share/dt ~/.config/opencode/skills/dt-* ~/.config/opencode/agents/dt-*`.

## Skills

| Skill | Claude Code | Other harnesses | Use it for |
| --- | --- | --- | --- |
| `issue` | `/dt:issue <issue>` | `dt-issue` | Read an issue and its whole comment thread; comment on it (at most once per issue and text); search a tracker. |
| `fix` | `/dt:fix <issue>` | `dt-fix` | Fix an issue end to end, test first, in an isolated worktree, through to a reviewed pull request. |
| `plan-issue` | `/dt:plan-issue <idea or issue>` | `dt-plan-issue` | Turn an idea or an existing issue into an executable spec and publish it to the tracker. |
| `spec-fix` | `/dt:spec-fix <issue or file>` | `dt-spec-fix` | Execute a `plan-issue` spec literally, task by task, and open the pull request. |
| `spec-contract` | `/dt:spec-contract <issue or behaviour>` | `dt-spec-contract` | Write down who may do what, and when, where steps race or fail; check it for holes and get it approved before code exists. |
| `pr-land` | `/dt:pr-land` | `dt-pr-land` | Take a pushed pull request to landable: wait for CI, fix red checks, answer the review. |
| `github-review-fix` | `/dt:github-review-fix [PR]` | `dt-github-review-fix` | Answer every unaddressed line comment on a GitHub pull request in one commit, a threaded reply per comment. |
| `evaluate-task` | `/dt:evaluate-task [task, session or PR]` | `dt-evaluate-task` | Score one finished task against a fixed rubric and print a scorecard. Read-only. |

An `<issue>` is a key (`ABC-12`), `#12`, or a pasted github.com, linear.app or atlassian.net URL.

### `issue` — read, comment, search

```
/dt:issue ABC-12
/dt:issue https://github.com/acme/app/issues/12
/dt:issue my in-progress tickets
```

Fetches the issue, its parent and children and every comment, oldest first, in one normalized
shape whatever tracker answered. It also posts a comment (never the same text twice on one issue)
and searches by team, state, assignee, label, project or text.

### `fix` — an issue to a reviewed pull request

```
/dt:fix ABC-12
/dt:fix #12
```

1. Fetches the issue. If it is a `plan-issue` spec, hands it to `spec-fix` instead.
2. The **fix-planner** agent writes a test-first plan against the codebase.
3. In a fresh git worktree, reproduces the bug with a failing test.
4. Fresh **implementer** agents carry out the plan, one commit each.
5. The **reviewer** agent (or `codex`, when it is installed and logged in) reviews the diff in a
   bounded loop.
6. Opens the pull request, then waits for CI and review and addresses them.
7. Cleans up the worktree and anything the run created.

Long suites run in the background with their logs kept on disk, so a failure is read from the log
rather than by re-running.

### `plan-issue` — an idea to an executable spec

```
/dt:plan-issue add rate limiting to the public API
/dt:plan-issue ABC-12
```

Writes a spec in an OpenSpec shape — Why, What Changes, Requirements as SHALL statements with
WHEN/THEN scenarios, and numbered Tasks naming every file, test, command and expected outcome,
each anchor verified against the code. A shipped script lints it, `codex` (optional) reviews whether
a cheap model could execute it, and it is published as a new issue, or as the new description of an
existing one with the old text kept as a comment.

### `spec-fix` — execute a spec literally

```
/dt:spec-fix ABC-12
/dt:spec-fix ./spec.md
```

Takes an issue or a file whose first line is `<!-- plan-issue spec v1 -->`. Checks every anchor in
a worktree at the spec's base branch, runs each task in order (failing test, code, passing test,
commit), runs the verification list, reviews the diff and opens the pull request. It decides
nothing the spec decided, and stops to ask when the code and the spec disagree.

### `spec-contract` — settle risky behaviour before code exists

```
/dt:spec-contract ABC-12
/dt:spec-contract who may delete a cached report, and when
```

Drafts `specs/<name>/requirements.yaml` from the issue, the docs and the code, each rule beside the
sentence it comes from. A solver finds missing and conflicting cases, you answer the open policy
questions and approve the text, and an implementing agent gets a brief bound to what you approved.
For changes where several steps race or fail over data you cannot rebuild; optional everywhere. The
shipped `contract.sh` also runs on its own, for example in CI.

### `pr-land` — CI and review to green

```
/dt:pr-land
```

Run right after pushing. One bounded loop: wait for the checks to settle, fix a red check at its
root cause with the repository's own commands, reply to every review comment, repeat until CI is
green and nothing is left unanswered. It never merges.

### `github-review-fix` — answer line comments deterministically

```
/dt:github-review-fix
/dt:github-review-fix 123
```

Shipped scripts fetch every line comment (paginated), drop threads whose last reply is already
ours, write one test-first brief per file, run the repository's checks, make one commit and push,
post a threaded reply per comment and verify each reply landed. It stops and asks on any comment
that is unclear or contradicts another.

### `evaluate-task` — score one finished task

```
/dt:evaluate-task 3f9c2a7e-…
/dt:evaluate-task #12
/dt:evaluate-task
```

Says how well a finished task went: whether it delivered, then a score that drops for every time a
person had to come back to it (a follow-up, a failed run, an answered question) and for a long
working time, with a band from one-shot to rework-heavy. Every penalty names its evidence; a count
the record cannot answer reads `unmeasured` and marks the score provisional. Scores a Bellows task
(through the `bellows` CLI), the current or a named Claude Code session, or the sessions linked to a
pull request. The numbers live in the skill's `rubric.md`.

### Typical flows

- **A bug in a ticket:** `/dt:fix ABC-12`, then `/dt:pr-land` if CI or review comes back later.
- **A feature for a cheaper model:** `/dt:plan-issue <idea>` with a strong model, then
  `/dt:spec-fix ABC-13` with a cheap one.
- **A risky change:** `/dt:spec-contract <behaviour>`, answer and approve, then `/dt:fix` or
  `/dt:plan-issue` with the brief.
- **Review comments arrived:** `/dt:github-review-fix`.

## Agents

| Agent | Tools | Role |
| --- | --- | --- |
| `fix-planner` | read, write the plan | Analyzes the issue against the codebase and writes the test-first plan. |
| `implementer` | read, edit, shell | Implements one commit of the plan in the given worktree, test first. |
| `reviewer` | read only | Reviews the diff for bugs, missing tests and convention violations, with a fresh context. |

Claude Code names them `dt:<agent>`; OpenCode `dt-<agent>`.

## Trackers

The issue tracker is detected from the argument: a URL names its tracker, `#12` is GitHub, and a
bare `ABC-12` goes to the `Issue tracker:` line of the overlay, else the one tracker CLI that is
logged in, else the skill asks.

| Tracker | CLI it needs, logged in |
| --- | --- |
| GitHub | [`gh`](https://cli.github.com) |
| Linear | [`linear`](https://github.com/schpet/linear-cli) |
| Jira | [`acli`](https://developer.atlassian.com/cloud/acli/) |

Also needed: `git`, `jq`, `node`. Optional: [`codex`](https://github.com/openai/codex), logged in,
for the code review and the spec review. `spec-contract` needs Node 20 or later and `npm`, and
downloads its solvers on first use.

## Repository overlay

A repository tunes the skills without forking them: `.claude/dev-toolkit.md` at its root wins
over what the skills discover. Free-form Markdown, for example:

```markdown
# dev-toolkit overlay

## Issue tracker

Issue tracker: linear

## Commands

- Tests while iterating: `npm run test:changed`. Full gate: `npm test` and `npm run typecheck`.
- Lint: `npm run lint`.
- Never run `npm run e2e` locally; CI runs it after merge.
```

`Issue tracker:` takes `github`, `linear` or `jira`; with Jira, a `Jira project: <KEY>` line names
the project `plan-issue` creates issues in. Without an overlay the skills read the commands from
`AGENTS.md` or `CLAUDE.md`.

## Harness differences

| | Claude Code | OpenCode | Codex, others |
| --- | --- | --- | --- |
| Install | plugin | `install.sh --harness opencode` | `install.sh` |
| Skill names | `/dt:<skill>` | `dt-<skill>` | `dt-<skill>` |
| Planner, implementer, reviewer | named subagents | named subagents | the general agent, or the session itself |
| Updates | `claude plugin marketplace update` | re-run `install.sh` | re-run `install.sh` |
| `agent-telemetry` | yes | no | no |

## Source

This repository is generated: every stable `vX.Y.Z` release of
[Bellows-AI/bellows](https://github.com/Bellows-AI/bellows) is published here within the hour, at
the same version and tag. The plugins live under `plugins/` there — open issues and pull requests
against bellows, not here.
