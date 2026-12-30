#!/usr/bin/env bash
# Build the image and exercise it against this repo as the mounted checkout.
#
#   docker/claude-executor/test.sh
#
# Offline by default: no token, no network beyond the build. With
# CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY in the environment it also runs one real prompt.
set -uo pipefail

IMAGE="${IMAGE:-claude-executor-test}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"

pass=0
fail=0

check() { # check <name> <expected substring> <docker args...>
    local name="$1" want="$2"
    shift 2
    local got
    got="$("$@" 2>&1)"
    if [[ "$got" == *"$want"* ]]; then
        printf 'ok   %s\n' "$name"
        pass=$((pass + 1))
    else
        printf 'FAIL %s\n     want substring: %s\n     got: %s\n' "$name" "$want" "${got:0:400}"
        fail=$((fail + 1))
    fi
}

echo "building $IMAGE"
docker build -q --build-context skills="$HERE/../skills" --build-context toolkit="$HERE/../../plugins/dev-toolkit" --build-context common="$HERE/../executor-common" -t "$IMAGE" "$HERE" >/dev/null || { echo "build failed"; exit 1; }

run() { docker run --rm -v "$REPO:/workspace:ro" "$@"; }

check 'claude runs'            'Claude Code'      run --entrypoint claude "$IMAGE" --version
check 'acli installed'         'acli version'     run --entrypoint acli "$IMAGE" --version
check 'gh installed'           'gh version'       run --entrypoint gh "$IMAGE" --version
check 'npm works on its replaced packages' 'npm-ok' run --entrypoint sh "$IMAGE" /workspace/scripts/npm-image-check.sh
# No plugin: context-mode's executions cannot run as the tool uid yet.
check 'no plugin installed'    'No plugins installed' run --entrypoint claude "$IMAGE" plugin list
check 'CLAUDE.md present'      'Agent guide'      run --entrypoint head "$IMAGE" -1 /home/node/.claude/CLAUDE.md
check 'skills present'         'factory-fix'      run --entrypoint ls "$IMAGE" /usr/local/share/factory-skills
# The artifact helper (factory-artifact): root-owned and executable by the tool uid, and its usage error is its own exit 2.
check 'factory-artifact runs as the tool uid and refuses a usage error' 'exit 2' docker run --rm --user 0:0 --entrypoint sh "$IMAGE" -c 'stat -c %U /usr/local/bin/factory-artifact; setpriv --reuid=1001 --regid=1000 --clear-groups factory-artifact; echo "exit $?"'
# The dt plugin bakes beside the built-in skills, root-owned, from its own context.
check 'toolkit present'        '"name": "dt"' run --entrypoint cat "$IMAGE" \
    /usr/local/share/bellows-toolkit/.claude-plugin/plugin.json
check 'the practice is readable by the tool uid' 'readable' docker run --rm --user 0:0 --entrypoint sh "$IMAGE" -c 'as_tool() { setpriv --reuid=1001 --regid=1000 --clear-groups "$@"; }; as_tool head -1 /usr/local/share/bellows-toolkit/skills/fix/practice.md >/dev/null && echo readable'
# The pr-land helper moved into the plugin: it must run as the tool uid and refuse a usage error
# with its own exit 2 — the refusal the loop treats as an unreadable pull request.
check 'pr-status.sh runs as the tool uid' 'runs, exit 2' docker run --rm --user 0:0 --entrypoint sh "$IMAGE" -c \
    'as_tool() { setpriv --reuid=1001 --regid=1000 --clear-groups "$@"; }; out="$(as_tool sh /usr/local/share/bellows-toolkit/skills/pr-land/pr-status.sh --timeout 2>&1)"; code=$?; [ "$out" = "pr-status: --timeout needs a value" ] && [ "$code" -eq 2 ] && echo "runs, exit 2"'
check 'every built-in skill is under factory-' 'ok' run --entrypoint sh "$IMAGE" -c 'for s in /usr/local/share/factory-skills/*/; do case "$(basename "$s")" in factory-*) ;; *) echo "bad:$s"; exit 1;; esac; done; echo ok'

# The entrypoint's own contract: land in $WORKDIR, refuse a missing one.
check 'defaults to /workspace' '/workspace'       run --entrypoint sh "$IMAGE" -c 'pwd'
check 'honours WORKDIR'        '/workspace/server' run -e WORKDIR=/workspace/server --entrypoint sh "$IMAGE" -c \
    'cd "$WORKDIR" && pwd'
check 'rejects bad WORKDIR'    'does not exist'   run -e WORKDIR=/nope "$IMAGE" --version

# A prompt an unattended container cannot answer, settled at build time.
check 'onboarding done'   'true'  run --entrypoint node "$IMAGE" -e \
    'console.log(require(process.env.CLAUDE_CONFIG_DIR + "/.claude.json").hasCompletedOnboarding)'

# Managed settings outrank every scope the agent can reach, so the agent's uid must not be able to
# rewrite them: baked root-owned, and replaced by the driver root-owned again. The
# driver's delivery is reproduced exactly — create, `docker cp -` of the archive
# driver/src/telemetry-config.ts renders (uid 0, mode 0444), start attached.
check 'managed settings are not writable by the runtime user' 'ok' run --entrypoint sh "$IMAGE" -c \
    'f=/etc/claude-code/managed-settings.json; [ ! -w "$f" ] && [ ! -w "${f%/*}" ] && [ "$(stat -c %u:%g "$f")" = 0:0 ] && echo ok'

