# dt

A Claude Code plugin with development workflows: take an issue to a reviewed pull request test-first,
plan a change into a spec that a cheap model can execute, settle risky behaviour in a checked
contract before code exists, land a pull request, and score finished work. It ships a planner, an
implementer and a reviewer agent, and helpers that keep long test suites and cleanup off your session.

## Install

```bash
claude plugin marketplace add Bellows-AI/dev-toolkit
claude plugin install dt@bellows-ai
```

Try the working tree instead of a release with `claude --plugin-dir ./plugins/dev-toolkit`.

OpenCode, Codex and other Agent Skills harnesses: `sh install.sh --harness opencode` or
`sh install.sh` (skills into `~/.agents/skills`), named `dt-<skill>`. The marketplace README
(`../README.md`) lists every skill and the harness differences.

## Guides

[`guides/`](guides/README.md) explains every skill: [getting started](guides/getting-started.md),
[fixing issues](guides/fixing-issues.md), [planning and specs](guides/planning-and-specs.md),
[requirements contracts](guides/contracts.md), [evaluating tasks](guides/evaluating-tasks.md) and
[configuration](guides/configuration.md).

## Use

```
/dt:fix <issue key or URL>
```

The skill plans the fix against the ticket, implements it in small slices with fresh agents, keeps
every suite run out of the conversation, takes the pull request through your
repository's own review loop, and cleans up its test artifacts when it is done. The merge is yours,
except when it splits large work into stacked pull requests: it merges each part once it is green, all but the last.

## Overlay

A repository can tune the skill without forking it: `.claude/dev-toolkit.md` at the repository root
names the repo's own commands and rules, and wins over what the skill discovers. See
[Configuration](guides/configuration.md#the-repository-overlay) for the shape.
