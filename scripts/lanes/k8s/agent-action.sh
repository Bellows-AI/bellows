if selected_phase agent-action; then
begin_phase agent-action
# --- The pinned GitHub Action against the chart's dashboard and driver -------------------------
# Same four checks as the docker phase (test:jobs --phase agent-action), through the port-forward. The restart
# check scales the driver to zero so the task stays queued, rolls the dashboard and keeps the port-forward down
# 25 seconds, longer than one poll interval, so at least one poll hits the outage.

echo
echo '# agent-action'

AGENT_RUN_ID="$(date +%s)-$$"
ACTION_DIR="${AGENT_ACTION_DIR:-$work/agent-action}"
agent_out() { # agent_out <outputs-file> <name> -> the first line of one output
    awk -v n="$2" 'index($0, n "<<") == 1 { getline v; print v; exit }' "$1"
}
agent_action_run() { # agent_action_run <attempt> <outputs-file> [NAME=value ...] -> the Action's exit code
    local attempt="$1" out="$2"
    shift 2
    : >"$out"
    env -i PATH="$PATH" HOME="$work" GITHUB_REPOSITORY="$SMOKE_REPO" GITHUB_WORKFLOW=lane GITHUB_JOB=agent \
        GITHUB_RUN_ID="$AGENT_RUN_ID" GITHUB_RUN_ATTEMPT="$attempt" GITHUB_EVENT_NAME=workflow_dispatch \
        GITHUB_EVENT_PATH="$work/agent-action-event.json" GITHUB_ACTOR=lane GITHUB_OUTPUT="$out" \
        "INPUT_BOARD-URL=$BASE" INPUT_AGENT="$AGENT_ID" INPUT_TOKEN="$AGENT_TOKEN" INPUT_WAIT=true \
        INPUT_TIMEOUT=600 INPUT_REPLY=none "$@" node "$ACTION_DIR/dist/index.js"
}
agent_restart_board() { # rolls the dashboard, keeps the port-forward down 25 s, re-opens it; 1 when the board never answers
    kubectl rollout restart "deployment/$RELEASE-factory" -n "$NAMESPACE" >/dev/null 2>&1 || return 1
    bounded 210 kubectl rollout status "deployment/$RELEASE-factory" -n "$NAMESPACE" --timeout=180s >/dev/null 2>&1 || return 1
    kill "$pf_pid" 2>/dev/null
    wait "$pf_pid" 2>/dev/null
    sleep 25
    kubectl port-forward "svc/$RELEASE-factory" "$PORT:8080" -n "$NAMESPACE" >>"$PF_LOG" 2>&1 &
    pf_pid=$!
    local until=$(($(date +%s) + 120))
    while [ "$(date +%s)" -lt "$until" ]; do
        [ "$(http_status GET "$BASE/api/ready")" = '200' ] && return 0
        sleep 1
    done
    return 1
}

printf '{}' >"$work/agent-action-event.json"
if [ -z "${AGENT_ACTION_DIR:-}" ]; then
    git clone --quiet https://github.com/Bellows-AI/agent-action "$ACTION_DIR" 2>"$work/agent-action-clone.err" &&
        git -C "$ACTION_DIR" checkout --quiet "$(tr -d '[:space:]' <"$REPO/scripts/agent-action.ref")" 2>>"$work/agent-action-clone.err"
fi
if [ ! -f "$ACTION_DIR/dist/index.js" ]; then
    bad 'agent-action: the pinned Action checkout has its bundle' "$(tail -3 "$work/agent-action-clone.err" 2>/dev/null)"
else
    store_executor >/dev/null 2>&1
    AUTH_HEADER="Bearer $FACTORY_TOKEN" lane_store_executors org "http://host.docker.internal:9" >/dev/null 2>&1
    created="$(AUTH_HEADER="Bearer $FACTORY_TOKEN" api POST /api/agents "{\"slug\":\"lane-agent-$AGENT_RUN_ID\",\"name\":\"Lane agent\",\"promptTemplate\":\"printf done\",\"repos\":[\"$SMOKE_REPO\"],\"repo\":\"$SMOKE_REPO\",\"executor\":\"claude\"}")"
    AGENT_ID="$(field "${created#*$'\t'}" id)"
    minted="$(AUTH_HEADER="Bearer $FACTORY_TOKEN" api POST "/api/agents/$AGENT_ID/tokens" '{"label":"lane"}')"
    AGENT_TOKEN="$(field "${minted#*$'\t'}" token)"
    if [ -z "$AGENT_ID" ] || [ -z "$AGENT_TOKEN" ]; then
        bad 'agent-action: an agent and its token were created' "agent: $created; token: status ${minted%%$'\t'*} $(field "${minted#*$'\t'}" error)"
    else
        out1="$work/agent-out-1"
        agent_action_run 1 "$out1" >"$work/agent-run-1.log" 2>&1
        [ "$?" -eq 0 ] && [ "$(agent_out "$out1" status)" = 'succeeded' ] && [ -n "$(agent_out "$out1" task-id)" ] &&
            ok 'agent-action: wait settles the task succeeded' ||
            bad 'agent-action: wait settles the task succeeded' "$(tail -5 "$work/agent-run-1.log")"

        out1b="$work/agent-out-1b"
        agent_action_run 1 "$out1b" INPUT_WAIT=false >"$work/agent-run-1b.log" 2>&1
        [ -n "$(agent_out "$out1" invocation-id)" ] && [ "$(agent_out "$out1b" invocation-id)" = "$(agent_out "$out1" invocation-id)" ] &&
            [ "$(agent_out "$out1b" task-id)" = "$(agent_out "$out1" task-id)" ] &&
            ok 'agent-action: the same dedupe key returns the same invocation' ||
            bad 'agent-action: the same dedupe key returns the same invocation' "$(tail -3 "$work/agent-run-1b.log")"

        out2="$work/agent-out-2"
        agent_action_run 2 "$out2" INPUT_WAIT=false >"$work/agent-run-2.log" 2>&1
        [ -n "$(agent_out "$out2" task-id)" ] && [ "$(agent_out "$out2" task-id)" != "$(agent_out "$out1" task-id)" ] &&
            ok 'agent-action: a new run attempt starts a second task' ||
            bad 'agent-action: a new run attempt starts a second task' "$(tail -3 "$work/agent-run-2.log")"

        kubectl scale "deployment/$RELEASE-factory-driver" -n "$NAMESPACE" --replicas=0 >/dev/null 2>&1
        bounded 100 kubectl wait --for=delete pod -l "$DRIVER_SEL" -n "$NAMESPACE" --timeout=90s >/dev/null 2>&1 || true
        out3="$work/agent-out-3"
        agent_action_run 3 "$out3" >"$work/agent-run-3.log" 2>&1 &
        action_pid=$!
        for _ in $(seq 1 30); do grep -q 'invoked ' "$work/agent-run-3.log" && break; sleep 1; done
        agent_restart_board
        kubectl scale "deployment/$RELEASE-factory-driver" -n "$NAMESPACE" --replicas=1 >/dev/null 2>&1
        wait "$action_pid"
        action_exit=$?
        [ "$action_exit" -eq 0 ] && [ "$(agent_out "$out3" status)" = 'succeeded' ] &&
            grep -q 'the board gave no answer' "$work/agent-run-3.log" &&
            ok 'agent-action: a board restart mid-wait does not fail the Action' ||
            bad 'agent-action: a board restart mid-wait does not fail the Action' "exit $action_exit: $(tail -6 "$work/agent-run-3.log")"
    fi
fi
fi
