#!/bin/sh
# Enter the work directory, then hand every argument to claude.
#
#   docker run ... claude-executor -p 'summarise the diff'
#   docker run ... -e WORKDIR=/workspace/server claude-executor -p '...'
set -eu

GIT_GATEWAY_CREDENTIAL="$(cd "$(dirname "$0")" && pwd)/git-gateway-credential.cjs"
GATEWAY_CLIENT="$(cd "$(dirname "$0")" && pwd)/gateway-client.cjs"
# No GitHub token rides this container: a value injected into it would shadow the gateway in gh and git.
unset GITHUB_TOKEN GH_TOKEN

# The task supervisor releases the agent. The group exists from the attempt's first
# step, the sync, and the tree this container works in does not exist until then, so the agent waits
# for the supervisor's `go` marker in its read-only mailbox. A Stop or a kill order that lands first
# means the agent is never released: it leaves quietly. An image run by hand has no mailbox and waits
# for nothing.
if [ -n "${FACTORY_CTL_GO:-}" ]; then
    while [ ! -f "$FACTORY_CTL_GO" ]; do
        if [ -f "${FACTORY_CTL_IN:-/nonexistent}/stop" ] || [ -f "${FACTORY_CTL_IN:-/nonexistent}/kill" ]; then
            exit 0
        fi
        sleep 0.2
    done
fi

WORKDIR="${WORKDIR:-/workspace}"
export WORKDIR

# The transcript store: when the driver hands us a transcript directory, the CLI's
# config dir moves to it — on the task volume, so transcripts survive this container and a
# follow-up's --resume finds the thread's earlier sessions in the same directory. The seed below
# and the patches read CLAUDE_CONFIG_DIR dynamically, so the baked hooks and settings ride along
# unchanged.
if [ -n "${FACTORY_TRANSCRIPT_DIR:-}" ]; then
    mkdir -p "$FACTORY_TRANSCRIPT_DIR"
    export CLAUDE_CONFIG_DIR="$FACTORY_TRANSCRIPT_DIR"
fi

# A fresh CLAUDE_CONFIG_DIR — the transcript store's per-thread directory above, or a volume mounted
# over the baked home — starts empty and would hide the baked configuration. Seed it once from the
# pristine copy. Keyed on settings.json rather than on the directory being empty, since the CLI
# writes .claude.json before anything else asks a question.
if [ ! -f "$CLAUDE_CONFIG_DIR/settings.json" ] && [ -d /opt/claude-home ]; then
    cp -a /opt/claude-home/. "$CLAUDE_CONFIG_DIR/"
fi
# The CLI's config dir — its transcripts, settings and credentials, the exporter's state beside them
# — is the CLI's uid's alone: the agent's tools run as their own uid in its group. After
# the seed, whose `cp -a` of the directory itself lays the baked mode back over it.
chmod 0700 "$CLAUDE_CONFIG_DIR" 2>/dev/null || true

# The baked skills are the CLI's managed skills, at one path the tool uid can read. A
# thread seeded before that holds its own copy of each under its config dir — and a copy there is
# the one the CLI loads, citing a path in this private dir. Only the baked names go: a skill the
# agent made itself stays.
for skill in /usr/local/share/factory-skills/*/; do
    [ -d "$skill" ] || continue
    skill="${skill%/}"
    rm -rf "${CLAUDE_CONFIG_DIR:?}/skills/${skill##*/}"
done
rmdir "$CLAUDE_CONFIG_DIR/skills" 2>/dev/null || true

# The listing the CLI offers the model: the managed skills path is a symlink to this
# per-run view, rebuilt on every start with a link to each baked skill the task does not hide. A deny
# rule only refuses the call; a skill missing from this directory is not listed at all. The driver
# always sets FACTORY_HIDDEN_SKILLS (empty = nothing hidden); unset is an image run by hand and links
# everything. An unreadable list, or a view that is not ours, ends the run before the CLI starts.
HIDDEN_VIEW=/tmp/.factory-skills
hidden_refused() {
    echo "claude-executor: hidden skill list unreadable: $1" >&2
    exit 78
}
HIDDEN_LIST="${FACTORY_HIDDEN_SKILLS:-}"
if [ -n "$HIDDEN_LIST" ]; then
    case ",$HIDDEN_LIST," in
        *,,*) hidden_refused "empty name in '$HIDDEN_LIST'" ;;
    esac
    OLD_IFS="$IFS"
    IFS=,
    for name in $HIDDEN_LIST; do
        case "$name" in
            factory-*[!a-z0-9-]* | factory-) hidden_refused "bad name '$name'" ;;
            factory-*) ;;
            *) hidden_refused "bad name '$name'" ;;
        esac
    done
    IFS="$OLD_IFS"
