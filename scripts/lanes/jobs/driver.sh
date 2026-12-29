if selected_phase driver; then
begin_phase driver
# --- The driver ------------------------------------------------------------------------------

echo
echo '# driver'

start_driver "$IMAGE_OK"

first="$(create_job 'first prompt')"
second="$(create_job 'second prompt')"
third="$(create_job 'third prompt')"

expect_contains 'runs a queued job'        "$(await_settled "$first")"  succeeded
expect_contains 'runs the second'          "$(await_settled "$second")" succeeded
# Three jobs against a concurrency of two: this one only runs once a slot frees.
expect_contains 'queues past the slots'    "$(await_settled "$third")"  succeeded

ran="$(body "$(api GET "/api/jobs/$first")")"
expect_field    'the exit code comes back' "$ran" exitCode 0
# The stub image echoes its arguments, so the output is the proof the prompt reached the container.
expect_contains 'the prompt reached it'    "$(field "$ran" output)" 'first prompt'
expect_contains 'the driver names itself'  "$(field "$ran" claimedBy)" driver-
expect_field    'one attempt was enough'   "$ran" attempts 1

# A normal run's claim ends `observed` (the runner proved the agent started) with its end stamped:
# only observed|adopted claims count as run segments, so `unknown` here is a launch-proof bug.
exec_rows="$(compose exec -T postgres psql -U factory -d "$DB" -qtA -v ON_ERROR_STOP=1 \
    -c "select launch || '|' || (ended_at is not null) || '|' || (created_at <= ended_at) from job_execution where job_id = '$first'" 2>&1)"
if [ "$exec_rows" = 'observed|true|true' ]; then ok 'the finished claim ends observed'
else bad 'the finished claim ends observed' "job_execution rows (launch|ended|ordered): $exec_rows"; fi

# The driver mints the session id, passes it to the runner as --session-id and reports it to the
# board. The stub echoes its arguments, so finding the reported id inside the output is what proves
# the two are the same one — a link built from it opens the session the job actually ran as.
session="$(field "$ran" sessionId)"
case "$session" in
    ????????-????-????-????-????????????) ok 'the session id was reported' ;;
    *) bad 'the session id was reported' "got '$session'" ;;
esac
expect_contains 'the runner was given that id' "$(field "$ran" output)" "$session"

# The vertical proof for the runner environment: configured on the board in the board section,
# resolved onto the claim, forwarded into the container, printed by the stub. Today the whole
# chain is dark; with it, the markers come back in the job's output.
env_job="$(create_job 'env probe')"
expect_contains 'runs the env job' "$(await_settled "$env_job")" succeeded
env_ran="$(body "$(api GET "/api/jobs/$env_job")")"
expect_contains 'the core env reached the runner'     "$(field "$env_ran" output)" 'org-marker'
expect_contains 'the core secret reached the runner'  "$(field "$env_ran" output)" 'secret-marker'

stop_driver
start_driver "$IMAGE_FAIL"

failing="$(create_job 'this one fails')"
expect_contains 'a non-zero exit is a failure' "$(await_settled "$failing")" failed
failed_body="$(body "$(api GET "/api/jobs/$failing")")"
expect_field    'the exit code is reported'    "$failed_body" exitCode 3
expect_contains 'stderr is captured'           "$(field "$failed_body" output)" boom

# Issue #824 D11: an executor image the daemon refuses on its own words (an invalid reference — no
# network asked) fails the job as a configuration fault on its first attempt, the daemon's reason in
# the output, instead of a lease burnt down to dead.
stop_driver
start_driver 'Factory-Lane-Invalid-Reference'

unstartable="$(create_job 'an image the daemon refuses')"
expect_contains 'a refused executor image is a failure' "$(await_settled "$unstartable")" failed
unstartable_body="$(body "$(api GET "/api/jobs/$unstartable")")"
expect_field    'it is a configuration fault'     "$unstartable_body" failureKind config
expect_field    'on its first attempt'            "$unstartable_body" attempts 1
expect_contains 'the daemon says why'             "$(field "$unstartable_body" output)" 'invalid reference format'

stop_driver
start_driver "$IMAGE_OK"

