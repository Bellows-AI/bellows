#!/bin/sh
# Enter the work directory, then hand every argument to opencode.
#
#   docker run ... opencode-executor run 'summarise the diff'
#   docker run ... -e WORKDIR=/workspace/server opencode-executor run '...'
set -eu

GIT_GATEWAY_CREDENTIAL="$(cd "$(dirname "$0")" && pwd)/git-gateway-credential.cjs"
# No GitHub token rides this container: a value injected into it would shadow the gateway in gh and git.
unset GITHUB_TOKEN GH_TOKEN
# The branch reporter beside it, resolved the same way.
BRANCH_REPORTER="$(cd "$(dirname "$0")" && pwd)/branch-reporter.cjs"
# The telemetry credential helper beside it, resolved the same way.
OTEL_CREDENTIAL="$(cd "$(dirname "$0")" && pwd)/otel-credential.cjs"
# The finish pass's caller beside it, resolved the same way.
FINISH_HELPER="$(cd "$(dirname "$0")" && pwd)/factory-finish.cjs"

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

if [ ! -d "$WORKDIR" ]; then
    echo "opencode-executor: WORKDIR '$WORKDIR' does not exist." >&2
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

# The tool uid shares node's group and the tree's umask, and reads this file through its own:
# readable, never writable, by the commands the agent runs.
if [ -f "$HOME/.gitconfig" ]; then chmod 0644 "$HOME/.gitconfig" 2>/dev/null || true; fi

# Jira (docs/connections.md): no Jira variable rides this container. The jira skill's helper asks the
# board's credential gateway for the task's managed connection; a JIRA_API the claim env carried is dropped.
unset JIRA_API

# The baked policy is root-owned: the global copy under $HOME/.config/opencode
# fixes the key order, the managed copy under /etc/opencode restores every baked value. The per-run
# allow below therefore rides OPENCODE_CONFIG_CONTENT — the inline layer, merged after the global
# copy, so its new keys land after the baked deny globs (last-match-wins) — never a file edit.

