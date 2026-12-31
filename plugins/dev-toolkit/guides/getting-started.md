# Getting started

## 1. Install

Claude Code:

```bash
claude plugin marketplace add Bellows-AI/dev-toolkit
claude plugin install dt@bellows-ai
```

OpenCode, Codex and other harnesses: see [Configuration](configuration.md#other-harnesses).

## 2. Check what it needs

| Tool | Needed for |
| --- | --- |
| `git`, `jq`, `node` | Everything |
| [`gh`](https://cli.github.com), logged in | Pull requests, and GitHub issues |
| [`linear`](https://github.com/schpet/linear-cli), logged in | Linear issues |
| [`acli`](https://developer.atlassian.com/cloud/acli/), logged in | Jira issues |
| [`codex`](https://github.com/openai/codex), logged in | Optional: a second model reviews plans and code. Without it, a subagent does |
| Node 20 or later, and `npm` | `spec-contract` only |

A skill that misses a tool or a login stops and says what to run.

## 3. Read an issue

The safest first step, since it changes nothing:

```
/dt:issue ABC-12
```

If a bare key could belong to Linear or to Jira, it asks once. To settle that for everyone, commit `.claude/dev-toolkit.md`:

```markdown
Issue tracker: linear
```

## 4. Fix something small

Pick a small bug with a clear description:

```
/dt:fix ABC-12
```

What you will see:

1. A new worktree beside your checkout. Your own checkout is not touched.
2. A plan, written against your code. If something in the issue is unclear, you get the questions together, now.
3. A failing test, then the fix, then a review of the diff.
4. A pull request, and then CI and review comments handled.

The merge is yours. The one exception is large work that it splits into stacked pull requests: see
[Fixing issues](fixing-issues.md#large-work).

## 5. Tell it about your repository

The skills read `AGENTS.md` or `CLAUDE.md` for your test, lint and build commands. When they pick a wrong or a slow one,
put the right one in the overlay: [Configuration](configuration.md#the-repository-overlay).

## Next

- [Which skill do I need?](README.md#which-skill-do-i-need)
- [Fixing issues](fixing-issues.md) explains each step above, and when it stops to ask.
