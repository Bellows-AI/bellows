# Configuration

## Issue trackers

| You write | It uses |
| --- | --- |
| A GitHub, Linear or Jira URL | That tracker |
| `#12` | GitHub |
| `ABC-12` | Linear or Jira: the `Issue tracker:` line of the overlay, else the one tracker CLI you are logged in to, else it asks |

| Tracker | Log in with |
| --- | --- |
| GitHub | `gh auth login` |
| Linear | `linear auth login` |
| Jira | `acli jira auth login` |

## The repository overlay

`.claude/dev-toolkit.md` at the root of your repository tells the skills what is special about it. It wins over what they work
out themselves. Commit it, so that everyone gets the same behaviour. It is free text; only these lines have a fixed form:

| Line | Effect |
| --- | --- |
| `Issue tracker: linear` or `jira` | Where a bare key like `ABC-12` and a new issue go |
| `Issue tracker: github` | Where a new issue goes. A bare key is refused then: write `#12` |
| `Jira project: ABC` | Where `plan-issue` creates Jira issues |

A good overlay is short and says **when** to run each command:

```markdown
# dev-toolkit overlay

Issue tracker: linear

## Commands

- While iterating: `npm test -- <file>`. Never the whole suite.
- Full gate, once before the pull request: `npm test` and `npm run typecheck`.
- Lint before each commit: `npm run lint`.

## Heavy commands

- Run `npm test` and `docker build` as `sh HEAVY <command>`.
- `npm run e2e` uses fixed ports: `sh HEAVY --exclusive npm run e2e`.

## Reviews

- CI runs the browser tests only after a merge, so say in the pull request when a change needs them.
```

General rules for all agents belong in `AGENTS.md` or `CLAUDE.md`, which the skills read too.

Two more files are optional:

| File | Effect |
| --- | --- |
| `.claude/dev-toolkit-cleanup.sh` | `fix` runs it with the issue's tag when it cleans up, to remove what your tests create |
| `.claude/spec-lint.json` | Extra checks for the specs of `plan-issue`, such as your Biome plugins |

## Slow suites

Several runs on one machine can make every test time out. Commands named heavy in the overlay go through a queue, `HEAVY`:

| Variable | Default | Effect |
| --- | --- | --- |
| `FACTORY_HEAVY_SLOTS` | `2` | How many heavy commands run at once |
| `FACTORY_HEAVY_MAX_LOAD` | 2 × cores | Wait while the machine is busier than this |
| `FACTORY_HEAVY_MIN_FREE` | `15` | Wait while less memory than this is free, in percent |
| `FACTORY_HEAVY_HOST_WAIT` | `900` | Wait at most this many seconds for load and memory, then run anyway |
| `FACTORY_HEAVY_GUARD` | on | `0` turns off the load and memory checks, and the two behaviours below |

The queue also ends `vitest` processes whose parent is gone, and reruns a command once when the machine killed it.

## The solver cache

`spec-contract` installs its solvers once per version of the toolkit, into `~/.cache/dt`. `DT_CACHE` names another
directory. It is safe to delete at any time.

## A whole team

Commit this to `.claude/settings.json`, and everyone who trusts the repository is offered the plugin:

```json
{
    "extraKnownMarketplaces": {
        "bellows-ai": { "source": { "source": "github", "repo": "Bellows-AI/dev-toolkit" } }
    },
    "enabledPlugins": { "dt@bellows-ai": true }
}
```

## Other harnesses

```bash
git clone --depth 1 https://github.com/Bellows-AI/dev-toolkit /tmp/dt-toolkit
sh /tmp/dt-toolkit/plugins/dev-toolkit/install.sh --harness opencode   # OpenCode
sh /tmp/dt-toolkit/plugins/dev-toolkit/install.sh                      # Codex and others
```

Skills are then named `dt-<skill>`. OpenCode also gets the three agents. Elsewhere, the harness's general agent takes their
part. The [README](https://github.com/Bellows-AI/dev-toolkit#harness-differences) lists every difference.

## Updating

| Installed as | Update | Pin a version |
| --- | --- | --- |
| Claude Code plugin | `claude plugin marketplace update bellows-ai` | |
| `install.sh` | Clone again, run it again | `git clone --branch vX.Y.Z …` |