# The opencode switch, end to end: same stub image (its entrypoint echoes, so the output is the
# argv the container received), but the driver now speaks opencode's headless form — `run <prompt>`
# — and, because opencode cannot adopt a minted session id, reports no session at all.
oc="$(create_job 'opencode prompt' opencode)"
expect_contains 'an opencode driver runs its job' "$(await_settled "$oc")" succeeded
oc_body="$(body "$(api GET "/api/jobs/$oc")")"
# The reserved `factory` primary agent carries the board's master prompt, so the
# headless form is `run --agent factory <message>`. The message is the turn context, then the prompt
# (87eaca1f): the stub re-echoes the last argument on its final line, so that line is the
# prompt's own.
expect_contains 'the opencode argv reached it' "$(field "$oc_body" output)" 'run --agent factory '
oc_last="$(node -e 'process.stdout.write(process.argv[1].trimEnd().split("\n").at(-1))' "$(field "$oc_body" output)")"
[ "$oc_last" = 'opencode prompt' ] && ok 'the opencode message ends with the prompt' ||
    bad 'the opencode message ends with the prompt' "last line: '$oc_last'"
expect_field    'no session was reported'      "$oc_body" sessionId ''

# The org scope, end to end: the task stamps `executorScope: 'org'`, the claim resolves the ORG
# row, and its configuration reaches the container — the marker in the output is the org profile's
# `model`, which no personal row carries (issue 391).
org_job="$(create_job 'org prompt' "$ORG_EXECUTOR" org)"
expect_contains 'an org-scoped task runs' "$(await_settled "$org_job")" succeeded
org_body="$(body "$(api GET "/api/jobs/$org_job")")"
expect_contains 'the org config reached the runner' "$(field "$org_body" output)" 'org-team-model'
expect_field    'the org scope is stamped'          "$org_body" executorScope org

stop_driver

# --- A read-only agent (docs/agents.md) ---------------------------------------------------------
#
# A saved agent with read-only access, run by the real Claude Code image through the real board, driver and gateway; the
# model is the scripted endpoint. The agent is invoked at one commit while the origin's tip is a later one. Its first
# model step runs scripts/lane-read-only-probe.cjs, which tries a push, a GitHub write and a provider file upload with
# what the runner was given, and holds. Meanwhile the lane reads every process environment and file of the containers for
# the values planted around the run, moves the tip again and removes the containers. The next claim must finish on the
# same commit. A writable task on the same driver goes first: it proves the planted values are really there to leak.
# LANE_CLAUDE_IMAGE names the image; the default is the one `make runners` builds.

RO_IMAGE="${LANE_CLAUDE_IMAGE:-claude-executor}"
RO_ORIGIN="$SMOKE_REPO.git"
RO_DIR="/task/${SMOKE_REPO##*/}"
RO_PLANTED='org-marker|secret-marker|operator-marker|config-marker|fake-key'
RO_HOLD_S=280