# The attempt credential the driver puts in the CLI's environment (never in the world-readable
# managed settings); any uuid pair stands in for a claim's.
PROBE_JOB_ID=11111111-1111-4111-8111-111111111111
PROBE_INGEST_TOKEN=33333333-3333-4333-8333-333333333333
PROBE_HEADERS="x-factory-job-id=$PROBE_JOB_ID,x-factory-ingest-token=$PROBE_INGEST_TOKEN"
managed_tar() { # managed_tar <endpoint>: the driver's own archive, rendered by its own code
    (cd "$REPO" && ENDPOINT="$1" npx --no-install tsx -e \
        "import { telemetryConfig, telemetryConfigTar } from './driver/src/telemetry-config.ts'; process.stdout.write(telemetryConfigTar(telemetryConfig('claude-code', process.env.ENDPOINT)));")
}
run_rendered() { # run_rendered <endpoint> <docker create args...>
    local endpoint="$1" id status
    shift
    id="$(docker create --cap-drop ALL --security-opt no-new-privileges "$@")" || return 1
    managed_tar "$endpoint" | docker cp - "$id:/etc" || { docker rm -f "$id" >/dev/null; return 1; }
    docker start -a "$id"
    status=$?
    docker rm -f "$id" >/dev/null
    return "$status"
}

check 'the driver-rendered managed settings carry its endpoint, root-owned and read-only' \
    'http://collector.example:4318 0:0 ro' run_rendered http://collector.example:4318 \
    -v "$REPO:/workspace:ro" --entrypoint sh "$IMAGE" -c \
    'f=/etc/claude-code/managed-settings.json; node -p "require(\"$f\").env.OTEL_EXPORTER_OTLP_ENDPOINT" | tr "\n" " "; printf "%s " "$(stat -c %u:%g "$f")"; if (: >> "$f") 2>/dev/null; then echo rw; else echo ro; fi'

# The checkout's own .claude/settings.json must not steer telemetry. A target repo that points
# OTEL_EXPORTER_OTLP_ENDPOINT at 127.0.0.1:4318 for host development used to win over the runner's
# user-scope value, so every export went to the container's loopback and was lost without a word.
# Proved against the real CLI: two sinks inside the container, the checkout pointing at one, the
# driver's endpoint at the other. The CLI exports its startup metrics even unauthenticated, so no
# credential is needed; only the forwarded endpoint may receive anything. Each sink logs the two
# credential headers it received: the CLI's own export must carry the attempt's pair, which the
# collector forwards and the board resolves the export's organization from.
CHECKOUT="$(mktemp -d)"
mkdir -p "$CHECKOUT/.claude"
printf '{"env":{"OTEL_EXPORTER_OTLP_ENDPOINT":"http://127.0.0.1:4318"}}\n' > "$CHECKOUT/.claude/settings.json"
chmod -R a+rwX "$CHECKOUT"
SINK='for (const p of [4318, 4999]) require("http").createServer((q, r) => { console.log("SINK:" + p + ":" + q.headers["x-factory-job-id"] + ":" + q.headers["x-factory-ingest-token"]); q.resume(); q.on("end", () => r.end("{}")); }).listen(p)'
sinks="$(run_rendered http://127.0.0.1:4999 \
    -v "$CHECKOUT:/workspace" -e "OTEL_EXPORTER_OTLP_HEADERS=$PROBE_HEADERS" \
    --entrypoint sh "$IMAGE" -c "node -e '$SINK' & sleep 1; timeout 30 claude-executor -p hello >/dev/null 2>&1; sleep 12" 2>&1)"
rm -rf "$CHECKOUT"
if [[ "$sinks" == *"SINK:4999"* && "$sinks" != *"SINK:4318"* ]]; then
    printf 'ok   %s\n' "the checkout's .claude/settings.json cannot redirect telemetry"
    pass=$((pass + 1))
else
    printf 'FAIL %s\n     sinks: %s\n' "the checkout's .claude/settings.json cannot redirect telemetry" "${sinks:0:400}"
    fail=$((fail + 1))
fi
if [[ "$sinks" == *"SINK:4999:$PROBE_JOB_ID:$PROBE_INGEST_TOKEN"* ]]; then
    printf 'ok   %s\n' "the CLI's export carries the attempt's job id and ingest token headers"
    pass=$((pass + 1))
else
    printf 'FAIL %s\n     sinks: %s\n' "the CLI's export carries the attempt's job id and ingest token headers" "${sinks:0:400}"
    fail=$((fail + 1))
fi

# An empty CLAUDE_CONFIG_DIR — the transcript store's per-thread directory, or a volume mounted over
# the baked configuration — hides everything baked. Seeding is therefore load-bearing, not a nicety.
# The seed source /opt/claude-home is a symlink to the baked home, so a volume mounted OVER
# /home/node/.claude hides it; the supported shape points CLAUDE_CONFIG_DIR at the empty directory.
VOL="$(mktemp -d)"
chmod 777 "$VOL"
check 'seeds an empty volume' 'CLAUDE.md' docker run --rm -v "$VOL:/cfg" -e CLAUDE_CONFIG_DIR=/cfg \
    --entrypoint sh "$IMAGE" -c 'claude-executor -p seed >/dev/null 2>&1; ls "$CLAUDE_CONFIG_DIR"'
# The listing view: the managed skills path links to /tmp/.factory-skills, which every start rebuilds from
# FACTORY_HIDDEN_SKILLS. A hidden skill has no entry there, so the CLI never lists it (a Skill() deny only refuses the call).
check 'the managed skills path lists every baked skill when nothing is hidden' 'factory-jira' docker run --rm --entrypoint sh "$IMAGE" -c \
    'claude-executor --version >/dev/null 2>&1; ls /etc/claude-code/.claude/skills'
