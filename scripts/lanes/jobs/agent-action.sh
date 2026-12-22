if selected_phase agent-action; then
begin_phase agent-action
# --- The pinned GitHub Action invokes an agent through a real board and driver ----------------
# The Action is the real bundle (scripts/agent-action.ref, or AGENT_ACTION_DIR for local work), run as the
# runner runs it: INPUT_* and GITHUB_* in the environment, outputs read from the GITHUB_OUTPUT file. The board
# is a second one on its own port, AUTH_MODE=github without an identity provider (like the auth phase; agent tokens
# exist only with auth on); an admin's personal token is planted by SQL, as the pinned-skills phase does. The runner
# is the prompt-executing stub.

echo
echo '# agent-action (board + driver + the pinned Action, stub runner)'

AGENT_BASE="http://127.0.0.1:$AGENT_PORT"
AGENT_DRV="drv_$(openssl rand -hex 32)"
ACTION_DIR="${AGENT_ACTION_DIR:-$work/agent-action}"
# GitHub run ids are numeric, and the board only accepts a numeric run in source_url.
AGENT_RUN_ID="${RUN_ID//-/}"
AGENT_KEY_PREFIX="$SMOKE_REPO/lane/agent/$AGENT_RUN_ID/"
AGENT_ORG="$((900000 + RANDOM))"

kill "$server_pid" 2>/dev/null
wait "$server_pid" 2>/dev/null
server_pid=""