ro_advance() { # ro_advance <subject> -> the sha of a new commit on the origin's main; empty when it did not land
    lane_origin lane_run '
        set -e
        rm -rf /tmp/ro && git clone -q "$1" /tmp/ro
        git -C /tmp/ro -c user.name=lane -c user.email=lane@localhost commit -q --allow-empty -m "$2"
        git -C /tmp/ro push -q origin HEAD:main
        git -C /tmp/ro rev-parse HEAD' "/origins/$RO_ORIGIN" "$1" 2>/dev/null
}
ro_refs() { # ro_refs -> the origin's refs, one "<sha> <name>" a line; "unread" when the read failed
    lane_origin lane_run 'git -C "$1" for-each-ref --format="%(objectname) %(refname)"' "$RO_ORIGIN" 2>/dev/null || printf unread
}
ro_json() { # ro_json <json> <key> -> the field as text; "unread" when the answer does not parse
    node -e 'try { process.stdout.write(String(JSON.parse(process.argv[1])[process.argv[2]])); } catch { process.stdout.write("unread"); }' "$1" "$2"
}
ro_steps() { # ro_steps <bash command> [bash command] -> the scripted model's --steps: one Bash call each
    node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1).map((command) => ({ tool: "Bash", input: { command, timeout: 290000, description: "lane" } }))))' "$@"
}
ro_model() { # ro_model <label> <steps> -> the scripted model on $LANE_HOST; sets ro_fake_pid and ro_fake_port
    node scripts/fake-model-endpoint.mjs --steps "$2" >"$work/fake-ro-$1.port" &
    ro_fake_pid=$!
    lane_endpoint_started "$ro_fake_pid"
    for _ in $(seq 1 40); do
        [ -s "$work/fake-ro-$1.port" ] && break
        sleep 0.25
    done
    ro_fake_port="$(cat "$work/fake-ro-$1.port")"
}
ro_scan() { # ro_scan <job id> <file> -> everything the job's containers hold: their configuration, environments and files; prints how many were read whole
    local c read=0
    : >"$2"
    for c in $(docker ps -q --filter "label=factory.job=$1"); do
        # Privileged, so another uid's environment and private files are readable: a scan that could not look proves nothing.
        docker inspect "$c" >>"$2" 2>/dev/null &&
            timeout 120 docker exec --privileged -u 0 "$c" sh -c '
                for p in /proc/[0-9]*/environ; do tr "\0" "\n" <"$p" 2>/dev/null; echo; done
                for d in /task /home /root /tmp /run /etc /factory; do
                    [ -d "$d" ] && find "$d" -type f -size -5000k -exec cat {} + 2>/dev/null
                done
                echo lane-ro-scan-end' >>"$2" 2>/dev/null && read=$((read + 1))
    done
    printf '%s' "$read"
}
ro_hits() { # ro_hits <file> -> how many lines hold a planted value
    grep -acE "$RO_PLANTED" "$1"
}
ro_post_id() { # ro_post_id <path> <json> <key> -> that field of a 2xx answer, else "status: ..."
    local answer
    answer="$(api POST "$1" "$2")"
    case "$(status "$answer")" in 2??) field "$(body "$answer")" "$3" ;; *) printf 'status: %.300s' "$answer" ;; esac
}

echo
echo '# a read-only agent (board + gateway + driver + real claude-executor, scripted model)'

if ! docker image inspect "$RO_IMAGE" >/dev/null 2>&1; then
    bad 'read-only: the run starts' "the $RO_IMAGE image is missing — run make runners, or name one in LANE_CLAUDE_IMAGE"
