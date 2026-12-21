if selected_phase opencode-gateway; then
begin_phase opencode-gateway
# --- An OpenCode task through the gateway ------------------------------------------------------
#
# The chart runs the stub image for an opencode executor. The stub starts the real model relay and calls the
# scripted model through it, the gateway Service and the gateway's route (scripts/lane-opencode-call.cjs). The
# executor pastes one key into its config and the provider connection holds another; neither may be in any pod,
# per-attempt Secret or supervisor, and the scripted model must see only the connection's: the connection the
# executor selects generates the key slot over a pasted copy (core/src/applied-executor-config.ts). a: the gateway pods are
# deleted while the first answer is held; the call is retried and the attempt is not failed. b: the runner pod
# is deleted at a barrier; the replacement starts its own relay and finishes.

echo
echo '# opencode through the gateway'

OGW_MODEL='fake-model-oc'
OGW_URL="http://$OGW_MODEL:8090/v1"
OGW_KEY='lane-probe-key-executor'
OGW_SEEN='["fake-key"]' # the key scripts/lane-connection.mjs gives the connection
OGW_GATEWAY_SEL="app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/component=gateway"
OGW_RELEASE="/task/.lane-ogw-$RELEASE"

ogw_config() { # ogw_config <baseURL> -> OPENCODE_CONFIG_CONTENT: the anthropic block pastes the lane's executor key
    printf '{"model":"anthropic/fake-model","provider":{"anthropic":{"options":{"baseURL":"%s","apiKey":"%s"},"models":{"fake-model":{"name":"fake-model","tool_call":true,"limit":{"context":200000,"output":8192}}}}}}' "$1" "$OGW_KEY"
}

ogw_store() { # ogw_store -> 0 when the member stored a claude and an opencode executor on the connection at the scripted model
    local conn
    conn="$(lane_connection_id "$OGW_URL" personal 2>/dev/null)" || return 1
    [ "$(http_status PUT "$BASE/api/workspace/executors" "$(lane_executors_json "$conn" opencode "$(ogw_config "$OGW_URL")")")" = 200 ]
}

ogw_requests() { # ogw_requests -> the scripted model's /requests answer; non-zero when unread
    bounded 20 kubectl exec "$OGW_MODEL" -n "$NAMESPACE" --request-timeout=10s -- \
        node -e 'fetch("http://127.0.0.1:8090/requests").then((r) => r.text()).then((t) => process.stdout.write(t)).catch(() => process.exit(1))' 2>/dev/null
}

ogw_field() { # ogw_field <json> <key> -> the field as JSON, "unread" when the answer does not parse
    node -e 'try { process.stdout.write(JSON.stringify(JSON.parse(process.argv[1])[process.argv[2]])); } catch { process.stdout.write("unread"); }' "$1" "$2"
}

ogw_held() { # success once the first streamed answer is held
    [ "$(ogw_field "$(ogw_requests)" streamsHeld)" = 1 ]
}

ogw_auth_seen() { # the credentials the scripted model saw, as JSON
    ogw_field "$(ogw_requests)" authSeen
}

ogw_leaks() { # ogw_leaks <job id> -> "<probe matches> <pods> <secrets>" over the job's pods and Secrets (Secret data decoded); "unread: <why>" when kubectl failed
    local json
    json="$(bounded 30 kubectl get pods,secrets -n "$NAMESPACE" -l "factory.job=$1" -o json --request-timeout=20s 2>&1)" || {
        printf 'unread: %.200s' "$json"
        return 0
    }
    printf '%s' "$json" | node -e '
let text = "";
process.stdin.on("data", (chunk) => { text += chunk; });
process.stdin.on("end", () => {
    try {
        const probe = /fake-key|lane-probe-key/g;
        let hits = 0, pods = 0, secrets = 0;
        for (const item of JSON.parse(text).items ?? []) {
            if (item.kind === "Pod") pods += 1;
            if (item.kind === "Secret") secrets += 1;
            const decoded = Object.values(item.data ?? {}).map((v) => Buffer.from(String(v), "base64").toString("utf8")).join("\n");
            hits += (`${JSON.stringify(item)}\n${decoded}`.match(probe) ?? []).length;
        }
        process.stdout.write(`${hits} ${pods} ${secrets}`);
    } catch (e) {
        process.stdout.write(`unread: ${e.message}`);
    }
});'
}

ogw_supervisor_hits() { # ogw_supervisor_hits <pod> -> the probe matches in the supervisor container's environment; empty when unread
    bounded 30 kubectl exec "$1" -c supervisor -n "$NAMESPACE" --request-timeout=20s -- \
        sh -c 'env | grep -c -e fake-key -e lane-probe-key || true' 2>/dev/null
}

bounded 90 kubectl delete pod,service "$OGW_MODEL" -n "$NAMESPACE" --ignore-not-found --wait=true >/dev/null 2>&1
kubectl run "$OGW_MODEL" -n "$NAMESPACE" --image="$STUB_REF" --image-pull-policy=IfNotPresent --restart=Never \
    --labels="app=$OGW_MODEL" --command -- node /usr/local/bin/fake-model-endpoint.mjs --hold-first-stream-ms 60000 --port 8090 >/dev/null 2>&1