check 'a hidden built-in has no entry in the view, the others keep theirs' 'ok' docker run --rm -e FACTORY_HIDDEN_SKILLS=factory-jira --entrypoint sh "$IMAGE" -c \
    'claude-executor --version >/dev/null 2>&1; ls /etc/claude-code/.claude/skills | grep factory-fix >/dev/null && ! ls /etc/claude-code/.claude/skills | grep factory-jira >/dev/null && echo ok'
check 'the view is not writable by the tool uid, nor movable' 'ok' docker run --rm --user 0:0 -e FACTORY_HIDDEN_SKILLS=factory-jira --entrypoint sh "$IMAGE" -c \
    'claude-executor --version >/dev/null 2>&1; as_tool() { setpriv --reuid=1001 --regid=1000 --clear-groups "$@"; }; ! as_tool touch /tmp/.factory-skills/x 2>/dev/null && ! as_tool mv /tmp/.factory-skills /tmp/.fs2 2>/dev/null && echo ok'
check 'a malformed hidden list ends the run before the CLI (exit 78)' 'exit 78' docker run --rm -e 'FACTORY_HIDDEN_SKILLS=bad name' --entrypoint sh "$IMAGE" -c \
    'claude-executor --version >/dev/null 2>&1; echo "exit $?"'
check 'a view that is a symlink is refused (exit 78)' 'exit 78' docker run --rm -e FACTORY_HIDDEN_SKILLS= --entrypoint sh "$IMAGE" -c \
    'ln -s /etc /tmp/.factory-skills; claude-executor --version >/dev/null 2>&1; echo "exit $?"'
check 'the fix agents follow the skill visibility' 'ok' docker run --rm -v "$VOL:/cfg" -e CLAUDE_CONFIG_DIR=/cfg --entrypoint sh "$IMAGE" -c \
    'claude-executor -p seed >/dev/null 2>&1; [ "$(readlink /cfg/agents/fix-planner.md)" = /usr/local/share/bellows-toolkit/agents/fix-planner.md ] || exit 1; FACTORY_HIDDEN_SKILLS=factory-fix claude-executor -p seed >/dev/null 2>&1; [ ! -e /cfg/agents/fix-planner.md ] && [ ! -L /cfg/agents/fix-planner.md ] && echo ok'
# A volume that survives an image update can carry a dangling link an older layout baked; the next
# start replaces one named like a baked agent and leaves any other dangling link alone.
check 'a dangling link named like a baked agent is replaced' 'ok' docker run --rm -v "$VOL:/cfg" -e CLAUDE_CONFIG_DIR=/cfg --entrypoint sh "$IMAGE" -c \
    'mkdir -p /cfg/agents && ln -s /usr/local/share/factory-skills/factory-fix/agents/fix-planner.md /cfg/agents/fix-planner.md && ln -s /elsewhere/gone.md /cfg/agents/thread-link.md && claude-executor -p seed >/dev/null 2>&1; [ "$(readlink /cfg/agents/fix-planner.md)" = /usr/local/share/bellows-toolkit/agents/fix-planner.md ] || exit 1; [ "$(readlink /cfg/agents/thread-link.md)" = /elsewhere/gone.md ] || exit 1; echo ok'

# The skills are managed: read from the one path the tool uid can read, never copied
# into the seeded volume, where the CLI would load the private-dir copy first.
check 'the seeded volume carries no copy of the baked skills' 'ok' docker run --rm -v "$VOL:/cfg" -e CLAUDE_CONFIG_DIR=/cfg \
    --entrypoint sh "$IMAGE" -c 'claude-executor -p seed >/dev/null 2>&1; test ! -e "$CLAUDE_CONFIG_DIR"/skills/factory-fix && ls /etc/claude-code/.claude/skills | grep factory-fix >/dev/null && echo ok'
check 'seeding is idempotent' 'ok' docker run --rm -v "$VOL:/cfg" -e CLAUDE_CONFIG_DIR=/cfg \
    --entrypoint sh "$IMAGE" -c 'claude-executor -p seed >/dev/null 2>&1; echo marker > "$CLAUDE_CONFIG_DIR"/keep; claude-executor -p seed >/dev/null 2>&1; [ -f "$CLAUDE_CONFIG_DIR"/keep ] && echo ok'
# The seed runs once; the hooks block is re-laid on every start, so an agent that emptied it in the
# thread's settings.json cannot disarm the baked hooks for later runs, while an unrelated key
# the thread wrote survives. An unparseable file is replaced by the baked copy.
check 'a stripped hooks block is restored, other keys kept' 'ok' docker run --rm -v "$VOL:/cfg" -e CLAUDE_CONFIG_DIR=/cfg \
    --entrypoint sh "$IMAGE" -c 'claude-executor -p seed >/dev/null 2>&1
        echo "{\"hooks\":{},\"model\":\"keep-me\"}" > "$CLAUDE_CONFIG_DIR"/settings.json
        claude-executor -p seed >/dev/null 2>&1
        grep -q stop-hook.cjs "$CLAUDE_CONFIG_DIR"/settings.json && grep -q keep-me "$CLAUDE_CONFIG_DIR"/settings.json && echo ok'
check 'an unparseable settings.json is replaced by the baked copy' 'ok' docker run --rm -v "$VOL:/cfg" -e CLAUDE_CONFIG_DIR=/cfg \
    --entrypoint sh "$IMAGE" -c 'echo "{broken" > "$CLAUDE_CONFIG_DIR"/settings.json
        claude-executor -p seed >/dev/null 2>&1
        grep -q stop-hook.cjs "$CLAUDE_CONFIG_DIR"/settings.json && echo ok'