# The driver points XDG_DATA_HOME at a per-task directory on the task volume so the
# session database outlives the container — that persistence is what makes a follow-up's
# `--session <id>` resumable at all. The directory may not exist yet for a task's first run;
# create it rather than letting the first run fail inside opencode's own setup.
MEMBER_ROOT=''
if [ -n "${XDG_DATA_HOME:-}" ]; then
    mkdir -p "$XDG_DATA_HOME"
    # The session database is the CLI's uid's alone: the agent's tools run as their own uid in its
    # group.
    chmod 0700 "$XDG_DATA_HOME" 2>/dev/null || true

    # The driver's shape is /task/.factory/opencode/<task>, so the task volume — the checkout and
    # .factory — is derivable here. The baked fence denies everything outside the working
    # directory; the one subtree a run may always operate in is its own task volume. `**` rather than `*`: the allow
    # must cross "/" and reach the dot-directories the tree is made of. A path without the
    # driver's shape allows nothing — standalone runs keep the fence as baked.
    case "$XDG_DATA_HOME" in
    */.factory/opencode/*) MEMBER_ROOT="${XDG_DATA_HOME%/.factory/opencode/*}" ;;
    esac
fi

# A takeover or handover (`--session <id>`, the id also in BELLOWS_SESSION_ID) resumes the session
# its predecessor reported live; a node lost before opencode flushed that row leaves a
# database without it, and opencode would refuse the run. Only there — the driver grants it with
# BELLOWS_RESUME_MAY_BE_UNWRITTEN, never to a session inherited from an earlier row (a follow-up's
# parent's), whose missing session stays opencode's refusal — and only when the reporter finds the
# session certainly absent (`--has-session` exits 1: no database, or no such row), the pair is
# dropped and a new session starts, BELLOWS_SESSION_ID unset so the reporter discovers it. One that
# cannot be read (exit 2) keeps it.
if [ "${BELLOWS_RESUME_MAY_BE_UNWRITTEN:-}" = 1 ] && [ -n "${BELLOWS_SESSION_ID:-}" ] && [ -n "${XDG_DATA_HOME:-}" ]; then
    known=0
    node --disable-warning=ExperimentalWarning "$BRANCH_REPORTER" --has-session "$BELLOWS_SESSION_ID" || known=$?
    if [ "$known" = 1 ]; then
        echo "opencode-executor: session $BELLOWS_SESSION_ID is not in the session database; starting a new one" >&2
        resumed="$BELLOWS_SESSION_ID"
        unset BELLOWS_SESSION_ID
        pending=''
        first=1
        for arg do
            if [ "$first" = 1 ]; then set --; first=''; fi
            if [ -n "$pending" ]; then
                pending=''
                [ "$arg" = "$resumed" ] && continue
                set -- "$@" --session
            fi
            if [ "$arg" = --session ]; then pending=1; continue; fi
            set -- "$@" "$arg"
        done
        if [ -n "$pending" ]; then set -- "$@" --session; fi
    fi
fi

# A fresh run of a task that already ran — a retry — shares the task's directory and session
# database, so until opencode creates this run's session the newest one there is an earlier
# attempt's. Named here, before the CLI starts, the reporter never reports it as this run's; a
# database `--prior` cannot read leaves the baseline unknown, and the reporter discovers nothing.
if [ -z "${BELLOWS_SESSION_ID:-}" ]; then
    if BRANCH_REPORTER_PRIOR_SESSION="$(node --disable-warning=ExperimentalWarning /usr/local/bin/branch-reporter.cjs --prior 2>/dev/null)"; then
        export BRANCH_REPORTER_PRIOR_SESSION
    else
        BRANCH_REPORTER_PRIOR_UNKNOWN=1
        export BRANCH_REPORTER_PRIOR_UNKNOWN
    fi
fi

# What a repository declares for opencode to run is not applied. OPENCODE_DISABLE_PROJECT_CONFIG=1 (a flag of the pinned
# opencode, set here before the CLI starts, so nothing in the checkout can lift it) skips the checkout's opencode.json
# and .opencode/ — its plugins, MCP servers, LSP and formatter entries, provider options, commands, agents and tools —
# and with them the checkout's AGENTS.md / CLAUDE.md lookup and the .opencode skill folders. The baked and managed
# layers, the claim's own OPENCODE_CONFIG_CONTENT and the platform plugins still load. A repository's prompts come back
# below: its instructions through `instructions` in the inline config, and its skills through a per-start view. The
# view is rebuilt on every start; one that is not ours ends the run, as does a list or a checkout folder the builder
# cannot read (exit 78). opencode lists the checkout's .claude/.agents skills by a racy directory scan, so that scan is
# switched off and the same skills (and the .opencode ones) are offered through the view, in which a pinned workspace
# copy is the only one of its name. opencode reads a skill's name, description and body only: it carries no hook, server
# or command key, so the folders are linked as they are. The view builder and the git probe over the checkout run under
# `env -i`, with only what they read; the config merge below holds OPENCODE_CONFIG_CONTENT because it is its input, and
# reads nothing from the checkout but paths (never file content).
OPENCODE_DISABLE_PROJECT_CONFIG=1
export OPENCODE_DISABLE_PROJECT_CONFIG
SKILLS_VIEW=/tmp/.factory-skills-view
if [ -L "$SKILLS_VIEW" ] || { [ -e "$SKILLS_VIEW" ] && { [ ! -d "$SKILLS_VIEW" ] || [ ! -O "$SKILLS_VIEW" ]; }; }; then
    echo "opencode-executor: $SKILLS_VIEW is not a directory of ours" >&2
    exit 78
fi
rm -rf "$SKILLS_VIEW" && mkdir "$SKILLS_VIEW" || { echo "opencode-executor: cannot reset $SKILLS_VIEW" >&2; exit 78; }
# No worktree (a repository-free run) leaves the root empty: the builder then walks up to the filesystem root.
WORKTREE_ROOT="$(env -i PATH="$PATH" HOME="$HOME" git -C "$WORKDIR" rev-parse --show-toplevel 2>/dev/null || true)"
env -i PATH="$PATH" HOME="$HOME" FACTORY_SKILLS_PATH="${FACTORY_SKILLS_PATH:-}" FACTORY_WORKSPACE_SKILLS="${FACTORY_WORKSPACE_SKILLS:-}" \
    node "$(dirname "$0")/skill-view.cjs" opencode "$SKILLS_VIEW" "$WORKDIR" "$WORKTREE_ROOT" >/dev/null || exit 78
OPENCODE_DISABLE_EXTERNAL_SKILLS=1
export OPENCODE_DISABLE_EXTERNAL_SKILLS

# The view joins `skills.paths`, with its one external_directory allow, only when it holds a skill: an empty view lists
# nothing, and the fence stays exactly as baked (docker/opencode-executor/test.sh pins a standalone run). The allow is for
# this root-owned-by-the-platform directory alone; its links lead into the checkout or the pinned bundles.
SKILLS_VIEW_USED=""
if [ -n "$(ls -A "$SKILLS_VIEW" 2>/dev/null)" ]; then SKILLS_VIEW_USED="$SKILLS_VIEW"; fi
# Whether the checkout has an instruction file (AGENTS.md or CLAUDE.md) from the working directory up to its root: the
# merge below names them in `instructions`, which needs no allow, and changes nothing when there are none.
REPO_INSTRUCTIONS=""
instruction_dir="$WORKDIR"
while :; do
    if [ -f "$instruction_dir/AGENTS.md" ] || [ -f "$instruction_dir/CLAUDE.md" ]; then
        REPO_INSTRUCTIONS=1
        break
    fi
    [ "$instruction_dir" = "${WORKTREE_ROOT:-$instruction_dir}" ] && break
    instruction_parent="$(dirname "$instruction_dir")"
    [ "$instruction_parent" = "$instruction_dir" ] && break
    instruction_dir="$instruction_parent"
done

if [ -n "$MEMBER_ROOT" ] || [ -n "$SKILLS_VIEW_USED" ] || [ -n "$REPO_INSTRUCTIONS" ] || [ -n "${FACTORY_SKILLS_PATH:-}" ] || [ -n "${FACTORY_HIDDEN_SKILLS:-}" ]; then
    # FACTORY_SKILLS_PATH is the directory the driver installed the claim's pinned org and workspace skills in: it joins
    # `skills.paths` and gets its own external_directory allow, so a bundle's helper files open for the tool uid.
    # Single-quoted: the shell expands nothing in the script. A value the merge cannot extend is
    # named in one line on stderr and passed through untouched. FACTORY_HIDDEN_SKILLS is the exception: the
    # built-in skills the task does not list get `permission.skill[<name>] = "deny"`, written last so a member
    # config's allow cannot win, and a list that cannot be applied ends the run (exit 78) instead of listing them.
    if amended="$(MEMBER_ROOT="$MEMBER_ROOT" SKILLS_VIEW="$SKILLS_VIEW_USED" WORKTREE_ROOT="$WORKTREE_ROOT" node -e '
        let c;
        try {
            c = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || "{}");
        } catch (e) {
            console.error("opencode-executor: OPENCODE_CONFIG_CONTENT is not JSON: " + e.message);
            process.exit(1);
        }
        if (typeof c !== "object" || c === null || Array.isArray(c)) {
            console.error("opencode-executor: OPENCODE_CONFIG_CONTENT is not a JSON object");
            process.exit(1);
        }
        // A bare action ("allow") is opencode shorthand for a block whose `*` rule is that action: widened, the allows
        // below can be added without changing what the config already permits.
        const rules = (v) => (typeof v === "string" ? { "*": v } : v && typeof v === "object" && !Array.isArray(v) ? v : {});
        c.permission = rules(c.permission);
        const allow = (dir) => {
            c.permission.external_directory = rules(c.permission.external_directory);
            c.permission.external_directory[dir + "/**"] = "allow";
        };
        const root = process.env.MEMBER_ROOT;
        if (root) allow(root);
        // A subtask reads the files of the task that asked for it at /source, works on scratch at /task and may read a
        // protected checkout: the mounts are the control (read-only, whole), this only stops the CLI from refusing the
        // read. Only where /source is mounted, so the rules of every other run stay as they were.
        if (require("node:fs").existsSync("/source")) {
            for (const dir of ["/source", "/task", "/factory/checkout"]) {
                if (require("node:fs").existsSync(dir)) allow(dir);
            }
        }
        const skills = process.env.FACTORY_SKILLS_PATH;
        if (skills) {
            if (!c.skills || typeof c.skills !== "object" || Array.isArray(c.skills)) c.skills = {};
            c.skills.paths = [...(Array.isArray(c.skills.paths) ? c.skills.paths : []), skills];
            allow(skills);
        }
        const view = process.env.SKILLS_VIEW;
        if (view) {
            if (!c.skills || typeof c.skills !== "object" || Array.isArray(c.skills)) c.skills = {};
            c.skills.paths = [...(Array.isArray(c.skills.paths) ? c.skills.paths : []), view];
            allow(view);
        }
        // The instruction files of the checkout (prompts), named absolutely because the project lookup is switched off:
        // from the working directory up to the worktree root, the first file name opencode knows that exists, as its
        // own lookup picks. A link is followed only while it stays inside the checkout.
        {
            const fs = require("node:fs");
            const path = require("node:path");
            const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
            const top = real(process.env.WORKTREE_ROOT || process.env.WORKDIR || ".");
            let dir = real(process.env.WORKDIR || ".");
            const found = { "AGENTS.md": [], "CLAUDE.md": [] };
            while (top && dir && (dir === top || dir.startsWith(top + path.sep))) {
                for (const name of Object.keys(found)) {
                    const file = real(path.join(dir, name));
                    if (file && (file === top || file.startsWith(top + path.sep)) && fs.statSync(file).isFile()) found[name].push(path.join(dir, name));
                }
                if (dir === top) break;
                dir = path.dirname(dir);
            }
            const repo = found["AGENTS.md"].length > 0 ? found["AGENTS.md"] : found["CLAUDE.md"];
            if (repo.length > 0) c.instructions = [...(Array.isArray(c.instructions) ? c.instructions : []), ...repo];
        }
        const hidden = (process.env.FACTORY_HIDDEN_SKILLS || "").split(",").filter((name) => name !== "");
        if (hidden.length > 0) {
            if (!hidden.every((name) => /^factory-[a-z0-9-]+$/.test(name))) {
                console.error("opencode-executor: hidden skill list unreadable: " + process.env.FACTORY_HIDDEN_SKILLS);
                process.exit(78);
            }
            c.permission.skill = rules(c.permission.skill);
            for (const name of hidden) {
                delete c.permission.skill[name];
                c.permission.skill[name] = "deny";
            }
        }
        process.stdout.write(JSON.stringify(c));
    ')"; then
        OPENCODE_CONFIG_CONTENT="$amended"
        export OPENCODE_CONFIG_CONTENT
    else
        echo "opencode-executor: could not add the per-run allow to OPENCODE_CONFIG_CONTENT" >&2
        if [ -n "${FACTORY_HIDDEN_SKILLS:-}" ]; then
            echo "opencode-executor: hidden skill list unreadable: could not apply it" >&2
            exit 78
        fi
    fi
fi

# The branch reporter samples session -> (repo, branch) beside the run, so the board can
# attribute the session's tokens to a PR. A background SIBLING of the CLI, never its child — a
# CLI crash must not take the reporter down mid-run — with stdio discarded: the output stream
# this container prints is the run's, and the reporter never speaks. This shell is PID 1, so
# it owns the runtime's TERM/INT: all three children are tracked, the signal is forwarded to
# each, and the CLI is waited out past the trap-interrupted `wait` returns — otherwise a
# `docker stop` would leave it running until the runtime's forced kill. Its exit status, a
# signal death's 143 included, is captured and re-raised, which is the one behavior exec had
# that must survive; the reporter and the rate-limit watch are stopped and reaped before the
# close-time sample so nothing outlives the run.
# The trap goes up BEFORE the first child, not after the last one. Installed afterwards, the
# stretch between the CLI's `&` and the `trap` line is a window where PID 1 still carries the
# default TERM action: a `docker stop` landing there kills this shell outright and leaves the
# CLI running until the runtime's forced kill — the exact outcome the trap exists to prevent.
# This entrypoint's window is the wider of the two, because the rate-limit watch forks between
# them. It is also what made the offline signal test flaky, since that test could only guess at
# the window's width with a sleep.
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
WATCHER_PID=''
CTL_PID=''
PROXY_PID=''
RELAY_PID=''
FINISH_PID=''
TERM_PENDING=''
on_term() {
    TERM_PENDING=1
    # shellcheck disable=SC2086 # deliberately unquoted: an unset pid must vanish, not empty-arg
    kill -TERM $CLI_PID $REPORTER_PID $WATCHER_PID $CTL_PID $PROXY_PID $RELAY_PID $FINISH_PID 2>/dev/null || true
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

# The run-control proxy: the agent's tools run as their own uid and hold no run-control
# token. The proxy serves the two routes the baked skills call on a socket a tool can reach and
# forwards them to the supervisor's relay socket in FACTORY_CTL_OUT, where the supervisor attaches
# the agent's token; no token is ever in this shell's environment. A sibling like the
# reporter, stdio discarded.
if [ -n "${FACTORY_CTL_OUT:-}" ] && [ -S "$FACTORY_CTL_OUT/control.sock" ]; then
    node /usr/local/bin/control-proxy.cjs >/dev/null 2>&1 &
    PROXY_PID=$!
    # The model relay (docs/gateway-model.md): the loopback endpoint the claim's provider config names, forwarding each
    # model call to the gateway with the attempt's current token. The CLI starts only once it accepts connections.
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
    [ -n "$relay_up" ] || echo "opencode-executor: the model relay is not accepting connections" >&2
fi

# Git over HTTPS (docs/gateway-github.md): no GitHub token reaches this container. git's github.com is rewritten to the
# credential gateway and authenticates with the attempt's gateway token, read from the supervisor through the
# proxy just started; the helper writes that into the global git config. gh keeps the board-issued token until
# it moves to the gateway too.
if [ -n "${PROXY_PID:-}" ]; then
    node "$GIT_GATEWAY_CREDENTIAL" configure || echo "opencode-executor: could not configure git for the credential gateway; git runs without a credential" >&2
    if [ -f "$HOME/.gitconfig" ]; then chmod 0644 "$HOME/.gitconfig" 2>/dev/null || true; fi
fi

node --disable-warning=ExperimentalWarning /usr/local/bin/branch-reporter.cjs >/dev/null 2>&1 &
REPORTER_PID=$!
# Telemetry's credential (docs/telemetry.md): the attempt's job id and ingest token ride
# OTEL_EXPORTER_OTLP_HEADERS, which the opencode-otel plugin never reads. The helper copies the
# root-owned plugin config with them merged in, privately under this uid's HOME, and the plugin is
# pointed at the copy. The variable is dropped before the CLI starts; the tool broker withholds it
# from every command regardless.
if [ -n "${OTEL_EXPORTER_OTLP_HEADERS:-}" ]; then
    if FACTORY_OTEL_COPY="$(node "$OTEL_CREDENTIAL")"; then
        OPENCODE_OTEL_CONFIG_PATH="$FACTORY_OTEL_COPY"
        export OPENCODE_OTEL_CONFIG_PATH
    else
        echo "opencode-executor: could not write the telemetry config with its credential; exports will be refused." >&2
    fi
    unset OTEL_EXPORTER_OTLP_HEADERS
fi

# The cooperative Stop: the mailbox agent reads what the task supervisor wrote into
# the read-only FACTORY_CTL_IN directory and writes the stop marker the baked factory-stop plugin
# checks at each step boundary; it also beats the heartbeat the supervisor reads and forwards a
# kill order to this shell as TERM. Exported so the agent and the plugin agree on one path; any
# marker left from before is cleared first. A background sibling like the reporter, stdio discarded.
# Under TMPDIR when one is set (the offline suite gives each case its own), /tmp in the image.
FACTORY_STOP_MARKER="${TMPDIR:-/tmp}/factory-stop"
export FACTORY_STOP_MARKER
rm -f "$FACTORY_STOP_MARKER" "$FACTORY_STOP_MARKER.aborted"
node /usr/local/bin/ctl-agent.cjs >/dev/null 2>&1 &
CTL_PID=$!
# The CLI is forked through a subshell that CLEARS the inherited handler and execs. A background
# child inherits the parent's traps until it execs, so a TERM landing in that sliver runs
# `on_term` IN THE CHILD — which sets a copy of TERM_PENDING nothing reads, and swallows the very
# signal meant to kill it. The child then execs and runs on, and `docker stop` waits out its
# grace period for a CLI that was already told to stop. `exec` keeps $! pointing at the CLI, so
# the wait loop and the `kill -0` probe below are unchanged.
#
# ash and dash — what these images ship — reset the handler themselves and never showed this;
# bash-as-/bin/sh does not, and dropped the signal in 3 of 12 runs of a reduction of this script.
# The entrypoints are run under the host's sh by the offline suite, so "correct only under ash"
# is not good enough for a file whose whole job is to pass a signal on.
(
    trap - TERM INT
    exec opencode "$@"
) &
CLI_PID=$!
# The rate-limit watch needs the CLI's pid to bind to (it kills a run the provider has
# rate-limited into a zombie — see rate-limit-watch.cjs), so it starts after the CLI, silent
# until the one moment it must speak.
CLI_PID=$CLI_PID node --disable-warning=ExperimentalWarning /usr/local/bin/rate-limit-watch.cjs &
WATCHER_PID=$!

if [ -n "$TERM_PENDING" ]; then
    # shellcheck disable=SC2086 # same reason as on_term
    kill -TERM $CLI_PID $REPORTER_PID $WATCHER_PID $CTL_PID $PROXY_PID $RELAY_PID 2>/dev/null || true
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

# The finish gate (docs/jobs.md). opencode has no stop hook, so once the CLI ends cleanly — status 0,
# no Stop marker, no TERM — the shared helper asks the driver's finish pass whether the agent may stop.
# On a red gate (exit 10) the same session is resumed with the helper's text as the prompt, and the
# answer is asked again when it ends; any other exit lets the run end, and the close-time verifier
# judges it. The driver's round limit bounds the loop. The session is the handed-in BELLOWS_SESSION_ID,
# else the one `--prior` finds now when it differs from the baseline read before the CLI started; an
# unknown baseline or an unreadable database names none, and then there is no loop — never a fresh
# session. The helper runs in the background so a TERM interrupts the wait, its stdout in a private file.
FINISH_SESSION=''
while [ "$STATUS" -eq 0 ] && [ -z "$TERM_PENDING" ] && [ ! -e "$FACTORY_STOP_MARKER" ]; do
    FINISH_SESSION="${FINISH_SESSION:-${BELLOWS_SESSION_ID:-}}"
    if [ -z "$FINISH_SESSION" ] && [ -z "${BRANCH_REPORTER_PRIOR_UNKNOWN:-}" ]; then
        FINISH_SESSION="$(node --disable-warning=ExperimentalWarning "$BRANCH_REPORTER" --prior 2>/dev/null)" || FINISH_SESSION=''
        [ "$FINISH_SESSION" != "${BRANCH_REPORTER_PRIOR_SESSION:-}" ] || FINISH_SESSION=''
    fi
    [ -n "$FINISH_SESSION" ] || break
    FINISH_OUT="$(mktemp "${TMPDIR:-/tmp}/factory-finish.XXXXXX")" || break
    (
        trap - TERM INT
        exec node "$FINISH_HELPER"
    ) > "$FINISH_OUT" &
    FINISH_PID=$!
    [ -z "$TERM_PENDING" ] || kill -TERM "$FINISH_PID" 2>/dev/null
    while :; do
        wait "$FINISH_PID"
        FINISH_STATUS=$?
        kill -0 "$FINISH_PID" 2>/dev/null || break
    done
    FINISH_PID=''
    FINISH_PROMPT="$(cat "$FINISH_OUT")"
    rm -f "$FINISH_OUT"
    if [ "$FINISH_STATUS" -ne 10 ] || [ -z "$FINISH_PROMPT" ] || [ -n "$TERM_PENDING" ]; then break; fi
    # The same argv minus its last argument (the prompt) and any `--session <id>` pair, then the
    # session and the gate prompt.
    left=$#
    pending=''
    first=1
    for arg do
        if [ "$first" = 1 ]; then set --; first=''; fi
        left=$((left - 1))
        [ "$left" -gt 0 ] || break
        if [ -n "$pending" ]; then pending=''; continue; fi
        if [ "$arg" = --session ]; then pending=1; continue; fi
        set -- "$@" "$arg"
    done
    set -- "$@" --session "$FINISH_SESSION" "$FINISH_PROMPT"
    # The watch is bound to one CLI pid: the old one goes before the new CLI and its watch start.
    stop_helper "$WATCHER_PID"
    WATCHER_PID=''
    (
        trap - TERM INT
        exec opencode "$@"
    ) &
    CLI_PID=$!
    CLI_PID=$CLI_PID node --disable-warning=ExperimentalWarning /usr/local/bin/rate-limit-watch.cjs &
    WATCHER_PID=$!
    if [ -n "$TERM_PENDING" ]; then
        # shellcheck disable=SC2086 # same reason as on_term
        kill -TERM $CLI_PID $REPORTER_PID $WATCHER_PID $CTL_PID $PROXY_PID $RELAY_PID 2>/dev/null || true
    fi
    while :; do
        wait "$CLI_PID"
        STATUS=$?
        kill -0 "$CLI_PID" 2>/dev/null || break
    done
done
set -e

# opencode ends a session the stop plugin aborted with `Error: Aborted` and exit 1. That is the run
# ending as the Stop asked, so it is reported as 0 — only for that exit 1, and only when the
# poller's marker AND the plugin's abort record both exist. Every other status, a genuine failure
# or a signal death, is re-raised as it came. The image is the same for docker and kubernetes.
if [ "$STATUS" -eq 1 ] && [ -e "$FACTORY_STOP_MARKER" ] && [ -e "$FACTORY_STOP_MARKER.aborted" ]; then
    STATUS=0
fi

# A run the provider refused the key of says so on the output tail (auth-refusal-tail.cjs) for the driver, which reads it
# only when the close-time session read cannot. Printed only on an explicit 401/403 or invalid-key signal; any failure of
# the helper is silent. A clean exit has no refusal to report.
if [ "$STATUS" -ne 0 ]; then
    node --disable-warning=ExperimentalWarning /usr/local/bin/auth-refusal-tail.cjs 2>/dev/null || true
fi

# The run is over: stop the sampler and the watcher and reap them before the close-time sample,
# which is the last thing that runs.
stop_helper "$REPORTER_PID"
stop_helper "$WATCHER_PID"
stop_helper "$CTL_PID"
stop_helper "$PROXY_PID"
stop_helper "$RELAY_PID"
node --disable-warning=ExperimentalWarning /usr/local/bin/branch-reporter.cjs --once >/dev/null 2>&1 || true
# The supervisor's word that the agent is over, written last and atomically: the exit status the
# runtime reports is still the verdict, this only lets the supervisor start finalizing at once.
if [ -n "${FACTORY_CTL_OUT:-}" ]; then
    printf '%s\n' "$STATUS" > "$FACTORY_CTL_OUT/agent.exit.tmp" 2>/dev/null \
        && mv "$FACTORY_CTL_OUT/agent.exit.tmp" "$FACTORY_CTL_OUT/agent.exit" 2>/dev/null || true
fi
exit "$STATUS"