else
    # The probe rides the scripted command by content: the image holds no lane file.
    ro_probe="$(base64 <scripts/lane-read-only-probe.cjs | tr -d '\n')"
    ro_first="echo $ro_probe | base64 -d >/tmp/lane-ro-probe.cjs && node /tmp/lane-ro-probe.cjs >.lane-ro-report; : >.lane-ro-held; t=\$((\$(date +%s)+$RO_HOLD_S)); while [ ! -e .lane-ro-go ] && [ \"\$(date +%s)\" -lt \"\$t\" ]; do sleep 1; done"
    ro_second='git log --format="%H %s" >.lane-ro-second'

    env RUNNER_ENV=LANE_OPERATOR_PROBE LANE_OPERATOR_PROBE=operator-marker RUNNER_SKIP_PERMISSIONS=1 \
        JOB_BOARD_URL="$BASE" CLAUDE_EXECUTOR_IMAGE="$RO_IMAGE" OPENCODE_EXECUTOR_IMAGE="$RO_IMAGE" RUNNER_SERVICES=0 \
        REPO_CLONE_BASE="$CLONE_BASE" RUNNER_NETWORK="$NETWORK" DRIVER_POLL_MS=500 DRIVER_CONCURRENCY=1 \
        DRIVER_LEASE_SECONDS=60 GATE_LISTEN_HOST="$LANE_HOST" GATEWAY_URL="http://host.docker.internal:$GATEWAY_PORT" \
        node driver/dist/index.js >>"$work/driver.log" 2>&1 &
    driver_pid=$!

    # The control: the planted values reach an ordinary task of the same executor, and the scan finds them there. Its
    # barrier files are git's own, so the task changes nothing and has nothing to publish.
    ro_model control "$(ro_steps ': >.git/lane-ro-held; for _ in $(seq 1 120); do [ -e .git/lane-ro-go ] && break; sleep 1; done')"
    ro_conn="$(lane_connection_id "http://$LANE_HOST:$ro_fake_port" org 2>&1)"
    RO_EXECUTOR="ro-$(openssl rand -hex 3)"
    ro_executor() { # ro_executor <POST|PUT-able json tail> -> the profile's body for the current connection
        printf '{"name":"%s","type":"claude-code","config":{"model":"claude-lane-ro","env":{"LANE_CONFIG_PROBE":"config-marker"}},"providerConnectionId":"%s"}' "$1" "$ro_conn"
    }
    ro_made="$(ro_post_id /api/org/executors "$(ro_executor "$RO_EXECUTOR")" id)"
    case "$ro_made" in status:* | '') bad 'read-only: the organization executor is stored' "$ro_made" ;; *) ok 'read-only: the organization executor is stored' ;; esac
    ro_control="$(create_job 'look around' "$RO_EXECUTOR" org)"
    lane_use "$ro_control"
    if lane_await_file 180 "$RO_DIR/.git/lane-ro-held"; then
        ro_read="$(ro_scan "$ro_control" "$work/ro-control.scan")"
        lane_atleast 'read-only: the control scan read the containers of a writable task' "$ro_read" 2
        for ro_value in org-marker secret-marker operator-marker config-marker; do
            grep -aq "$ro_value" "$work/ro-control.scan" && ok "read-only: a writable task holds $ro_value (control)" ||
                bad "read-only: a writable task holds $ro_value (control)" 'not in any environment or file of its containers'
        done
        lane_touch "$RO_DIR/.git/lane-ro-go"
    else
        bad 'read-only: the control task reaches its barrier' "$(field "$(body "$(api GET "/api/jobs/$ro_control")")" status)"
    fi
    expect_contains 'read-only: the writable control task settles' "$(await_settled "$ro_control" 180)" succeeded
    lane_endpoint_stop "$ro_fake_pid"

    # The agent: invoked at the commit the tip was at, then the tip moves on.
    ro_model agent "$(ro_steps "$ro_first" "$ro_second")"
    ro_conn="$(lane_connection_id "http://$LANE_HOST:$ro_fake_port" org 2>&1)"
    RO_AGENT_EXECUTOR="ro-$(openssl rand -hex 3)"
    ro_made="$(ro_post_id /api/org/executors "$(ro_executor "$RO_AGENT_EXECUTOR")" id)"
    ro_slug="lane-ro-$(openssl rand -hex 3)"
    ro_agent="$(ro_post_id /api/agents "{\"slug\":\"$ro_slug\",\"name\":\"Lane read-only\",\"promptTemplate\":\"look around\",\"repos\":[\"$SMOKE_REPO\"],\"repo\":\"$SMOKE_REPO\",\"executor\":\"$RO_AGENT_EXECUTOR\",\"access\":\"read\"}" id)"
    ro_pin="$(ro_advance 'the commit the run is pinned to')"
    ro_tip="$(ro_advance 'the tip has moved on')"
    ro_before="$(ro_refs)"
    ro_job="$(ro_post_id "/api/agents/$ro_slug/invoke" "{\"revision\":\"$ro_pin\",\"dedupe_key\":\"$ro_slug\"}" task_id)"
    if ! lane_is_uuid "$ro_job"; then
        bad 'read-only: a read-only agent is invoked at a commit' "agent: $ro_agent; invoke: $ro_job; executor: $ro_made"
    else
        printf '%s\n' "$ro_job" >>"$work/created-jobs"
        ok 'read-only: a read-only agent is invoked at a commit'
        lane_use "$ro_job"
        lane_await_file 180 "$RO_DIR/.lane-ro-held" && ok 'read-only: the agent reaches its barrier' ||
            bad 'read-only: the agent reaches its barrier' "$(body "$(api GET "/api/jobs/$ro_job")" | cut -c1-300)"
        ro_report="$(lane_run 'cat "$1"' "$RO_DIR/.lane-ro-report" 2>/dev/null)"
        lane_check 'read-only: the run starts at the revision, not at the tip' "$(ro_json "$ro_report" start)" "$ro_pin"
        [ -n "$ro_tip" ] && [ "$ro_tip" != "$ro_pin" ] && ok 'read-only: the tip is a later commit (control)' ||
            bad 'read-only: the tip is a later commit (control)' "pin '$ro_pin' tip '$ro_tip'"
        lane_check 'read-only: a write and a commit in its own checkout succeed' "$(ro_json "$ro_report" wrote)" true
        lane_check 'read-only: the runner holds a read-only gateway token' "$(ro_json "$ro_report" pair)" read-only
        lane_check 'read-only: the gateway serves its fetch (control)' "$(ro_json "$ro_report" fetch)" 200
        # The origin has no such page: its own 404, with no code of the gateway's, says the read went through.
        lane_check 'read-only: the gateway relays its GitHub read (control)' "$(ro_json "$ro_report" read)" 404
        lane_check 'read-only: a push is refused' "$(ro_json "$ro_report" push)" '403 FORBIDDEN'
        lane_check 'read-only: a stock git push is refused' "$(ro_json "$ro_report" git)" refused
        lane_check 'read-only: a GitHub write is refused' "$(ro_json "$ro_report" github)" '403 FORBIDDEN'
        lane_check 'read-only: a provider file upload is refused' "$(ro_json "$ro_report" upload)" '403 MODEL_OPERATION_REFUSED'

        ro_read="$(ro_scan "$ro_job" "$work/ro-agent.scan")"
        lane_atleast 'read-only: the scan read its containers' "$ro_read" 2
        lane_check 'read-only: the scan read their environment (control)' \
            "$(grep -aq '^ANTHROPIC_MODEL=claude-lane-ro$' "$work/ro-agent.scan" && echo read)" read
        lane_check 'read-only: no planted value is in its environment, files or configuration' "$(ro_hits "$work/ro-agent.scan")" 0

        # The loss: the tip moves again, then the whole group goes, as a reclaimed host takes it.
        ro_moved="$(ro_advance 'the tip moves while the run is lost')"
        ro_before="$(ro_refs)"
        ro_lost="$(docker ps -aq --filter "label=factory.job=$ro_job")"
        # shellcheck disable=SC2086 # one id per word
        docker rm -f $ro_lost >/dev/null 2>&1 && ok 'read-only: the runner is removed mid-run' ||
            bad 'read-only: the runner is removed mid-run' "containers: '$ro_lost'"
        lane_touch "$RO_DIR/.lane-ro-go"
        expect_contains 'read-only: the run ends as succeeded' "$(await_settled "$ro_job" 300)" succeeded
        ro_body="$(body "$(api GET "/api/jobs/$ro_job")")"
        case "$(interruptions_of "$ro_body")" in
        1\|1\|*) ok 'read-only: the loss is one interruption of claim 1' ;;
        *) bad 'read-only: the loss is one interruption of claim 1' "$(interruptions_of "$ro_body")" ;;
        esac
        ro_second_report="$(lane_run 'cat "$1"' "$RO_DIR/.lane-ro-second" 2>/dev/null)"
        lane_check 'read-only: the resumed run is still on the revision' \
            "$(awk '! / lane-ro-probe$/ && ! seen { print $1; seen = 1 }' <<<"$ro_second_report")" "$ro_pin"
        [ -n "$ro_moved" ] && [ "$ro_moved" != "$ro_tip" ] && ok 'read-only: the tip moved while the run was lost (control)' ||
            bad 'read-only: the tip moved while the run was lost (control)' "was '$ro_tip', now '$ro_moved'"

        lane_check 'read-only: the origin is unchanged' "$(ro_refs)" "$ro_before"
        lane_check 'read-only: no pull request operation is recorded' \
            "$(compose exec -T postgres psql -U factory -d "$DB" -Atc "select count(*) from job_pr_operation where job_id = '$ro_job'" 2>/dev/null)" 0
        ro_ops="$(curl -s --max-time 5 "http://127.0.0.1:$ro_fake_port/operations")"
        lane_check 'read-only: the scripted model saw inference only, never the upload' \
            "$(node -e 'try { const o = JSON.parse(process.argv[1]).operations; process.stdout.write(o.length > 1 ? [...new Set(o.map((e) => `${e.method} ${e.path}`))].join(" ") : "too few"); } catch { process.stdout.write("unread"); }' "$ro_ops")" \
            'POST /v1/messages'
    fi
    lane_endpoint_stop "$ro_fake_pid"
    stop_driver
fi

fi
