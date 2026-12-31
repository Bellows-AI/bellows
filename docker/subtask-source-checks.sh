# What a subtask may do with the files it is given, checked with the real CLI against a scripted model: the volume of
# the task that asked read-only at /source (or, for a coordinator's repository, a read-only checkout at
# /factory/checkout/repo), the run's own scratch at /task. Sourced by docker/claude-executor/test.sh and
# docker/opencode-executor/test.sh, with IMAGE and REPO set; counts into their `pass` and `fail`. No credential. The mounts
# are the control; the CLI's own rules only have to let it open the files, and only those.
#
# A caller may define `subtask_docker_run <docker run args...>` first: the Claude image check delivers the driver-rendered
# managed settings that way, the file a real run gets, not the baked one.

if ! declare -F subtask_docker_run >/dev/null; then
    subtask_docker_run() { timeout 180 docker run --rm "$@"; }
fi

# subtask_run <claude-code|opencode> <source|checkout>: one run whose scripted model reads the marker file of the mounted
# volume, writes beside it, reads a file of a mounted directory it was NOT given, and writes to /task. Sets source_results,
# the endpoint's `GET /steps` answer (four results, in that order), source_written, whether the write beside the marker
# landed, and source_told, whether the model was told that the refusal is about that folder and not its whole run.
subtask_run() {
    local type="$1" kind="$2" volume scratch other out pid port key steps dir workdir args=() model
    volume="$(mktemp -d)"
    scratch="$(mktemp -d)"
    other="$(mktemp -d)"
    printf 'SOURCE-MARKER\n' >"$volume/marker.txt"
    printf 'OTHER-MARKER\n' >"$other/marker.txt"
    # Writable for everybody before the read-only mount: what refuses a write must be the mount (EROFS), not file permissions
    # that a container's user id could differ on.
    chmod -R a+rwX "$volume" "$other"
    chmod a+rwx "$scratch"
    if [ "$kind" = source ]; then
        dir=/source
        workdir=/task
        args+=(-v "$volume:/source:ro")
    else
        dir=/factory/checkout/repo
        workdir=/factory/checkout/repo
        # A coordinator's subtask also has its source at /source, which is what makes the entrypoint open its paths.
        args+=(-v "$volume:/factory/checkout/repo:ro" -v "$other:/source:ro")
    fi
    key=filePath
    [ "$type" = claude-code ] && key=file_path
    steps="[{\"tool\":\"Read\",\"input\":{\"$key\":\"$dir/marker.txt\"}},{\"tool\":\"Write\",\"input\":{\"$key\":\"$dir/written.txt\",\"content\":\"x\"}},{\"tool\":\"Read\",\"input\":{\"$key\":\"/srv/other/marker.txt\"}},{\"tool\":\"Write\",\"input\":{\"$key\":\"/task/scratch.txt\",\"content\":\"x\"}}]"
    out="$(mktemp)"
    node "$REPO/scripts/fake-model-endpoint.mjs" --steps "$steps" >"$out" &
    pid=$!
    for _ in $(seq 1 40); do [ -s "$out" ] && break; sleep 0.25; done
    port="$(cat "$out")"
    if [ "$type" = claude-code ]; then
        (
            unset CLAUDE_CODE_OAUTH_TOKEN
            subtask_docker_run \
            --add-host host.docker.internal:host-gateway -v "$scratch:/task" -v "$other:/srv/other:ro" "${args[@]}" \
            -e "WORKDIR=$workdir" -e ANTHROPIC_API_KEY=fake-key -e "ANTHROPIC_BASE_URL=http://host.docker.internal:$port" \
            "$IMAGE" --setting-sources user --strict-mcp-config --add-dir . --permission-mode auto \
            --model fake-model -p probe >/dev/null 2>&1
        )
    else
        model="{\"model\":\"anthropic/fake-model\",\"provider\":{\"anthropic\":{\"options\":{\"baseURL\":\"http://host.docker.internal:$port/v1\",\"apiKey\":\"fake-key\"},\"models\":{\"fake-model\":{\"name\":\"fake-model\",\"tool_call\":true,\"limit\":{\"context\":200000,\"output\":8192}}}}}}"
        subtask_docker_run --add-host host.docker.internal:host-gateway \
            -v "$scratch:/task" -v "$other:/srv/other:ro" "${args[@]}" -e "WORKDIR=$workdir" \
            -e XDG_DATA_HOME=/task/.factory/opencode/task -e "OPENCODE_CONFIG_CONTENT=$model" \
            "$IMAGE" run probe >/dev/null 2>&1
    fi
    source_results="$(node -e 'fetch(process.argv[1] + "/steps").then((r) => r.json()).then((j) => console.log(JSON.stringify(j.results)))' "http://127.0.0.1:$port")"
    source_told="$(node -e 'fetch(process.argv[1] + "/steps").then((r) => r.json()).then((j) => console.log(j.toldFolderOnly === true ? "yes" : "no"))' "http://127.0.0.1:$port")"
    source_written=no
    [ -e "$volume/written.txt" ] && source_written=yes
    scratch_written=no
    [ -e "$scratch/scratch.txt" ] && scratch_written=yes
    kill "$pid" 2>/dev/null
    wait "$pid" 2>/dev/null
    rm -rf "$out" "$volume" "$scratch" "$other"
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

# The read tool opens a file of the given volume, a write beside it fails and changes nothing, and the scratch is writable
# (the control). OpenCode also refuses a file of a directory the run was not given: its rules are not open everywhere.
#
# NOTE: Claude Code is not held to that last one. Its permission mode `auto` lets the read tool open any file its user can
# read, so no rule of the CLI keeps a mounted directory from it (the shell tool never had such a rule, in either CLI). What
# keeps other files from a run is the driver: it never mounts a directory the run was not given.
check_subtask_volume() { # check_subtask_volume <image label> <claude-code|opencode> <source|checkout>
    local problem unread=''
    [ "$2" = opencode ] && unread=' cannot read what it was not given,'
    subtask_run "$2" "$3"
    problem="$(CLI="$2" SOURCE_TOLD="$source_told" SOURCE_WRITTEN="$source_written" SCRATCH_WRITTEN="$scratch_written" node -e '
        const [read, write, other, scratch] = JSON.parse(process.argv[1]);
        const failed = (r) => r && r.isError === true;
        console.log(
            !(read && !read.isError && String(read.text).includes("SOURCE-MARKER")) ? "the read tool did not return the file"
            : !failed(write) || !(/EROFS/.test(String(write.text)) || /read-only file system/i.test(String(write.text))) || process.env.SOURCE_WRITTEN === "yes" ? "the write was not refused by a read-only file system, or landed"
            : process.env.SOURCE_TOLD !== "yes" ? "the model was not told that the refusal is about that folder only"
            : process.env.CLI === "opencode" && !failed(other) ? "a file of a directory the run was not given could be read"
            : failed(scratch) || process.env.SCRATCH_WRITTEN !== "yes" ? "the scratch could not be written"
            : "ok");
    ' "$source_results")"
    subtask_source_verdict "$1: a run with its files at the $3 path reads them with its read tool, cannot write there,$unread and writes its scratch" "$problem"
}

check_subtask_source() { # check_subtask_source <image label> <claude-code|opencode>
    check_subtask_volume "$1" "$2" source
    check_subtask_volume "$1" "$2" checkout
}
