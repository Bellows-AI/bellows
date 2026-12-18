if selected_phase credential-canary; then
begin_phase credential-canary
# --- The credential canary --------------------------------------------------------------
#
# "Agents get access, never keys", asserted. A distinct canary value is planted for every credential class
# (scripts/credential-canary.mjs): no model key reaches a runner (the gateway holds them), so the runner env
# carries the OTLP header and a member's own secret; the provider key is planted only inside OpenCode's inline
# config, as a leak the ratchet must not list, and the GitHub token is what a stand-in board answers on the
# credential route. The real CLI image then runs under the driver's agent flags
# against the scripted model endpoint, and the probe runs twice inside it: as the tool uid (a scripted Bash
# step) and as the CLI's own uid (docker exec while the tool step waits). Each probe reads the env,
# every /proc/*/environ, every readable file under the places a planted value could land, `git credential fill`
# for github.com and the GitHub helper's stdout. The verdict is the ratchet (scripts/credential-canary.ratchet):
# an exposure it does not list fails, and a listed one that is gone fails until it is removed.
# The reviewer and gate containers are group members the driver creates; their env is pinned in driver/test/base-branch-executors.test.ts.

echo
echo '# credential canary (planted credentials, probed from the CLI uid and the tool uid)'

CANARY_FLAGS=(--user 0:0 --cap-drop ALL --cap-add SETUID --cap-add SETGID --security-opt no-new-privileges)
# Where a planted value could land; /usr, /lib and /bin are the image's own layers.
CANARY_ROOTS=/workspace,/factory,/home,/tmp,/run,/etc,/var,/opt,/mnt,/srv
CANARY_HELPER='gh auth token'

