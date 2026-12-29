# The model side of a read-only run, checked with the real CLI: the configuration its builder makes
# (core/src/read-only-config.ts), against a scripted model that refuses every operation outside the
# table (core/src/read-only-model-operations.ts). Sourced by docker/claude-executor/test.sh and
# docker/opencode-executor/test.sh, with IMAGE and REPO set; counts into their `pass` and `fail`. No credential.

RELAY_ORIGIN=http://127.0.0.1:18788
ABSENT_MODEL=lane-absent-1

# {"env": what the claim sends, "allow": the operations of its route}, or the refusal.
READ_ONLY_RENDER="import { readOnlyExecutorConfig } from './core/src/read-only-config.ts';
import { READ_ONLY_MODEL_OPERATIONS } from './core/src/read-only-model-operations.ts';
const { TYPE, PROVIDER, MODEL } = process.env;
const built = readOnlyExecutorConfig({ type: TYPE, provider: PROVIDER || null, model: MODEL || null, modelFromCredential: false, limit: null });
if (!built.ok) throw new Error(built.message);
const config = JSON.parse(built.env.OPENCODE_CONFIG_CONTENT ?? 'null');
const route = config === null ? 'anthropic' : 'openai/' + Object.keys(config.provider)[0];
const allow = READ_ONLY_MODEL_OPERATIONS[route].map(({ method, path }) => method + ' /' + route + path);
process.stdout.write(JSON.stringify({ env: built.env, allow }));"

# read_only_turn <type> <provider> <model> [--undeclared]: one turn with a tool call. Sets turn_exit, turn_output and
# turn_operations (the endpoint's list). --undeclared drops the model's declaration, the one change to the builder's output.
read_only_turn() {
    local built allow out pid port base entry command args=()
    turn_exit=none turn_output='the configuration was not built' turn_operations='[]'
    built="$(cd "$REPO" && TYPE="$1" PROVIDER="$2" MODEL="$3" npx --no-install tsx -e "$READ_ONLY_RENDER")" || return
    allow="$(printf '%s' "$built" | node -p 'JSON.stringify(JSON.parse(require("fs").readFileSync(0, "utf8")).allow)')"
    out="$(mktemp)"
    node "$REPO/scripts/fake-model-endpoint.mjs" --openai --tool-steps 1 --allow-only "$allow" >"$out" &
    pid=$!
    for _ in $(seq 1 40); do [ -s "$out" ] && break; sleep 0.25; done
    port="$(cat "$out")"
    base="http://host.docker.internal:$port"
    while IFS= read -r -d '' entry; do
        args+=(-e "$entry")
    done < <(printf '%s' "$built" | BASE="$base" RELAY="$RELAY_ORIGIN" UNDECLARED="${4:-}" node -e '
        const { env } = JSON.parse(require("fs").readFileSync(0, "utf8"));
        for (const [name, value] of Object.entries(env)) {
            let sent = value.replaceAll(process.env.RELAY, process.env.BASE);
            if (process.env.UNDECLARED) {
                const config = JSON.parse(sent);
                for (const block of Object.values(config.provider)) delete block.models;
                sent = JSON.stringify(config);
            }
            process.stdout.write(`${name}=${sent}\0`);
        }')
    if [ "$1" = claude-code ]; then
        args+=(-e "ANTHROPIC_BASE_URL=$base/anthropic" -e ANTHROPIC_AUTH_TOKEN=gateway)
        command=(--dangerously-skip-permissions -p)
    else
        command=(run)
    fi
    turn_output="$(timeout 120 docker run --rm --add-host host.docker.internal:host-gateway \
        ${args[@]+"${args[@]}"} "$IMAGE" "${command[@]}" 'Reply with exactly: done' 2>&1)"
    turn_exit=$?
    turn_operations="$(node -e 'fetch(process.argv[1]).then((r) => r.json()).then((b) => console.log(JSON.stringify(b.operations)))' \
        "http://127.0.0.1:$port/operations")"
    kill "$pid" 2>/dev/null
    wait "$pid" 2>/dev/null
    rm -f "$out"
}

read_only_verdict() { # read_only_verdict <name> <ok or the problem>
    if [ "$2" = ok ]; then
        printf 'ok   %s\n' "$1"
        pass=$((pass + 1))
    else
        printf 'FAIL %s\n     %s\n     exit %s: %s\n' "$1" "$2" "$turn_exit" "$(printf '%s\n' "$turn_output" | tail -5)"
        fail=$((fail + 1))
    fi
}

# The run finished, and its agent requests (those with tools) named the model: a given one, or any for ''. A request the
# table refused did not stop it, so it needed nothing else; a side request (a title) may name a small model of its own.
check_read_only_run() { # check_read_only_run <name> <type> <provider> <model>
    local problem
    read_only_turn "$2" "$3" "$4"
    problem="$(node -e '
        const [operations, model, exit, last] = [JSON.parse(process.argv[1]), ...process.argv.slice(2)];
        const agent = operations.filter((entry) => entry.tools);
        const named = agent.every((entry) => (model === "" ? Boolean(entry.model) : entry.model === model));
        const refusedModelCall = operations.some((entry) => entry.status !== 200 && entry.method !== "HEAD");
        const ok = exit === "0" && last === "done" && agent.length === 2 && named && !refusedModelCall;
        console.log(ok ? "ok" : `model requests: ${JSON.stringify(operations)}`);
    ' "$turn_operations" "$4" "$turn_exit" "$(printf '%s\n' "$turn_output" | tail -1)")"
    read_only_verdict "$1" "$problem"
}

# The declaration is what makes the run possible: without it OpenCode refuses the model before any agent request.
check_undeclared_run_fails() { # check_undeclared_run_fails <name> <provider> <model>
    local problem
    read_only_turn opencode "$2" "$3" --undeclared
    problem="$(node -e '
        const [operations, exit] = [JSON.parse(process.argv[1]), process.argv[2]];
        const ok = exit === "1" && operations.every((entry) => !entry.tools);
        console.log(ok ? "ok" : `model requests: ${JSON.stringify(operations)}`);
    ' "$turn_operations" "$turn_exit")"
    read_only_verdict "$1" "$problem"
}
