if selected_phase claude-gateway; then
begin_phase claude-gateway
# --- Claude Code reaches the model through the gateway: board + gateway + driver + the real claude-executor ---------
#
# Run with `npm run test:jobs -- --phase claude-gateway`. The board, the gateway process (start_gateway, on
# $GATEWAY_PORT) and the driver are the real ones, the runner image is the real claude-executor and the model is the
# scripted endpoint. The runner holds no model credential: it calls the gateway with its attempt token, and the gateway
# adds the key stored on the executor's connection. The scripted endpoint reports every credential it saw, so the first
# case proves the upstream saw the stored key and nothing else; the second stops the gateway process while the first
# streamed answer is held and starts it again, and proves Claude Code retried — the attempt did not fail and no new
# claim sequence was taken. The gateway runs on the host, so the stored connection keeps `host.docker.internal`, which
# the host must resolve (Docker Desktop does).

echo
echo '# claude through the gateway (board + gateway + driver + real claude-executor, scripted model)'

cg_db() { # cg_db <sql> -> the one value it selects from this run's database
    compose exec -T -e PGOPTIONS='-c statement_timeout=5000 -c lock_timeout=5000' postgres psql -U factory -d "$DB" -qtA \
        -c "$1" | tr -d '\r'
}

cg_start_model() { # cg_start_model <label> [fake-model-endpoint flags...] -> sets cg_fake_pid and cg_fake_port
    local label="$1"
    shift
    node scripts/fake-model-endpoint.mjs --tool-steps 0 "$@" >"$work/fake-cg-$label.port" &
    cg_fake_pid=$!
    lane_endpoint_started "$cg_fake_pid"
    for _ in $(seq 1 20); do
        [ -s "$work/fake-cg-$label.port" ] && break
        sleep 0.25
    done
    cg_fake_port="$(cat "$work/fake-cg-$label.port")"
    lane_store_executors org "http://host.docker.internal:$cg_fake_port" >/dev/null
}

cg_requests() { # cg_requests -> the scripted model's GET /requests answer
    curl -s --max-time 5 "http://127.0.0.1:$cg_fake_port/requests"
}

if ! node -e "require('dns').lookup('host.docker.internal', (e) => process.exit(e ? 1 : 0))"; then
    bad 'claude-gateway: the host resolves host.docker.internal' \
        'claude-gateway: host.docker.internal does not resolve on this host; add "127.0.0.1 host.docker.internal" to /etc/hosts'
elif ! docker image inspect claude-executor >/dev/null 2>&1; then
    bad 'claude: a task reaches the scripted model through the gateway with the stored key only' \
        'the claude-executor image is missing — run make runners'
else
    stop_driver
    # Auto mode asks the model to classify a Bash call; the scripted endpoint cannot, and the call is blocked.
    RUNNER_SKIP_PERMISSIONS=1 start_driver claude-executor

    cg_start_model plain
    cg_id="$(create_job 'say done' claude)"
    expect_contains 'claude: a task reaches the scripted model through the gateway with the stored key only' \
        "$(await_settled "$cg_id" 300)" succeeded
    cg_seen="$(cg_requests)"
    expect_field 'claude: the upstream saw the stored key and no gateway token' "$cg_seen" authSeen '["fake-key"]'
    if node -e 'process.exit(JSON.parse(process.argv[1]).agentRequests >= 1 ? 0 : 1)' "$cg_seen" 2>/dev/null; then
        ok 'claude: the scripted model answered at least one agent request'
    else
        bad 'claude: the scripted model answered at least one agent request' "endpoint: $cg_seen; gateway: $(tail -5 "$work/gateway.log" | cut -c1-300)"
    fi
    lane_endpoint_stop "$cg_fake_pid"

    cg_start_model held --hold-first-stream-ms 8000
    cg_id="$(create_job 'say done' claude)"
    cg_held=''
    for _ in $(seq 1 120); do
        cg_held="$(node -e 'try { process.stdout.write(String(JSON.parse(process.argv[1]).streamsHeld)); } catch { process.stdout.write(""); }' "$(cg_requests)")"
        [ "$cg_held" = 1 ] && break
        sleep 1
    done
    cg_claim_before="$(cg_db "select claim_seq from job where id = '$cg_id'")"
    # SIGKILL, not SIGTERM: the gateway drains open requests on SIGTERM (server/src/shutdown.ts), which would let the
    # held stream finish and leave nothing to retry.
    kill -9 "$gateway_pid" 2>/dev/null
    wait "$gateway_pid" 2>/dev/null
    gateway_pid=''
    start_gateway
    expect_contains 'claude: a gateway restarted mid-stream is a retried request, not a failed attempt' \
        "$(await_settled "$cg_id" 300)" succeeded
    cg_body="$(body "$(api GET "/api/jobs/$cg_id")")"
    expect_field 'claude: the restarted gateway left one attempt' "$cg_body" attempts 1
    expect_field 'claude: the restarted gateway took no new claim sequence' \
        "{\"claimSeq\":\"$(cg_db "select claim_seq from job where id = '$cg_id'")\"}" claimSeq "$cg_claim_before"
    cg_after="$(cg_requests)"
    expect_field 'claude: the held stream was cut by the lost gateway' "$cg_after" streamsCut 1
    if node -e 'process.exit(JSON.parse(process.argv[1]).agentRequests >= 2 ? 0 : 1)' "$cg_after" 2>/dev/null; then
        ok 'claude: Claude Code retried the model request'
    else
        bad 'claude: Claude Code retried the model request' "endpoint: $cg_after"
    fi
    [ "$cg_held" = 1 ] || bad 'claude: the first streamed answer was held before the gateway restart' "streamsHeld '$cg_held'"
    lane_endpoint_stop "$cg_fake_pid"
    stop_driver
fi

fi
