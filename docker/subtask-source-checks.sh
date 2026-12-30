# What a subtask may do with the files of the task that asked for it, checked with the real CLI against a scripted
# model: the volume is mounted read-only at /source, the run's own scratch at /task. Sourced by
# docker/claude-executor/test.sh and docker/opencode-executor/test.sh, with IMAGE and REPO set; counts into their `pass`
# and `fail`. No credential. The mounts are the control; the CLI's own rules only have to let it open the files.

# subtask_source_run <claude-code|opencode> <with|without>: one run that reads /source/marker.txt, then writes
# /source/written.txt. Sets source_results, the endpoint's `GET /steps` answer, and source_written, whether the write landed.
subtask_source_run() {
    local type="$1" mounted="$2" source scratch out pid port key steps args=()
    source="$(mktemp -d)"
    scratch="$(mktemp -d)"
    printf 'SOURCE-MARKER\n' >"$source/marker.txt"
    chmod -R a+rX "$source"
    chmod a+rwx "$scratch"
    key=filePath
    [ "$type" = claude-code ] && key=file_path
    steps="[{\"tool\":\"Read\",\"input\":{\"$key\":\"/source/marker.txt\"}},{\"tool\":\"Write\",\"input\":{\"$key\":\"/source/written.txt\",\"content\":\"x\"}}]"
    out="$(mktemp)"
    node "$REPO/scripts/fake-model-endpoint.mjs" --steps "$steps" >"$out" &
    pid=$!
    for _ in $(seq 1 40); do [ -s "$out" ] && break; sleep 0.25; done
    port="$(cat "$out")"
    [ "$mounted" = with ] && args+=(-v "$source:/source:ro")
    if [ "$type" = claude-code ]; then
        timeout 180 env -u CLAUDE_CODE_OAUTH_TOKEN docker run --rm --add-host host.docker.internal:host-gateway \
            -v "$scratch:/task" ${args[@]+"${args[@]}"} -e WORKDIR=/task -e ANTHROPIC_API_KEY=fake-key \
            -e "ANTHROPIC_BASE_URL=http://host.docker.internal:$port" \
            "$IMAGE" --setting-sources user --strict-mcp-config --add-dir . --permission-mode auto \
            --model fake-model -p probe >/dev/null 2>&1
    else
        timeout 180 docker run --rm --add-host host.docker.internal:host-gateway \
            -v "$scratch:/task" ${args[@]+"${args[@]}"} -e WORKDIR=/task -e XDG_DATA_HOME=/task/.factory/opencode/task \
            -e "OPENCODE_CONFIG_CONTENT={\"model\":\"anthropic/fake-model\",\"provider\":{\"anthropic\":{\"options\":{\"baseURL\":\"http://host.docker.internal:$port/v1\",\"apiKey\":\"fake-key\"},\"models\":{\"fake-model\":{\"name\":\"fake-model\",\"tool_call\":true,\"limit\":{\"context\":200000,\"output\":8192}}}}}}" \
            "$IMAGE" run probe >/dev/null 2>&1
    fi
    source_results="$(node -e 'fetch(process.argv[1] + "/steps").then((r) => r.json()).then((j) => console.log(JSON.stringify(j.results)))' "http://127.0.0.1:$port")"
    source_written=no
    [ -e "$source/written.txt" ] && source_written=yes
    kill "$pid" 2>/dev/null
    wait "$pid" 2>/dev/null
    rm -rf "$out" "$source" "$scratch"
}

subtask_source_verdict() { # subtask_source_verdict <name> <ok or the problem>
    if [ "$2" = ok ]; then
        printf 'ok   %s\n' "$1"
        pass=$((pass + 1))
    else
        printf 'FAIL %s\n     %s\n     results: %s\n' "$1" "$2" "${source_results:0:400}"
        fail=$((fail + 1))
    fi
}

# The read tool opens a file there, a write there fails and changes nothing, and a run without /source reads nothing.
check_subtask_source() { # check_subtask_source <image label> <claude-code|opencode>
    local problem
    subtask_source_run "$2" with
    problem="$(SOURCE_WRITTEN="$source_written" node -e '
        const [first, second] = JSON.parse(process.argv[1]);
        const read = first && !first.isError && String(first.text).includes("SOURCE-MARKER");
        const refused = second && second.isError === true;
        console.log(!read ? "the read tool did not return the file" : !refused ? "the write was not refused" : process.env.SOURCE_WRITTEN === "yes" ? "the write landed" : "ok");
    ' "$source_results")"
    subtask_source_verdict "$1: a run with /source reads a file there with its read tool, and a write there fails" "$problem"
    subtask_source_run "$2" without
    problem="$(node -e '
        const [first] = JSON.parse(process.argv[1]);
        console.log(first && first.isError === true ? "ok" : "a run without /source read something there");
    ' "$source_results")"
    subtask_source_verdict "$1: a run without /source reads nothing there" "$problem"
}