fi
if [ -L "$HIDDEN_VIEW" ] || { [ -e "$HIDDEN_VIEW" ] && { [ ! -d "$HIDDEN_VIEW" ] || [ ! -O "$HIDDEN_VIEW" ]; }; }; then
    hidden_refused "$HIDDEN_VIEW is not a directory of ours"
fi
rm -rf "$HIDDEN_VIEW" || hidden_refused "cannot reset $HIDDEN_VIEW"
mkdir "$HIDDEN_VIEW" || hidden_refused "cannot create $HIDDEN_VIEW"
for skill in /usr/local/share/factory-skills/*/; do
    [ -d "$skill" ] || continue
    skill="${skill%/}"
    case ",$HIDDEN_LIST," in
        *",${skill##*/},"*) continue ;;
    esac
    ln -s "$skill" "$HIDDEN_VIEW/${skill##*/}" || hidden_refused "cannot link ${skill##*/}"
done
chmod 0755 "$HIDDEN_VIEW"

# The fix agents follow the practice: the dt plugin the image bakes carries them, and
# skill-agents links them into the CLI's agents directory while the fix skill is offered.
node "$(dirname "$0")/skill-agents.cjs" /usr/local/share/bellows-toolkit/agents "$CLAUDE_CONFIG_DIR/agents" "$HIDDEN_LIST" || exit 78

# The CLI starts with `--setting-sources user` (runner-plan.ts), which also drops the `--add-dir` skills folder, so every
# pinned org and workspace skill is linked into this view, to the bundle the driver installed under FACTORY_SKILLS_PATH.
# The managed skills path outranks the project's, so a pinned workspace skill also wins over a same-name skill of the
# checkout. The view is world-readable, so the tool uid reads the bundle through the link. No pin is no link. A bundle
# the builder refuses ends the run before the CLI starts.
if [ -n "${FACTORY_SKILLS_PATH:-}" ]; then
    env -i PATH="$PATH" HOME="$HOME" FACTORY_SKILLS_PATH="$FACTORY_SKILLS_PATH" FACTORY_WORKSPACE_SKILLS="${FACTORY_WORKSPACE_SKILLS:-}" \
        node "$(dirname "$0")/skill-view.cjs" claude "$HIDDEN_VIEW" || exit 78
fi