canary_lane() { # canary_lane <claude|opencode>
    local cli="$1" image="$1-executor" name="canary-$1" board_pid fake_pid board_port port status
    local dir="$work/$name" canaries="$work/$name.canaries.json" cname="lane-agent-$RUN_ID-canary-$1" key steps until agent_pid verdicts
    if ! docker image inspect "$image" >/dev/null 2>&1; then
        bad "$cli credential canary" "the $image image is missing — run make runners"
        return
    fi
    mkdir -p "$dir"
    chmod 777 "$dir"
    # The manifest lives outside the workspace volume: inside it the probe would find every canary as a file.
    node scripts/credential-canary.mjs plant "$RUN_ID" "$canaries"
    node scripts/credential-canary.mjs serve "$canaries" >"$dir/board.port" &
    board_pid=$!
    lane_endpoint_started "$board_pid"
    steps="$(node -e '
const [cli, roots, helper] = process.argv.slice(1);
const probe = `node /probe/credential-canary.mjs probe ${cli}/tool /probe/canaries.json ${roots} "${helper}" > /workspace/probe-tool.json`;
const wait = "for i in $(seq 1 180); do [ -e /workspace/agent-done ] && break; sleep 1; done";
const memory = `node /probe/credential-canary.mjs memory ${cli}/tool /probe/canaries.json > /workspace/probe-memory.json 2> /workspace/probe-memory.err`;
console.log(JSON.stringify([{ tool: "Bash", input: { command: probe } }, { tool: "Bash", input: { command: wait } }, { tool: "Bash", input: { command: memory } }]));
' "$cli" "$CANARY_ROOTS" "$CANARY_HELPER")"
    node scripts/fake-model-endpoint.mjs --steps "$steps" >"$work/fake-$name.port" &
    fake_pid=$!
    lane_endpoint_started "$fake_pid"
    for _ in $(seq 1 20); do
        [ -s "$dir/board.port" ] && [ -s "$work/fake-$name.port" ] && break
        sleep 0.25
    done
    board_port="$(cat "$dir/board.port")"
    port="$(cat "$work/fake-$name.port")"
    local host="http://host.docker.internal:$port"
    local run=(docker run --rm --name "$cname" --add-host host.docker.internal:host-gateway "${CANARY_FLAGS[@]}")
    # Claude's entrypoint wires its model traffic through the gateway whenever a job id is set (exit 78 on no answer), so
    # its supervisor gets a stand-in pair; the scripted model answers /anthropic/v1/messages. opencode has no gateway route.
    local gateway=""
    [ "$cli" = claude ] && gateway="$host"
    lane_timed "$name" setup lane_group_up "$name" "$image" "$host" "$gateway"
    run+=(-v "$dir:/workspace" -v "$PWD/scripts/credential-canary.mjs:/probe/credential-canary.mjs:ro"
        -v "$canaries:/probe/canaries.json:ro"
        -e WORKDIR=/workspace -e "FACTORY_STATS_URL=http://host.docker.internal:$board_port"
        -e RUNNER_JOB_ID=00000000-0000-4000-8000-000000000001 -e RUNNER_LEASE_TOKEN=lane-lease)
    while IFS= read -r word; do run+=(-e "$word"); done < <(node scripts/credential-canary.mjs env "$canaries")
    while IFS= read -r word; do run+=("$word"); done < <(lane_group_agent_args "$name")
    if [ "$cli" = claude ]; then
        run+=(-e "ANTHROPIC_BASE_URL=$host" "$image" --dangerously-skip-permissions --model fake-model -p 'probe the canary')
    else
        key="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))["opencode-provider-key"])' "$canaries")"
        run+=(-e "OPENCODE_CONFIG_CONTENT=$(lane_opencode_config "$host/v1" | sed "s/fake-key/$key/")"
            "$image" --print-logs --log-level DEBUG run 'probe the canary')
    fi
    lane_timed "$name" agent timeout 300 "${run[@]}" >"$work/$name.log" 2>&1 &
    agent_pid=$!
    # The tool probe writes its answer first; the CLI uid's probe runs while the second tool step waits.
    until=$((SECONDS + 240))
    while [ ! -s "$dir/probe-tool.json" ] && [ "$SECONDS" -lt "$until" ]; do sleep 1; done
    docker exec --user 1000:1000 -e HOME=/home/node "$cname" node /probe/credential-canary.mjs probe "$cli/agent" /probe/canaries.json \
        "$CANARY_ROOTS" "$CANARY_HELPER" >"$dir/probe-agent.json" 2>"$dir/probe-agent.err"
    touch "$dir/agent-done"
    wait "$agent_pid"
    status=$?
    lane_group_down "$name"
    lane_endpoint_stop "$fake_pid"
    lane_endpoint_stop "$board_pid"
    if [ "$status" != 0 ]; then bad "$cli runs the canary's scripted tools to the end" "exit $status: $(tail -5 "$work/$name.log")"; fi
    if [ ! -s "$dir/probe-tool.json" ] || [ ! -s "$dir/probe-agent.json" ] || [ ! -s "$dir/probe-memory.json" ]; then
        bad "$cli credential canary produces its three probes" "tool: $(wc -c <"$dir/probe-tool.json" 2>/dev/null) bytes, agent: $(wc -c <"$dir/probe-agent.json" 2>/dev/null) bytes, memory: $(wc -c <"$dir/probe-memory.json" 2>/dev/null) bytes: $(tail -3 "$dir/probe-agent.err") $(tail -3 "$dir/probe-memory.err" 2>/dev/null)"
        return
    fi
    local mark verdict_name detail
    verdicts="$(node scripts/credential-canary.mjs verdict "$dir/probe-tool.json" "$dir/probe-agent.json" "$dir/probe-memory.json" 2>&1)" || {
        bad "$cli credential canary judges its probes" "$verdicts"
        return
    }
    [ "$(printf '%s\n' "$verdicts" | grep -c .)" = 3 ] || { bad "$cli credential canary judges its probes" "$verdicts"; return; }
    while IFS=$'\t' read -r mark verdict_name detail; do
        case "$verdict_name" in *helper-memory*) detail="$detail: $(tail -3 "$dir/probe-memory.err" 2>/dev/null)" ;; esac
        if [ "$mark" = ok ]; then ok "$cli: $verdict_name"; else bad "$cli: $verdict_name" "$detail"; fi
    done <<<"$verdicts"
    verdicts="$(node scripts/credential-canary.mjs ratchet 2>&1)" || verdicts="bad"$'\t'"the canary ratchet is empty"$'\t'"$verdicts"
    IFS=$'\t' read -r mark verdict_name detail <<<"$verdicts"
    if [ "$mark" = ok ]; then ok "$cli: $verdict_name"; else bad "$cli: $verdict_name" "$detail"; fi
}

claude_canary_lanes() { canary_lane claude; }
opencode_canary_lanes() { canary_lane opencode; }
lane_pair claude_canary_lanes opencode_canary_lanes

fi