kubectl expose pod "$OGW_MODEL" -n "$NAMESPACE" --port=8090 >/dev/null 2>&1
ogw_ready=''
if acc_until 90 ogw_requests >/dev/null && ogw_store; then
    ok 'opencode-gateway: the scripted model answers and the member stored an OpenCode executor that pastes its own key'
    ogw_ready=1
else
    ogw_req="$(ogw_requests 2>&1)"
    bad 'opencode-gateway: the scripted model answers and the member stored an OpenCode executor that pastes its own key' "requests: ${ogw_req:0:200}"
fi

# a. The gateway pods deleted while the first answer is held.
if [ -n "$ogw_ready" ]; then
    a_id="$(queue_job 'factory-stub-opencode-gateway factory-stub-key-scan' opencode)"
    a_pod="$(await_runner_pod "$a_id")"
    if [ -z "$a_id" ] || [ -z "$a_pod" ]; then
        bad 'opencode-gateway: the OpenCode task runs' "job '$a_id': $(job_brief "$a_id")"
    else
        if acc_until 120 ogw_held; then
            ok 'opencode-gateway: the first streamed answer is held at the scripted model'
        else
            ogw_req="$(ogw_requests 2>&1)"
            bad 'opencode-gateway: the first streamed answer is held at the scripted model' "requests: ${ogw_req:0:200}"
        fi
        a_leaks="$(ogw_leaks "$a_id")"
        a_sup="$(ogw_supervisor_hits "$a_pod")"
        case "$a_leaks|$a_sup" in
        '0 '[1-9]*' '[1-9]*'|0') ok 'opencode-gateway: no pod, Secret or supervisor of the running task holds the executor key or the connection key' ;;
        *) bad 'opencode-gateway: no pod, Secret or supervisor of the running task holds the executor key or the connection key' "matches pods secrets: $a_leaks, supervisor matches: $a_sup" ;;
        esac
        bounded 60 lane_kill_pod_hard -l "$OGW_GATEWAY_SEL" &&
            ok 'opencode-gateway: the gateway pods are deleted mid-stream' || bad 'opencode-gateway: the gateway pods are deleted mid-stream' 'kubectl delete failed'
        a_end="$(await_brief "$a_id" 'succeeded*' 300)"
        case "$a_end" in
        'succeeded|1|0||') ok 'opencode-gateway: a gateway lost mid-stream is a retried call, not a failed attempt' ;;
        *) bad 'opencode-gateway: a gateway lost mid-stream is a retried call, not a failed attempt' "status|attempts|count|claimSeq|reason: $a_end" ;;
        esac
        a_out="$(job_output "$a_id")"
        expect_contains 'opencode-gateway: the call finished through the relay' "$a_out" 'model-call ok'
        expect_not_contains 'opencode-gateway: the lost gateway broke the first call' "$a_out" 'model-call ok attempts=1'
        a_seen="$(acc_poll "$OGW_SEEN" 20 ogw_auth_seen)"
        case "$a_out|$a_seen" in
        *'key-scan env=0 files=0'*"|$OGW_SEEN") ok 'opencode-gateway: the agent holds neither key and the scripted model saw the connection key only' ;;
        *) bad 'opencode-gateway: the agent holds neither key and the scripted model saw the connection key only' "authSeen: $a_seen; output: ${a_out:0:300}" ;;
        esac
    fi
fi

# b. The runner pod deleted at a barrier, after its first call.
if [ -n "$ogw_ready" ]; then
    b_id="$(queue_job "factory-stub-opencode-gateway factory-stub-wait-$OGW_RELEASE" opencode)"
    b_pod="$(await_runner_pod "$b_id")"
    if [ -z "$b_id" ] || [ -z "$b_pod" ]; then
        bad 'opencode-gateway: the second OpenCode task runs' "job '$b_id': $(job_brief "$b_id")"
    else
        await_blocked "$b_pod" "$OGW_RELEASE" && ok 'opencode-gateway: the agent made its call and stands at its barrier' || give_up
        bounded 60 lane_kill_pod_hard "$b_pod"
        release_stub "$OGW_RELEASE"
        b_end="$(await_brief "$b_id" 'succeeded*' 300)"
        b_out="$(job_output "$b_id")"
        b_seen="$(acc_poll "$OGW_SEEN" 20 ogw_auth_seen)"
        case "$b_end|$b_out|$b_seen" in
        'succeeded|1|1|1|'*'relay up in '*'model-call ok'*"|$OGW_SEEN")
            case "$b_out" in
            *"relay up in $b_pod"*) bad 'opencode-gateway: a replaced runner restarts its relay and finishes the task' "the output is the deleted pod's: $b_pod" ;;
            *) ok 'opencode-gateway: a replaced runner restarts its relay and finishes the task' ;;
            esac
            ;;
        *) bad 'opencode-gateway: a replaced runner restarts its relay and finishes the task' "status|attempts|count|claimSeq|reason: $b_end; authSeen: $b_seen; output: ${b_out:0:300}" ;;
        esac
    fi
fi

# The later phases run on the claude-only executors the smoke phase stored.
store_executor && ok 'opencode-gateway: the claude executor is stored again for the next phase' ||
    bad 'opencode-gateway: the claude executor is stored again for the next phase' 'the executors PUT was not answered 200 in 60s'
bounded 60 kubectl delete pod,service "$OGW_MODEL" -n "$NAMESPACE" --ignore-not-found --wait=false >/dev/null 2>&1
fi