# The seed above runs once, but the directory outlives the container and the agent can edit its
# settings.json — stripping a baked hook there would disarm it for every later run of the
# thread. So the baked `hooks` block (the fence) is laid over the persisted file on EVERY start;
# every other key is left as the thread wrote it. A settings.json that no longer parses is replaced
# by the baked copy: the baked hooks outrank the unreadable state.
if [ -f /opt/claude-home/settings.json ] && [ -f "$CLAUDE_CONFIG_DIR/settings.json" ]; then
    SETTINGS="$CLAUDE_CONFIG_DIR/settings.json" node -e "
        const fs = require('fs');
        const f = process.env.SETTINGS;
        const baked = JSON.parse(fs.readFileSync('/opt/claude-home/settings.json', 'utf8'));
        let c;
        try { c = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { c = baked; }
        c.hooks = baked.hooks;
        fs.writeFileSync(f, JSON.stringify(c, null, 4) + '\n');
    " || echo "claude-executor: could not re-seed the baked hooks into settings.json" >&2
fi

if [ ! -d "$WORKDIR" ]; then
    echo "claude-executor: WORKDIR '$WORKDIR' does not exist." >&2
    echo "Mount a checkout at it, e.g. -v \"\$PWD:/workspace\"." >&2
    exit 2
fi

cd "$WORKDIR"

# A bind-mounted checkout keeps the host's uid, which is rarely 1000. git then refuses to read the
# repository at all ("dubious ownership"), and every git-shaped thing the agent tries fails with an
# error that says nothing about uids. Marking it safe is the narrow fix; it is scoped to this
# directory, and the container is already a single-user throwaway.
if [ -e "$WORKDIR/.git" ]; then
    git config --global --add safe.directory "$WORKDIR" 2>/dev/null || true
fi

# What a repository declares for the CLI to run is not applied: `--setting-sources user` ignores its settings, hooks, MCP
# servers, plugins and helpers. Its prompts are kept: CLAUDE.md through `--add-dir .`, and its skills, agents and commands
# as a copy (repo-skills.cjs) whose frontmatter is rebuilt from prompt-metadata keys alone, a file it cannot read strictly
# being skipped. Skills go to /tmp/.factory-repo-skills and are linked into the managed view above, so the tool uid reads
# a skill's helper scripts; agents and commands go to the CLI's user-level directories. The platform's own names win.
# The copy is rebuilt on every start; a checkout the script cannot read ends the run. Every helper that reads repository
# content (this one, the git probe for its root) starts under `env -i`: a process whose files and environment are all a link
# in the checkout could point at holds no credential to give.
WORKTREE_ROOT="$(env -i PATH="$PATH" HOME="$HOME" git -C "$WORKDIR" rev-parse --show-toplevel 2>/dev/null || true)"
env -i PATH="$PATH" node "$(dirname "$0")/repo-skills.cjs" "$WORKDIR" "$WORKTREE_ROOT" "$CLAUDE_CONFIG_DIR" "$HIDDEN_VIEW" /tmp/.factory-repo-skills >/dev/null || exit 78

# The tool uid shares node's group and the tree's umask, and reads this file through its own:
# readable, never writable, by the commands the agent runs.
if [ -f "$HOME/.gitconfig" ]; then chmod 0644 "$HOME/.gitconfig" 2>/dev/null || true; fi

# Workspace trust. An untrusted workspace makes the CLI ignore the checkout's .claude/settings.json
# ("Ignoring N permissions.allow entries … this workspace has not been trusted"), and nobody can
# accept the trust dialog in an unattended container. The CLI files trust under the repository's
# MAIN checkout — the git common dir's parent — not under the task worktree it runs in, so both are
# recorded, merged into whatever .claude.json already holds. A directory that is no git checkout
# records itself only. Trusting the tree grants nothing new: the agent already runs arbitrary code
# in it.
TRUST_MAIN="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
TRUST_MAIN="${TRUST_MAIN%/.git}"
CLAUDE_JSON="$CLAUDE_CONFIG_DIR/.claude.json" node -e "
    const fs = require('fs');
    const f = process.env.CLAUDE_JSON;
    let c = {};
    try { c = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
    c.projects = c.projects || {};
    for (const dir of process.argv.slice(1).filter(Boolean)) {
        c.projects[dir] = { ...(c.projects[dir] || {}), hasTrustDialogAccepted: true };
    }
    fs.writeFileSync(f, JSON.stringify(c, null, 2));
" "$WORKDIR" "$TRUST_MAIN" || echo "claude-executor: could not record workspace trust in .claude.json" >&2

# Jira (docs/connections.md): no Jira variable rides this container. The jira skill's helper asks the
# board's credential gateway for the task's managed connection; a JIRA_API the claim env carried is dropped.
unset JIRA_API

PROXY_PID=''
RELAY_PID=''
# The run-control proxy: the agent's tools run as their own uid and hold no run-control
# token. The proxy serves the two routes the baked skills call on a socket a tool can reach and
# forwards them to the supervisor's relay socket in FACTORY_CTL_OUT, where the supervisor attaches
# the agent's token; no token is ever in this shell's environment. A sibling like the
# reporter, stdio discarded.
if [ -n "${FACTORY_CTL_OUT:-}" ] && [ -S "$FACTORY_CTL_OUT/control.sock" ]; then
    node /usr/local/bin/control-proxy.cjs >/dev/null 2>&1 &
    PROXY_PID=$!
    # The gateway query below dials the proxy's socket: wait, bounded, until it accepts a connection.
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25; do
        if node -e 'require("node:net").connect(process.argv[1]).on("connect", () => process.exit(0)).on("error", () => process.exit(1))' "${FACTORY_CONTROL_SOCKET:-/run/factory-control/control.sock}" 2>/dev/null; then
            break
        fi
        sleep 0.2
    done
    # The relay (docs/gateway.md): the loopback endpoint a repository-free task's bellows MCP server names.
    # Its key (docs/gateway-security.md): random per container, in the CLI's environment and nobody else's. The relay
    # refuses every call without it, so another container sharing this loopback, a declared reviewer, cannot act as the
    # task. No key, no service: the relay then refuses all.
    BELLOWS_RELAY_KEY="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))' 2>/dev/null || true)"
    export BELLOWS_RELAY_KEY
    node /usr/local/bin/model-relay.cjs >/dev/null 2>&1 &
    RELAY_PID=$!
    relay_up=''
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25; do
        if node -e 'require("node:net").connect(18788, "127.0.0.1").on("connect", () => process.exit(0)).on("error", () => process.exit(1))' 2>/dev/null; then
            relay_up=1
            break
        fi
        sleep 0.2
    done
    [ -n "$relay_up" ] || echo "claude-executor: the model relay is not accepting connections" >&2
fi

# The model is reached through the credential gateway (docs/gateway-model.md): the supervisor's answer names its URL, and
# the token is the helper's alone, read again on every call. A name below in the environment or in the member's
# config would send the run around it, so none survives. A container the driver started (RUNNER_JOB_ID) with no
# gateway has no model credential at all and ends here; an image run by hand keeps whatever it was given.
# gateway-wire:begin
FACTORY_GATEWAY_URL=""
if GATEWAY_ANSWER="$(node "$GATEWAY_CLIENT" url 2>/dev/null)" && [ -n "$GATEWAY_ANSWER" ]; then
    FACTORY_GATEWAY_URL="$GATEWAY_ANSWER"
    unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLAUDE_CODE_OAUTH_TOKEN OPENROUTER_API_KEY \
        OPENROUTER_BASE_URL CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY \
        ANTHROPIC_BEDROCK_BASE_URL ANTHROPIC_VERTEX_BASE_URL
elif [ -n "${RUNNER_JOB_ID:-}" ]; then
    echo "claude-executor: no credential gateway answered: set GATEWAY_URL on the driver and deploy the gateway" >&2
    exit 78
fi
export FACTORY_GATEWAY_URL
# gateway-wire:end

# The member's own executor config — model, env vars, permission allowlist — synthesized by the
# board from their `claude-code` executor row (server/src/db/jobs/job-store.ts) and delivered as
# CLAUDE_CODE_CONFIG_CONTENT, the same shape opencode's OPENCODE_CONFIG_CONTENT takes. Top-level
# keys overwrite the baked settings.json; `env` merges INTO the baked env block instead of
# replacing it outright. Telemetry is not in this file at all: it lives in managed settings, which
# outrank user settings, so a member cannot disable it or turn on prompt/response/tool-detail
# logging from here. `hooks`, `enabledPlugins` and `extraKnownMarketplaces` are the
# runner's fence — the baked hooks, and no plugin the image does not bake — the board
# already strips them before this env var is set; stripped again here in case a value ever
# arrives some other way.
#
# settings.json lives on the persistent task volume, and a merge into what is on disk would let an earlier run's `env`
# entry outlive it. So `env` is REBUILT every start from the image's own block plus THIS run's config, and nothing
# else: the board never writes a secret into that config (a key rides the claim env, which is this container's env),
# so a stale key, or one the config no longer sets, never outranks the current claim.
SETTINGS="$CLAUDE_CONFIG_DIR/settings.json"
if [ -f "$SETTINGS" ]; then
    SETTINGS="$SETTINGS" node -e "
        const fs = require('fs');
        const f = process.env.SETTINGS;
        const c = JSON.parse(fs.readFileSync(f, 'utf8'));
        let bakedEnv = {};
        try {
            bakedEnv = JSON.parse(fs.readFileSync('/opt/claude-home/settings.json', 'utf8')).env || {};
        } catch {}
        const member = JSON.parse(process.env.CLAUDE_CODE_CONFIG_CONTENT || '{}');
        delete member.hooks;
        delete member.enabledPlugins;
        delete member.extraKnownMarketplaces;
        const { env: memberEnv, ...rest } = member;
        Object.assign(c, rest);
        c.env = { ...bakedEnv, ...(memberEnv && typeof memberEnv === 'object' ? memberEnv : {}) };
        const gatewayUrl = process.env.FACTORY_GATEWAY_URL;
        if (gatewayUrl) {
            for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL']) delete c.env[name];
            c.apiKeyHelper = 'node /usr/local/bin/gateway-client.cjs token';
            c.env.ANTHROPIC_BASE_URL = gatewayUrl.replace(/\/+$/, '') + '/anthropic';
            c.env.CLAUDE_CODE_API_KEY_HELPER_TTL_MS = '60000';
        }
        fs.writeFileSync(f, JSON.stringify(c, null, 4) + '\n');
    " || echo "claude-executor: could not merge CLAUDE_CODE_CONFIG_CONTENT into settings.json" >&2
fi

# The baked Stop hook is a prompt hook, and one without a usable model fails OPEN —
# the stop is allowed, silently. So the placeholder it ships with becomes the run's model, after
# the merge above has settled which one that is: $ANTHROPIC_MODEL, else the merged settings' own
# top-level `model`. With neither, the key is deleted and the CLI uses its default.
if [ -f "$CLAUDE_CONFIG_DIR/settings.json" ]; then
    SETTINGS="$CLAUDE_CONFIG_DIR/settings.json" node -e "
        const fs = require('fs');
        const f = process.env.SETTINGS;
        const c = JSON.parse(fs.readFileSync(f, 'utf8'));
        const model = process.env.ANTHROPIC_MODEL || c.model;
        for (const entry of (c.hooks && c.hooks.Stop) || []) {
            for (const hook of entry.hooks || []) {
                if (hook.model !== '__FACTORY_RUN_MODEL__') continue;
                if (model) hook.model = model; else delete hook.model;
            }
        }
        fs.writeFileSync(f, JSON.stringify(c, null, 4) + '\n');
    " || echo "claude-executor: could not resolve the Stop hook's model in settings.json" >&2
fi

# The branch reporter samples session -> (repo, branch) beside the run, so the board can
# attribute the session's tokens to a PR. A background SIBLING of the CLI, never its child — a
# CLI crash must not take the reporter down mid-run — with stdio discarded: the output stream
# this container prints is the run's, and the reporter never speaks. This shell is PID 1, so
# it owns the runtime's TERM/INT: both children are tracked, the signal is forwarded to both,
# and the CLI is waited out past the trap-interrupted `wait` returns — otherwise a
# `docker stop` would leave it running until the runtime's forced kill. Its exit status, a
# signal death's 143 included, is captured and re-raised, which is the one behavior exec had
# that must survive; the reporter is stopped and reaped before the close-time sample so
# nothing outlives the run.
# The trap goes up BEFORE the first child, not after the last one. Installed afterwards, the
# stretch between the CLI's `&` and the `trap` line is a window where PID 1 still carries the
# default TERM action: a `docker stop` landing there kills this shell outright and leaves the
# CLI running until the runtime's forced kill — the exact outcome the trap exists to prevent.
# The window is small and it is real; it is also what made the offline signal test flaky, since
# that test could only guess at its width with a sleep.
#
# The pids are empty until each child starts, and `kill` is given them UNQUOTED so an empty one
# expands to nothing rather than to an empty argument. A TERM arriving before any child exists
# finds nothing to forward, which is correct: there is nothing running yet to stop.
#
# `cmd & PID=$!` is two commands and cannot be made one, so a signal can still land in the gap
# between the fork and the assignment — the child exists, this shell does not know its pid yet,
# and the forward reaches nothing. TERM_PENDING records that it happened; the re-check once every
# pid is known delivers it. Without that, the signal is simply lost and the run keeps going.
CLI_PID=''
REPORTER_PID=''
PROGRESS_PID=''
CTL_PID=''
TERM_PENDING=''
on_term() {
    TERM_PENDING=1
    # shellcheck disable=SC2086 # deliberately unquoted: an unset pid must vanish, not empty-arg
    kill -TERM $CLI_PID $REPORTER_PID $PROGRESS_PID $CTL_PID $PROXY_PID $RELAY_PID 2>/dev/null || true
}
trap on_term TERM INT

# Stops one helper and reaps it. A helper TERMed while still between its fork and exec runs this
# shell's handler and swallows the signal, so a guard sends TERM again and then KILL; a bare `wait`
# held PID 1, and the run, forever.
stop_helper() {
    [ -n "$1" ] || return 0
    kill -TERM "$1" 2>/dev/null || true
    (
        sleep 1
        kill -TERM "$1" 2>/dev/null
        sleep 2
        kill -KILL "$1" 2>/dev/null
    ) &
    _guard=$!
    wait "$1" 2>/dev/null || true
    kill -KILL "$_guard" 2>/dev/null || true
    wait "$_guard" 2>/dev/null || true
}

# Git over HTTPS (docs/gateway-github.md): no GitHub token reaches this container. git's github.com is rewritten to the
# credential gateway and authenticates with the attempt's gateway token, read from the supervisor through the
# proxy just started; the helper writes that into the global git config. gh keeps the board-issued token until
# it moves to the gateway too.
if [ -n "${PROXY_PID:-}" ]; then
    node "$GIT_GATEWAY_CREDENTIAL" configure || echo "claude-executor: could not configure git for the credential gateway; git runs without a credential" >&2
    if [ -f "$HOME/.gitconfig" ]; then chmod 0644 "$HOME/.gitconfig" 2>/dev/null || true; fi
fi

node --disable-warning=ExperimentalWarning /usr/local/bin/branch-reporter.cjs >/dev/null 2>&1 &
REPORTER_PID=$!
# The cooperative Stop: the mailbox agent reads what the task supervisor wrote into
# the read-only FACTORY_CTL_IN directory and writes the stop marker the baked PostToolUse hook
# (stop-hook.cjs) checks after each tool call; it also beats the heartbeat the supervisor reads and
# forwards a kill order to this shell as TERM. Exported so the agent and the hook agree on one
# path; any marker left from before is cleared first. A background sibling like the reporter,
# stdio discarded.
FACTORY_STOP_MARKER=/tmp/factory-stop
export FACTORY_STOP_MARKER
rm -f "$FACTORY_STOP_MARKER"
node /usr/local/bin/ctl-agent.cjs >/dev/null 2>&1 &
CTL_PID=$!
PROGRESS_DIR="$(mktemp -d)"
PROGRESS_FIFO="$PROGRESS_DIR/events"
mkfifo "$PROGRESS_FIFO"
node "$(dirname "$0")/claude-progress.cjs" < "$PROGRESS_FIFO" &
PROGRESS_PID=$!
# The CLI is forked through a subshell that CLEARS the inherited handler and execs. A background
# child inherits the parent's traps until it execs, so a TERM landing in that sliver runs
# `on_term` IN THE CHILD — which sets a copy of TERM_PENDING nothing reads, and swallows the very
# signal meant to kill it. The child then execs and runs on, and `docker stop` waits out its
# grace period for a CLI that was already told to stop. `exec` keeps $! pointing at the CLI, so
# the wait loop and the `kill -0` probe below are unchanged, and the FIFO redirect stays on the
# subshell, which is the same file descriptor the CLI inherits.
#
# What is exec'd is the bridge, not the CLI: it launches `claude` in stream-json mode,
# answers AskUserQuestion through the driver's control endpoint inside the same run, forwards
# TERM/INT to the CLI and exits with the CLI's status. Its stdout is the CLI's, unchanged, so the
# FIFO contract holds and $! is still the process the runtime's signal has to reach.
#
# ash and dash — what these images ship — reset the handler themselves and never showed this;
# bash-as-/bin/sh does not, and dropped the signal in 3 of 12 runs of a reduction of this script.
# The entrypoints are run under the host's sh by the offline suite, so "correct only under ash"
# is not good enough for a file whose whole job is to pass a signal on.
(
    trap - TERM INT
    exec node "$(dirname "$0")/claude-bridge.cjs" "$@"
) > "$PROGRESS_FIFO" &
CLI_PID=$!

if [ -n "$TERM_PENDING" ]; then
    # shellcheck disable=SC2086 # same reason as on_term
    kill -TERM $CLI_PID $REPORTER_PID $PROGRESS_PID $CTL_PID $PROXY_PID $RELAY_PID 2>/dev/null || true
fi

set +e
# `wait` returns 128+signal when the trap interrupts it, indistinguishable from a child that
# died to that signal — so loop until the CLI is really gone (the kill -0 probe fails once
# the last wait has reaped it), and take that final status.
while :; do
    wait "$CLI_PID"
    STATUS=$?
    kill -0 "$CLI_PID" 2>/dev/null || break
done
set -e

# The run is over: stop the sampler and reap it before the close-time sample, which is the
# last thing that runs.
stop_helper "$REPORTER_PID"
stop_helper "$CTL_PID"
stop_helper "$PROXY_PID"
stop_helper "$RELAY_PID"
stop_helper "$PROGRESS_PID"
rm -rf "$PROGRESS_DIR"
node --disable-warning=ExperimentalWarning /usr/local/bin/branch-reporter.cjs --once >/dev/null 2>&1 || true
# The supervisor's word that the agent is over, written last and atomically: the exit status the
# runtime reports is still the verdict, this only lets the supervisor start finalizing at once.
if [ -n "${FACTORY_CTL_OUT:-}" ]; then
    printf '%s\n' "$STATUS" > "$FACTORY_CTL_OUT/agent.exit.tmp" 2>/dev/null \
        && mv "$FACTORY_CTL_OUT/agent.exit.tmp" "$FACTORY_CTL_OUT/agent.exit" 2>/dev/null || true
fi
exit "$STATUS"