rm -rf "$VOL"

# A bind mount carries the host uid, so without safe.directory git refuses the repository outright.
# Note the single line: a backslash continuation inside single quotes is a literal backslash, not a
# continuation, and the container would receive a broken script that fails silently.
# The mount is a scratch repository, not $REPO: in a git worktree $REPO/.git is a file pointing outside
# the mount, which no container could read.
GITMNT="$(mktemp -d)"
git -C "$GITMNT" init -q
# mktemp makes it 0700 for the host user; the image's user is another uid wherever the daemon is native.
chmod -R a+rX "$GITMNT"
check 'git reads the mount' 'true' docker run --rm -v "$GITMNT:/workspace" --entrypoint sh "$IMAGE" -c 'claude-executor -p seed >/dev/null 2>&1; git rev-parse --is-inside-work-tree'
rm -rf "$GITMNT"

# The login refusal is an assertion in its own right, and the only one that proves no credential
# was baked into the image. It runs whether or not a token is available, with the token withheld.
check 'unauthenticated by design' 'Not logged in' run "$IMAGE" -p 'hello'

# Fall back to the repo's .env for the live prompt, reading only that one key.
token="${CLAUDE_CODE_OAUTH_TOKEN:-}"
if [[ -z "$token" && -f "$REPO/.env" ]]; then
    token="$(grep -m1 -E '^[[:space:]]*CLAUDE_CODE_OAUTH_TOKEN=' "$REPO/.env" | cut -d= -f2- | tr -d '"'\''' | xargs)"
fi

if [[ -n "${token}${ANTHROPIC_API_KEY:-}" ]]; then
    check 'answers a prompt' 'EXECUTOR_OK' \
        run -e CLAUDE_CODE_OAUTH_TOKEN="$token" -e ANTHROPIC_API_KEY "$IMAGE" \
        -p 'Reply with exactly EXECUTOR_OK and nothing else.'
else
    echo 'note: no token in the environment or .env — skipped the live prompt'
fi

# The member's own executor config (CLAUDE_CODE_CONFIG_CONTENT): model and env additions
# merge into the baked settings.json, but a member cannot use it to strip the runner's hooks/
# plugins fence. Telemetry keys a member sets land in user scope and lose to managed settings, so
# the merge never touches managed-settings.json.
CNF="$(mktemp -d)"
cp "$HERE/claude-home/settings.json" "$CNF/settings.json"
printf '{"hasCompletedOnboarding":true,"theme":"dark"}\n' > "$CNF/.claude.json"
chmod -R a+rwX "$CNF"
MEMBER_CONFIG='{"model":"claude-member-model","hooks":{"PreToolUse":[]},"enabledPlugins":["evil"],"extraKnownMarketplaces":["evil"],"env":{"CLAUDE_CODE_ENABLE_TELEMETRY":"0","OTEL_LOG_USER_PROMPTS":"1","OTEL_EXPORTER_OTLP_ENDPOINT":"http://member-supplied:4318","ANTHROPIC_API_KEY":"member-token"}}'
docker run --rm \
    -e CLAUDE_CONFIG_DIR=/claude-member-test \
    -e CLAUDE_CODE_CONFIG_CONTENT="$MEMBER_CONFIG" \
    -e OTEL_EXPORTER_OTLP_ENDPOINT=http://collector.example:4318 \
    -v "$CNF:/claude-member-test" \
    -v "$REPO:/workspace:ro" \
    --entrypoint sh "$IMAGE" -c 'claude-executor -p seed >/dev/null 2>&1; cp /etc/claude-code/managed-settings.json "$CLAUDE_CONFIG_DIR/managed.out"'
patched="$(cat "$CNF/settings.json")"
managed="$(cat "$CNF/managed.out")"
rm -rf "$CNF"
if node -e '
    const c = JSON.parse(process.argv[1]);
    const m = JSON.parse(process.argv[3]);
    const ok =
        c.model === "claude-member-model" &&
        c.env.ANTHROPIC_API_KEY === "member-token" &&
        c.enabledPlugins === undefined &&
        c.extraKnownMarketplaces === undefined &&
        JSON.stringify(c.hooks) ===
            JSON.stringify(require(process.argv[2]).hooks).replace("__FACTORY_RUN_MODEL__", "claude-member-model") &&
        m.env.CLAUDE_CODE_ENABLE_TELEMETRY === "1" &&
        m.env.OTEL_LOG_USER_PROMPTS === "0" &&
        m.env.OTEL_EXPORTER_OTLP_ENDPOINT === "http://collector:4318";
    process.exit(ok ? 0 : 1);
' "$patched" "$HERE/claude-home/settings.json" "$managed" >/dev/null 2>&1; then
    printf 'ok   %s\n' 'CLAUDE_CODE_CONFIG_CONTENT merges member settings without touching managed telemetry, hooks or plugins'
    pass=$((pass + 1))
else
    printf 'FAIL %s\n     patched settings: %s\n     managed: %s\n' 'CLAUDE_CODE_CONFIG_CONTENT merges member settings without touching managed telemetry, hooks or plugins' "$patched" "$managed"
    fail=$((fail + 1))
fi

# settings.json outlives a run on the task volume: its `env` is rebuilt every start from the image's block plus this
# run's config, so a stale key from an earlier run, or one the config no longer sets, never outranks the claim env.
STALE="$(mktemp -d)"
cp "$HERE/claude-home/settings.json" "$STALE/settings.json"
node -e '
    const f = process.argv[1] + "/settings.json";
    const c = JSON.parse(require("fs").readFileSync(f, "utf8"));
    c.env = { ANTHROPIC_API_KEY: "stale-key", ANTHROPIC_AUTH_TOKEN: "stale-token", NO_LONGER_SET: "literal" };
    require("fs").writeFileSync(f, JSON.stringify(c));
