# dt

A Claude Code plugin that ships the fix workflow: an environment-agnostic, test-first practice for
taking a bug from an issue to a reviewed, merged pull request — with a planner agent, fresh
implementer agents, a reviewer agent, and host helpers that keep long test suites and cleanup off
your session.

## Install

```bash
claude plugin marketplace add Bellows-AI/dev-toolkit
claude plugin install dt@bellows-ai
```

Try the working tree instead of a release with `claude --plugin-dir ./plugins/dev-toolkit`.

OpenCode, Codex and other Agent Skills harnesses: `sh install.sh --harness opencode` or
`sh install.sh` (skills into `~/.agents/skills`), named `dt-<skill>`. The marketplace README
(`../README.md`) lists every skill and the harness differences.

## Use

```
/fix <issue key or URL>
```

The skill plans the fix against the ticket, implements it in small slices with fresh agents, keeps
every suite run out of the conversation, lands the pull request through your repository's own
review loop, and cleans up the worktree and test artifacts when it is done.

## Overlay

A repository can tune the skill without forking it: `.claude/dev-toolkit.md` at the repository root
names the repo's own commands and rules, and wins over what the skill discovers. See the overlay
section in the skill for the shape.