agent_board_up() { # starts the board on AGENT_PORT and waits for /api/ready; returns 1 when it never answers
    env "${SECRET_STORE_ENV[@]}" DATABASE_URL="$DATABASE_URL" PORT="$AGENT_PORT" HOST=127.0.0.1 AUTH_MODE=github \
        GITHUB_OAUTH_CLIENT_ID=stub-client GITHUB_OAUTH_CLIENT_SECRET=stub-secret \
        SESSION_SECRET=a-job-harness-session-secret-32-chars \
        REPO_CLONE_BASE="$PLAN_BASE" DRIVER_CREDENTIAL_SHA256="$(credential_sha256 "$AGENT_DRV")" \
        node server/dist/offline.js >>"$work/agent-server.log" 2>&1 &
    server_pid=$!
    for _ in $(seq 1 40); do
        [ "$(status "$(BASE="$AGENT_BASE" api GET /api/ready)")" = '200' ] && return 0
        sleep 1
    done
    return 1
}
agent_action_run() { # agent_action_run <attempt> <outputs-file> <log-file> [NAME=value ...] -> the Action's exit code
    local attempt="$1" out="$2" log="$3" rc
    shift 3
    : >"$out"
    env -i PATH="$PATH" HOME="$work" GITHUB_REPOSITORY="$SMOKE_REPO" GITHUB_WORKFLOW=lane GITHUB_JOB=agent \
        GITHUB_RUN_ID="$AGENT_RUN_ID" GITHUB_RUN_ATTEMPT="$attempt" GITHUB_EVENT_NAME=workflow_dispatch \
        GITHUB_EVENT_PATH="$work/agent-action-event.json" GITHUB_ACTOR=lane GITHUB_OUTPUT="$out" \
        "INPUT_BOARD-URL=$AGENT_BASE" INPUT_AGENT="$AGENT_ID" INPUT_TOKEN="$AGENT_TOKEN" INPUT_WAIT=true \
        INPUT_TIMEOUT=240 INPUT_REPLY=none "$@" node "$ACTION_DIR/dist/index.js" >"$log" 2>&1
    rc=$?
    lane_scrub_secret "$log" "$AGENT_TOKEN"
    return "$rc"
}
agent_out() { # agent_out <outputs-file> <name> -> the first line of one output
    awk -v n="$2" 'index($0, n "<<") == 1 { getline v; print v; exit }' "$1"
}
agent_admin_token() { # agent_admin_token -> an admin member's personal token, in an organization that tracks the smoke repository
    local token hash
    read -r token hash < <(node -e '
const c = require("node:crypto");
const t = "fat_" + c.randomBytes(32).toString("base64url");
process.stdout.write(t + " " + c.createHash("sha256").update(t).digest("hex"));
')
    compose exec -T postgres psql -U factory -d "$DB" -qtA -v ON_ERROR_STOP=1 -v "org=$AGENT_ORG" \
        -v "login=lane-agent-admin-$RUN_ID" -v "hash=$hash" -v "repo=$SMOKE_REPO" -f - >/dev/null 2>&1 <<'SQL' || return 1
insert into organization (id, name) values (:'org', :'org') on conflict do nothing;
insert into session_branch (org_id, agent, session_id, repo, branch, first_seen, last_seen)
values (:'org', 'claude-code', 'test-jobs-agent-action', :'repo', 'main', now(), now()) on conflict do nothing;
with u as (
    insert into app_user (github_user_id, github_login)
    values ((1000000000 + floor(random() * 1000000000000))::bigint, :'login') returning id
), m as (
    insert into org_membership (org_id, github_login, user_id, role, claimed_at)
    select :'org', :'login', u.id, 'admin', now() from u
)
insert into access_token (org_id, kind, user_id, created_by, label, token_hash)
select :'org', 'personal', u.id, u.id, 'test-jobs', decode(:'hash', 'hex') from u;
SQL
    give_org_installation "$AGENT_ORG" >/dev/null || return 1
    printf '%s' "$token"
}
agent_rows() { # agent_rows -> how many invocations this run's keys hold
    compose exec -T postgres psql -U factory -d "$DB" -Atc \
        "select count(*) from agent_invocation where dedupe_key like '$AGENT_KEY_PREFIX%'" 2>/dev/null
}

printf '{}' >"$work/agent-action-event.json"
if [ -z "${AGENT_ACTION_DIR:-}" ]; then
    git clone --quiet https://github.com/Bellows-AI/agent-action "$ACTION_DIR" 2>"$work/agent-action-clone.err" &&
        git -C "$ACTION_DIR" checkout --quiet "$(tr -d '[:space:]' <"$REPO/scripts/agent-action.ref")" 2>>"$work/agent-action-clone.err"
fi
if [ ! -f "$ACTION_DIR/dist/index.js" ]; then
    bad 'agent-action: the pinned Action checkout has its bundle' "$(tail -3 "$work/agent-action-clone.err" 2>/dev/null)"
elif ! agent_board_up; then
    bad 'agent-action: the board came up' "$(tail -5 "$work/agent-server.log")"
else
    ok 'agent-action: the board came up'
    AGENT_ADMIN="$(agent_admin_token)"
    agent_setup_failure=''
    agent_conn="$(AUTH_HEADER="Bearer $AGENT_ADMIN" BASE="$AGENT_BASE" lane_connection_id "http://$LANE_HOST:9" org 2>&1)"
    lane_is_uuid "$agent_conn" || agent_setup_failure="org connection: ${agent_conn:0:200}"
    if [ -z "$agent_setup_failure" ]; then
        # The agent resolves an ORGANIZATION executor: saved through the org route, not the member's workspace list.
        agent_exec="$(AUTH_HEADER="Bearer $AGENT_ADMIN" BASE="$AGENT_BASE" api POST /api/org/executors "{\"name\":\"claude\",\"type\":\"claude-code\",\"config\":{},\"providerConnectionId\":\"$agent_conn\"}")"
        case "${agent_exec%%$'\t'*}" in
        2??) ;;
        *) agent_setup_failure="org executor: status ${agent_exec%%$'\t'*} $(field "${agent_exec#*$'\t'}" error)" ;;
        esac
    fi
    if [ -z "$agent_setup_failure" ]; then
        created="$(AUTH_HEADER="Bearer $AGENT_ADMIN" BASE="$AGENT_BASE" api POST /api/agents "{\"slug\":\"lane-agent\",\"name\":\"Lane agent\",\"promptTemplate\":\"printf done\",\"repos\":[\"$SMOKE_REPO\"],\"repo\":\"$SMOKE_REPO\",\"executor\":\"claude\"}")"
        AGENT_ID="$(field "${created#*$'\t'}" id)"
        case "${created%%$'\t'*}" in
        2??) lane_is_uuid "$AGENT_ID" || agent_setup_failure="agent: the id is not a uuid" ;;
        *) agent_setup_failure="agent: status ${created%%$'\t'*} $(field "${created#*$'\t'}" error)" ;;
        esac
    fi
    if [ -z "$agent_setup_failure" ]; then
        minted="$(AUTH_HEADER="Bearer $AGENT_ADMIN" BASE="$AGENT_BASE" api POST "/api/agents/$AGENT_ID/tokens" '{"label":"lane"}')"
        AGENT_TOKEN="$(field "${minted#*$'\t'}" token)"
        case "${minted%%$'\t'*}" in
        2??) case "$AGENT_TOKEN" in agt_?*) ;; *) AGENT_TOKEN='' agent_setup_failure="token: the answer holds no agt_ token" ;; esac ;;
        *) AGENT_TOKEN='' agent_setup_failure="token: status ${minted%%$'\t'*} $(field "${minted#*$'\t'}" error)" ;;
        esac
    fi
    if [ -n "$agent_setup_failure" ]; then
        bad 'agent-action: an agent and its token were created' "$agent_setup_failure"
    else
        disruption_driver JOB_BOARD_URL="$AGENT_BASE" DRIVER_CREDENTIAL="$AGENT_DRV"

        out1="$work/agent-out-1"
        agent_action_run 1 "$out1" "$work/agent-run-1.log"
        [ "$?" -eq 0 ] && [ "$(agent_out "$out1" status)" = 'succeeded' ] && [ -n "$(agent_out "$out1" task-id)" ] &&
            ok 'agent-action: wait settles the task succeeded' ||
            bad 'agent-action: wait settles the task succeeded' "$(tail -5 "$work/agent-run-1.log")"
        printf '%s\n' "$(agent_out "$out1" task-id)" >>"$work/created-jobs"

        out1b="$work/agent-out-1b"
        agent_action_run 1 "$out1b" "$work/agent-run-1b.log" INPUT_WAIT=false
        [ -n "$(agent_out "$out1" invocation-id)" ] && [ "$(agent_out "$out1b" invocation-id)" = "$(agent_out "$out1" invocation-id)" ] &&
            [ "$(agent_out "$out1b" task-id)" = "$(agent_out "$out1" task-id)" ] && [ "$(agent_rows)" = '1' ] &&
            ok 'agent-action: the same dedupe key returns the same invocation' ||
            bad 'agent-action: the same dedupe key returns the same invocation' "rows=$(agent_rows) $(tail -3 "$work/agent-run-1b.log")"

        out2="$work/agent-out-2"
        agent_action_run 2 "$out2" "$work/agent-run-2.log" INPUT_WAIT=false
        [ -n "$(agent_out "$out2" task-id)" ] && [ "$(agent_out "$out2" task-id)" != "$(agent_out "$out1" task-id)" ] &&
            ok 'agent-action: a new run attempt starts a second task' ||
            bad 'agent-action: a new run attempt starts a second task' "$(tail -3 "$work/agent-run-2.log")"
        printf '%s\n' "$(agent_out "$out2" task-id)" >>"$work/created-jobs"

        # The driver is stopped so the third task stays queued: the Action is certainly waiting when the board dies.
        stop_driver
        out3="$work/agent-out-3"
        agent_action_run 3 "$out3" "$work/agent-run-3.log" &
        action_pid=$!
        for _ in $(seq 1 30); do grep -q 'invoked ' "$work/agent-run-3.log" && break; sleep 1; done
        kill "$server_pid" 2>/dev/null
        wait "$server_pid" 2>/dev/null
        # The board stays down until the Action has met its absence (it polls every 10 s), however long that takes.
        for _ in $(seq 1 60); do grep -q 'the board gave no answer' "$work/agent-run-3.log" && break; sleep 1; done
        agent_board_up
        disruption_driver JOB_BOARD_URL="$AGENT_BASE" DRIVER_CREDENTIAL="$AGENT_DRV"
        wait "$action_pid"
        action_exit=$?
        [ "$action_exit" -eq 0 ] && [ "$(agent_out "$out3" status)" = 'succeeded' ] &&
            grep -q 'the board gave no answer' "$work/agent-run-3.log" &&
            ok 'agent-action: a board restart mid-wait does not fail the Action' ||
            bad 'agent-action: a board restart mid-wait does not fail the Action' "exit $action_exit: $(tail -6 "$work/agent-run-3.log")"
        printf '%s\n' "$(agent_out "$out3" task-id)" >>"$work/created-jobs"
        stop_driver
    fi
fi
fi