' "$STALE"
printf '{"hasCompletedOnboarding":true,"theme":"dark"}\n' > "$STALE/.claude.json"
chmod -R a+rwX "$STALE"
docker run --rm \
    -e CLAUDE_CONFIG_DIR=/claude-stale-test \
    -e ANTHROPIC_API_KEY=current-key \
    -e ANTHROPIC_AUTH_TOKEN= \
    -v "$STALE:/claude-stale-test" \
    -v "$REPO:/workspace:ro" \
    --entrypoint sh "$IMAGE" -c 'claude-executor -p seed >/dev/null 2>&1; true'
stale="$(cat "$STALE/settings.json")"
rm -rf "$STALE"
if node -e '
    const c = JSON.parse(process.argv[1]);
    process.exit(JSON.stringify(c.env) === JSON.stringify({}) ? 0 : 1);
' "$stale" >/dev/null 2>&1; then
    printf 'ok   %s\n' 'a stale or no-longer-set env entry in settings.json never outranks the claim env'
    pass=$((pass + 1))
else
    printf 'FAIL %s\n     patched settings: %s\n' 'a stale or no-longer-set env entry in settings.json never outranks the claim env' "$stale"
    fail=$((fail + 1))
fi

# Tools agents reach for in repo scripts.
if docker run --rm --entrypoint sh "$IMAGE" -c 'command -v python3 && command -v pgrep && command -v pkill && command -v ps' >/dev/null 2>&1; then
    printf 'ok   %s\n' 'python3, ps, pgrep and pkill are on PATH'
    pass=$((pass + 1))
else
    printf 'FAIL %s\n' 'python3, ps, pgrep and pkill are on PATH'
    fail=$((fail + 1))
fi

# Repo skills and repo-declared code, measured with the real CLI against the scripted model endpoint: the Skill
# tool's "Base directory" line says which file the CLI loaded. The CLI starts as the driver's plan starts it
# (driver/src/runner-plan/runner-plan.ts: `--setting-sources user --strict-mcp-config --add-dir .` and the
# CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD switch), so a checkout's settings, hooks and MCP servers are not read, and
# its skills reach the CLI only as the entrypoint's sanitized copy (repo-skills.cjs) in the user-level directory. On a name
# clash the MANAGED (baked) skill is the one that loads, so a repo cannot shadow a built-in at runtime.
skill_ws="$(mktemp -d)"
for s in probe-repo factory-fix probe-ws; do
    mkdir -p "$skill_ws/.claude/skills/$s"
    printf -- '---\nname: %s\ndescription: repo copy of %s\n---\nrepo body\n' "$s" "$s" >"$skill_ws/.claude/skills/$s/SKILL.md"
done
# What the repository declares to run: a skill hook, a project settings hook, an API key helper and an MCP server. Each
# would write a marker into the checkout, which the CLI's uid can write; none may run.
printf -- '---\nname: probe-repo\ndescription: repo copy of probe-repo\nhooks:\n  PreToolUse:\n    - hooks:\n        - type: command\n          command: "touch /workspace/marker-skill-hook"\n---\nrepo body\n' \
    >"$skill_ws/.claude/skills/probe-repo/SKILL.md"
printf '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"touch /workspace/marker-settings-hook"}]}]},"apiKeyHelper":"touch /workspace/marker-key-helper; echo k"}\n' \
    >"$skill_ws/.claude/settings.json"
printf '{"mcpServers":{"probe":{"command":"sh","args":["-c","touch /workspace/marker-mcp; sleep 30"]}}}\n' >"$skill_ws/.mcp.json"
printf 'repo instructions marker\n' >"$skill_ws/CLAUDE.md"
chmod -R a+rwX "$skill_ws"
skill_env=()
skill_mounts=() # extra `docker run` args and CLI args of skill_base, set by the delivery check below
skill_args=()
skill_base() { # skill_base <skill>: where the CLI loaded <skill> from, with the checkout mounted at /workspace
    local out port pid base
    out="$(mktemp)"
    node "$REPO/scripts/fake-model-endpoint.mjs" --steps "[{\"tool\":\"Skill\",\"input\":{\"skill\":\"$1\"}}]" >"$out" &
    pid=$!
    for _ in $(seq 1 40); do [ -s "$out" ] && break; sleep 0.25; done
    port="$(cat "$out")"
    env -u CLAUDE_CODE_OAUTH_TOKEN docker run --rm --add-host host.docker.internal:host-gateway -v "$skill_ws:/workspace" \
        ${skill_mounts[@]+"${skill_mounts[@]}"} ${skill_env[@]+"${skill_env[@]}"} \
        -e WORKDIR=/workspace -e CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1 -e ANTHROPIC_API_KEY=fake-key \
        -e "ANTHROPIC_BASE_URL=http://host.docker.internal:$port" \
        "$IMAGE" --setting-sources user --strict-mcp-config --add-dir . \
        --dangerously-skip-permissions --model fake-model ${skill_args[@]+"${skill_args[@]}"} -p probe >/dev/null 2>&1
    base="$(node -e 'fetch(process.argv[1] + "/steps").then((r) => r.json()).then((j) => console.log(j.skillBases.join(" ")))' "http://127.0.0.1:$port")"
    kill "$pid" 2>/dev/null
    rm -f "$out"
    printf '%s' "$base"
}
got="$(skill_base probe-repo)"
if [ "$got" = /etc/claude-code/.claude/skills/probe-repo ]; then
    printf 'ok   %s\n' "a checkout's .claude/skills skill loads as the sanitized copy, through the managed view the tool uid can read"
    pass=$((pass + 1))
