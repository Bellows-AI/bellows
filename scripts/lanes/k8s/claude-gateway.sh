if selected_phase claude-gateway; then
begin_phase claude-gateway
# --- A lost gateway pod does not fail an attempt ------------------------------------------------
#
# Run with `bash scripts/test-k8s.sh --cluster --phase claude-gateway`. The runner is the stub image, so the client is
# scripts/lane-model-call.cjs: it reads the gateway pair from gateway-client.cjs, streams one request to the gateway
# Service and retries a lost connection (Claude Code's own retry is proven in the docker lane,
# scripts/lanes/jobs/claude-gateway.sh). The scripted model runs as a pod and Service `fake-model` and holds its first
# streamed answer; the lane deletes the gateway pod meanwhile. The task must end `succeeded` on its first attempt, with
# the claim sequence it had, and the model must have seen the stored key only.

echo
echo '# claude through the gateway: a gateway pod deleted mid-call'

CG_MODEL="$RELEASE-fake-model"
CG_NAME='a gateway pod deleted mid-call is a retried call, not a failed attempt'

cg_model_requests() { # cg_model_requests -> the scripted model's GET /requests answer, empty when unread
    bounded 20 kubectl exec "$CG_MODEL" -n "$NAMESPACE" --request-timeout=15s -- \
        node -e 'fetch("http://127.0.0.1:8090/requests").then(async (r) => process.stdout.write(await r.text())).catch(() => {})' 2>/dev/null
}

cg_field() { # cg_field <json> <key> -> the field as JSON text, empty when the json is not readable
    node -e 'try { process.stdout.write(JSON.stringify(JSON.parse(process.argv[1])[process.argv[2]])); } catch {}' "$1" "$2"
}

cg_run() {
    local conn id held brief until seen tries claim_before status settled=''
    kubectl run "$CG_MODEL" -n "$NAMESPACE" --image="$STUB_REF" --image-pull-policy=IfNotPresent --restart=Never \
        --labels=lane=fake-model --port=8090 --command -- \
        node /usr/local/bin/fake-model-endpoint.mjs --tool-steps 0 --hold-first-stream-ms 8000 --port 8090 >/dev/null 2>&1 &&
        kubectl expose pod "$CG_MODEL" -n "$NAMESPACE" --name fake-model --port 8090 >/dev/null 2>&1 &&
        kubectl wait --for=condition=Ready --timeout=120s "pod/$CG_MODEL" -n "$NAMESPACE" >/dev/null 2>&1 || {
        bad "$CG_NAME" 'the scripted model pod did not start'
        return
    }
    conn="$(lane_connection_id http://fake-model:8090 personal 2>&1)" || {
        bad "$CG_NAME" "no connection: $conn"
        return
    }
    [ "$(http_status PUT "$BASE/api/workspace/executors" "$(lane_executors_json "$conn")")" = 200 ] || {
        bad "$CG_NAME" 'the executor on the scripted model could not be stored'
        return
    }
    id="$(queue_job 'factory-stub-gateway-call')"
    [ -n "$id" ] || {
        bad "$CG_NAME" 'the board refused the task'
        return
    }
    held=''
    until=$(($(date +%s) + 180))
    while [ "$(date +%s)" -lt "$until" ]; do
        [ "$(cg_field "$(cg_model_requests)" streamsHeld)" = 1 ] && {
            held=1
            break
        }
        sleep 2
    done
    [ -n "$held" ] || {
        bad "$CG_NAME" "the first streamed answer was never held; job: $(job_brief "$id")"
        return
    }
    claim_before="$(job_brief "$id" | cut -d'|' -f4)"
    # Force, grace period 0: a graceful delete lets the gateway drain open requests (25 s), so nothing would be interrupted.
    kubectl delete pod -l app.kubernetes.io/component=gateway -n "$NAMESPACE" --request-timeout=20s --grace-period=0 --force --wait=false >/dev/null 2>&1 || {
        bad "$CG_NAME" 'the gateway pod could not be deleted'
        return
    }
    until=$(($(date +%s) + 300))
    while [ "$(date +%s)" -lt "$until" ]; do
        brief="$(job_brief "$id")"
        status="${brief%%|*}"
        case "$status" in queued | running | unread*) ;; *)
            settled=1
            break
            ;;
        esac
        sleep 3
    done
    [ -n "$settled" ] || {
        bad "$CG_NAME" "the task never settled: $brief"
        return
    }
    seen="$(cg_field "$(cg_model_requests)" authSeen)"
    # The stub prints `model-call ok attempts=<n>`: n > 1 proves the stream was interrupted and retried.
    tries="$(job_output "$id" | sed -n 's/.*model-call ok attempts=\([0-9][0-9]*\).*/\1/p' | sed -n '1p')"
    # job_brief: status|attempts|interruptions|first claimSeq|first reason
    if [ "$status" = succeeded ] && [ "$(printf '%s' "$brief" | cut -d'|' -f2)" = 1 ] &&
        [ "$(printf '%s' "$brief" | cut -d'|' -f4)" = "$claim_before" ] && [ "$seen" = '["fake-key"]' ] &&
        [ "${tries:-0}" -gt 1 ]; then
        ok "$CG_NAME"
    else
        bad "$CG_NAME" "brief: $brief; claimSeq before: $claim_before; authSeen: ${seen:-unread}; model-call attempts: ${tries:-unread} (must be above 1)"
    fi
}

cg_run
kubectl delete pod,service "$CG_MODEL" fake-model -n "$NAMESPACE" --request-timeout=20s --ignore-not-found --wait=false >/dev/null 2>&1 || true

fi