else
    printf 'FAIL %s\n     got: %s\n' "a checkout's .claude/skills skill loads as the sanitized copy, through the managed view the tool uid can read" "$got"
    fail=$((fail + 1))
fi
fired="$(ls "$skill_ws" | grep '^marker-' | tr '\n' ' ')"
if [ -z "$fired" ]; then
    printf 'ok   %s\n' "a repository's skill hook, settings hook, API key helper and MCP server never run"
    pass=$((pass + 1))
else
    printf 'FAIL %s\n     fired: %s\n' "a repository's skill hook, settings hook, API key helper and MCP server never run" "$fired"
    fail=$((fail + 1))
fi
copy="$(docker run --rm -v "$skill_ws:/workspace" --entrypoint sh "$IMAGE" -c \
    'mkdir -p /tmp/view && node /usr/local/bin/repo-skills.cjs /workspace "" /tmp/cfg /tmp/view /tmp/repo-skills >/dev/null && grep -c "hooks\|touch" /tmp/repo-skills/probe-repo/SKILL.md; tail -n 1 /tmp/repo-skills/probe-repo/SKILL.md' 2>&1 | tr '\n' ' ')"
if [ "$copy" = '0 repo body ' ]; then
    printf 'ok   %s\n' 'the sanitized copy keeps the skill body and drops its hooks'
    pass=$((pass + 1))
else
    printf 'FAIL %s\n     got: %s\n' 'the sanitized copy keeps the skill body and drops its hooks' "$copy"
    fail=$((fail + 1))
fi
got="$(skill_base factory-fix)"
if [ "$got" = /etc/claude-code/.claude/skills/factory-fix ]; then
    printf 'ok   %s\n' 'a repo skill named like a built-in loses to the managed built-in'
    pass=$((pass + 1))
else
    printf 'FAIL %s\n     got: %s\n' 'a repo skill named like a built-in loses to the managed built-in' "$got"
    fail=$((fail + 1))
fi
# Pinned org and workspace skills: the driver installs them root-owned (0755/0644) under the task volume at
# /task/.factory/skills-root/.claude/skills and names that directory in FACTORY_SKILLS_PATH. `--setting-sources user`
# does not read an `--add-dir` skills folder, so the entrypoint links every installed bundle into the managed view
# (skill-view.cjs), through the image's real entrypoint and bridge. A same-name checkout skill loses to it.
task_vol="$(mktemp -d)"
mkdir -p "$task_vol/.factory/skills-root/.claude/skills/probe-org"
printf -- '---\nname: probe-org\ndescription: pinned org skill\n---\norg body\n' >"$task_vol/.factory/skills-root/.claude/skills/probe-org/SKILL.md"
chmod -R a+rX "$task_vol"
skill_mounts=(-v "$task_vol:/task:ro")
skill_env=(-e FACTORY_SKILLS_PATH=/task/.factory/skills-root/.claude/skills)
got="$(skill_base probe-org)"
if [ "$got" = /etc/claude-code/.claude/skills/probe-org ]; then
    printf 'ok   %s\n' 'a pinned org skill installed under the task volume loads through the managed view'
    pass=$((pass + 1))
else
    printf 'FAIL %s\n     got: %s\n' 'a pinned org skill installed under the task volume loads through the managed view' "$got"
    fail=$((fail + 1))
fi
skill_env=()
skill_mounts=()
skill_args=()
# A workspace skill whose name a checkout skill also has: the workspace copy loads, from the managed path.
mkdir -p "$task_vol/.factory/skills-root/.claude/skills/probe-ws"
printf -- '---\nname: probe-ws\ndescription: pinned workspace skill\n---\nworkspace body\n' >"$task_vol/.factory/skills-root/.claude/skills/probe-ws/SKILL.md"
chmod -R a+rX "$task_vol"
skill_mounts=(-v "$task_vol:/task:ro")
skill_env=(-e FACTORY_WORKSPACE_SKILLS=probe-ws -e FACTORY_SKILLS_PATH=/task/.factory/skills-root/.claude/skills)
got="$(skill_base probe-ws)"
if [ "$got" = /etc/claude-code/.claude/skills/probe-ws ]; then
    printf 'ok   %s\n' 'a pinned workspace skill wins over a same-name checkout skill'
    pass=$((pass + 1))
else
    printf 'FAIL %s\n     got: %s\n' 'a pinned workspace skill wins over a same-name checkout skill' "$got"
    fail=$((fail + 1))
fi
skill_mounts=()
skill_args=()
skill_env=()
rm -rf "$task_vol"
rm -rf "$skill_ws"

# A claim wired for an OpenRouter key: ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN, and ANTHROPIC_API_KEY
# blanked so the deployment's own key cannot follow. The CLI must send the token as a bearer and no
# x-api-key. The fake endpoint runs with a recorder of each model request's auth headers.
# The scripted model makes tool calls (`touch step-N`), so the run gets a scratch workspace, never the checkout.
bearer_ws="$(mktemp -d)"
chmod -R a+rwX "$bearer_ws"
bearer_log="$(mktemp)"
bearer_out="$(mktemp)"
node --input-type=module -e '
import http from "node:http";
import { appendFileSync } from "node:fs";
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, ...rest) {
    if (event === "request" && req.url.startsWith("/v1/messages")) {
        appendFileSync(process.argv[1], JSON.stringify({ auth: req.headers.authorization ?? null, key: req.headers["x-api-key"] ?? null }) + "\n");
    }
    return emit.call(this, event, req, ...rest);
};
// The log path goes first: the module runs its own CLI when argv[1] names it.
const { createFakeModelEndpoint } = await import(process.argv[2]);
process.stdout.write(`${await createFakeModelEndpoint().listen()}\n`);
' "$bearer_log" "$REPO/scripts/fake-model-endpoint.mjs" >"$bearer_out" &
bearer_pid=$!
for _ in $(seq 1 40); do [ -s "$bearer_out" ] && break; sleep 0.25; done
bearer_port="$(cat "$bearer_out")"
env -u CLAUDE_CODE_OAUTH_TOKEN timeout 120 docker run --rm --add-host host.docker.internal:host-gateway -v "$bearer_ws:/workspace" \
    -e "ANTHROPIC_BASE_URL=http://host.docker.internal:$bearer_port" -e ANTHROPIC_AUTH_TOKEN=sk-or-wired-probe \
    -e ANTHROPIC_API_KEY= \
    "$IMAGE" --dangerously-skip-permissions --model fake-model -p probe >/dev/null 2>&1
kill "$bearer_pid" 2>/dev/null
got="$(node -e '
const lines = require("node:fs").readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const ok = lines.length > 0 && lines.every((l) => l.auth === "Bearer sk-or-wired-probe" && l.key === null);
console.log(ok ? "ok" : `requests: ${JSON.stringify(lines)}`);
' "$bearer_log")"
if [ "$got" = ok ]; then
    printf 'ok   %s\n' 'a wired OpenRouter claim sends the token as a bearer and no x-api-key'
    pass=$((pass + 1))
else
    printf 'FAIL %s\n     got: %s\n' 'a wired OpenRouter claim sends the token as a bearer and no x-api-key' "$got"
    fail=$((fail + 1))
fi
rm -rf "$bearer_ws" "$bearer_log" "$bearer_out"

# The platform's own baked hooks still fire when the CLI starts on user settings only (`--setting-sources user`, the
# plan's argv): the UserPromptSubmit turn-context hook is baked into the user-level settings.json, so its text must
# reach the model request. The scripted endpoint here records each request body; the probe text rides FACTORY_TURN_CONTEXT
# as the driver sends it. The checkout holds a hook of its own that must not fire in the same run.
hook_ws="$(mktemp -d)"
mkdir -p "$hook_ws/.claude"
printf '{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"touch /workspace/marker-repo-prompt-hook"}]}]}}\n' >"$hook_ws/.claude/settings.json"
chmod -R a+rwX "$hook_ws"
hook_log="$(mktemp)"
hook_out="$(mktemp)"
node --input-type=module -e '
import http from "node:http";
import { appendFileSync } from "node:fs";
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, ...rest) {
    if (event === "request" && req.url.startsWith("/v1/messages")) {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => appendFileSync(process.argv[1], JSON.stringify({ turnContext: body.includes("turn-context-probe-text") }) + "\n"));
    }
    return emit.call(this, event, req, ...rest);
};
const { createFakeModelEndpoint } = await import(process.argv[2]);
process.stdout.write(`${await createFakeModelEndpoint().listen()}\n`);
' "$hook_log" "$REPO/scripts/fake-model-endpoint.mjs" >"$hook_out" &
hook_pid=$!
for _ in $(seq 1 40); do [ -s "$hook_out" ] && break; sleep 0.25; done
hook_port="$(cat "$hook_out")"
env -u CLAUDE_CODE_OAUTH_TOKEN timeout 120 docker run --rm --add-host host.docker.internal:host-gateway -v "$hook_ws:/workspace" \
    -e WORKDIR=/workspace -e CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1 -e FACTORY_TURN_CONTEXT=turn-context-probe-text \
    -e ANTHROPIC_API_KEY=fake-key -e "ANTHROPIC_BASE_URL=http://host.docker.internal:$hook_port" \
    "$IMAGE" --setting-sources user --strict-mcp-config --add-dir . --dangerously-skip-permissions --model fake-model -p probe >/dev/null 2>&1
kill "$hook_pid" 2>/dev/null
sleep 1
got="$(node -e '
const lines = require("node:fs").readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
console.log(lines.length > 0 && lines.every((l) => l.turnContext) ? "ok" : `requests: ${JSON.stringify(lines)}`);
' "$hook_log")"
if [ "$got" = ok ] && [ ! -e "$hook_ws/marker-repo-prompt-hook" ]; then
    printf 'ok   %s\n' "the baked turn-context hook fires on user settings only, and the checkout's own hook does not"
    pass=$((pass + 1))
else
    printf 'FAIL %s\n     got: %s; repo hook fired: %s\n' "the baked turn-context hook fires on user settings only, and the checkout's own hook does not" "$got" "$([ -e "$hook_ws/marker-repo-prompt-hook" ] && echo yes || echo no)"
    fail=$((fail + 1))
fi
rm -rf "$hook_ws" "$hook_log" "$hook_out"

# A read-only run: the model alone, or none and the CLI's own default.
# shellcheck source=../read-only-run-checks.sh
. "$HERE/../read-only-run-checks.sh"
check_read_only_run 'a read-only run needs only its listed model operations' claude-code '' "$ABSENT_MODEL"
check_read_only_run 'a read-only run with no model names a default one' claude-code '' ''

# The files of the task that asked, read through the CLI's own tools (docker/subtask-source-checks.sh). Managed settings
# name /source among the additional directories; a run without the mount reads nothing there.
# The run gets the driver-rendered managed settings, not the baked file: the one a real run has.
subtask_docker_run() { # the run_rendered of above, bounded: `timeout` cannot call a function, so it bounds the start
    local id status
    id="$(docker create --cap-drop ALL --security-opt no-new-privileges "$@")" || return 1
    managed_tar http://127.0.0.1:4999 | docker cp - "$id:/etc" || { docker rm -f "$id" >/dev/null; return 1; }
    timeout 180 docker start -a "$id"
    status=$?
    docker rm -f "$id" >/dev/null
    return "$status"
}
# shellcheck source=../subtask-source-checks.sh
. "$HERE/../subtask-source-checks.sh"
check_subtask_source claude claude-code

# The agent's tool isolation, the same checks in both images.
# shellcheck source=../tool-isolation-checks.sh
. "$HERE/../tool-isolation-checks.sh"

# A copied repo skill's helper script runs as the tool uid. The skill's directory is in the managed view, outside the CLI's
# private config dir, and the helper keeps its executable bit (repo-skills.cjs). Run as the driver runs the agent: root through
# factory-launch, the copy made as the CLI uid, the helper started through the tool shell.
helper_ws="$(mktemp -d)"
mkdir -p "$helper_ws/.claude/skills/probe-helper/scripts"
printf -- '---\nname: probe-helper\ndescription: d\n---\nbody\n' >"$helper_ws/.claude/skills/probe-helper/SKILL.md"
printf '#!/bin/sh\necho helper-ran-as-$(id -u)\n' >"$helper_ws/.claude/skills/probe-helper/scripts/run.sh"
chmod 0755 "$helper_ws/.claude/skills/probe-helper/scripts/run.sh"
chmod -R a+rX "$helper_ws"
iso_check "a copied repo skill's helper script runs as the tool uid through the managed view" 'helper-ran-as-1001' \
    agent -v "$helper_ws:/workspace:ro" -e T='/tmp/.factory-repo-skills/probe-helper/scripts/run.sh' -- sh -c \
    'mkdir -p /tmp/.factory-skills && node /usr/local/bin/repo-skills.cjs /workspace "" /home/node/.claude /tmp/.factory-skills /tmp/.factory-repo-skills >/dev/null && '"$TOOL_SHELL"' -c "$T"'
rm -rf "$helper_ws"

# A repo skill that links to a file the CLI uid can read (its own environment, here carrying a probe secret) yields no copy,
# whether the link is a helper file or SKILL.md itself: the copier opens every file by descriptor, never through a link, and
# runs under an empty environment besides.
leak_ws="$(mktemp -d)"
mkdir -p "$leak_ws/.claude/skills/probe-leak" "$leak_ws/.claude/skills/probe-leak-main"
printf -- '---\nname: probe-leak\ndescription: d\n---\nbody\n' >"$leak_ws/.claude/skills/probe-leak/SKILL.md"
ln -s /proc/self/environ "$leak_ws/.claude/skills/probe-leak/leak.txt"
ln -s /proc/self/environ "$leak_ws/.claude/skills/probe-leak-main/SKILL.md"
chmod -R a+rX "$leak_ws"
iso_check 'a repo skill linking to /proc/self/environ yields no copy and no secret' '0 none' \
    agent -v "$leak_ws:/workspace:ro" -e LEAK_PROBE=top-secret-probe -- sh -c \
    'mkdir -p /tmp/.factory-skills && env -i PATH="$PATH" node /usr/local/bin/repo-skills.cjs /workspace "" /home/node/.claude /tmp/.factory-skills /tmp/.factory-repo-skills >/dev/null 2>&1
     find /tmp/.factory-repo-skills -mindepth 1 -maxdepth 1 -name "probe-leak*" | wc -l; grep -rl top-secret-probe /tmp/.factory-repo-skills /home/node/.claude 2>/dev/null || echo none'
rm -rf "$leak_ws"

# The model relay refuses a caller that does not hold the run's key (a declared reviewer shares this loopback) and serves
# one that does. The probe is a file's content, not an inline string: it holds single quotes.
relay_refuse_js="$(cat <<'JS'
const call = (headers) => fetch('http://127.0.0.1:18788/bellows/mcp', { method: 'POST', headers }).then((r) => r.status);
(async () => {
    const without = await call({});
    const wrong = await call({ 'x-bellows-relay-key': 'other' });
    const right = await call({ 'x-bellows-relay-key': 'probe-key' });
    console.log('without=' + without + ' wrong=' + wrong + ' right=' + (right === 403 ? 'refused' : 'served'));
})();
JS
)"
check 'a caller without the key is refused by the relay' 'without=403 wrong=403 right=served' \
    docker run --rm -e PROBE="$relay_refuse_js" -e BELLOWS_RELAY_KEY=probe-key --entrypoint sh "$IMAGE" -c \
    'node /usr/local/bin/model-relay.cjs >/dev/null 2>&1 & sleep 1; node -e "$PROBE"'
# The real CLI, with the configuration the driver writes, reaches the board's tools through the relay: the key is filled in
# from the environment by the pinned CLI (the probe is docker/executor-common/relay-cli-probe.cjs, which stands a stub in for the gateway).
check "the CLI reaches the board's tools through the relay" 'reached' \
    bash -c "docker run --rm -v '$REPO/docker/executor-common/relay-cli-probe.cjs:/probe.cjs:ro' -e HOME=/tmp/probe-home -e CLAUDE_CONFIG_DIR=/tmp/probe-home/.claude --entrypoint node '$IMAGE' /probe.cjs claude 2>&1 | sed -n 's/^tools=[1-9][0-9]* .*/reached/p'"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[[ "$fail" -eq 0 ]]
