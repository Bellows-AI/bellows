if selected_phase subtasks; then
begin_phase subtasks
# --- What a subtask may read and change (docs/subtasks.md) ----------------------------------------
#
# A coordinator (a task with no repository) starts a read-only subtask through the board's MCP tool, from inside a real
# claude-executor run on the real board, driver and gateway; the models are scripted endpoints, one per run, because a
# scripted endpoint hands out its steps by request count. scripts/lane-subtask-probe.cjs is the coordinator's and the
# subtask's only act: the coordinator starts the subtask and holds, the subtask reads, tries to write, rename and delete,
# writes in its own scratch, and writes what happened to a file the lane reads. Each refusal has a control that succeeds
# (the read, the scratch write, the copy). Cases: the subtask reads a file the coordinator just wrote and a later change of
# it; a write to /source is refused and /task is writable; with a named repository the checkout refuses a write, a rename
# and a delete while a copy in scratch can be changed; a follow-up of it stays on the same commit though the origin moved on.
# The coordinators reach the board's MCP tools through the gateway's bellows route, so this phase runs its own board and
# gateway: the board with MCP_ENABLED on a loopback PUBLIC_URL (the config refuses any other http origin, and a loopback bind
# is what lets it), the gateway with GATEWAY_BOARD_URL naming it. Only host processes reach the board (the lane, the driver,
# the gateway), so its base is the loopback address for the phase. The phase puts the ordinary board and gateway back.
# A driver with one slot (the end of the phase): a coordinator starts two subtasks, an ordinary task queued beside it waits, the
# subtasks run one after the other on the coordinator's slot, and the ordinary task starts after the coordinator.
# Not here: the cases that need part C (a repository task as the caller, the relay, delegation off).
# LANE_CLAUDE_IMAGE names the image; the default is the one `make runners` builds.

echo
echo '# subtasks (board + gateway + driver + real claude-executor, scripted models)'

ST_IMAGE="${LANE_CLAUDE_IMAGE:-claude-executor}"
ST_ORIGIN="$SMOKE_REPO.git"
ST_REPO_DIR="/factory/checkout/${SMOKE_REPO##*/}"
ST_TAG="$(openssl rand -hex 3)"

st_json() { # st_json <json> <key> -> the field as text; "unread" when the answer does not parse
    node -e 'try { process.stdout.write(String(JSON.parse(process.argv[1])[process.argv[2]])); } catch { process.stdout.write("unread"); }' "$1" "$2"
}
st_post_id() { # st_post_id <path> <json> <key> -> that field of a 2xx answer, else "status: ..."
    local answer
    answer="$(api POST "$1" "$2")"
    case "$(status "$answer")" in 2??) field "$(body "$answer")" "$3" ;; *) printf 'status: %.300s' "$answer" ;; esac
}
st_steps() { # st_steps <bash command>... -> the scripted model's --steps: one Bash call each
    node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1).map((command) => ({ tool: "Bash", input: { command, timeout: 590000, description: "lane" } }))))' "$@"
}
st_steps_resumed() { # st_steps_resumed <bash command> -> one Bash call, a step that ends the turn, then the same call again
    # A scripted endpoint hands out its steps by request count. The run's second request names a tool the CLI does not offer,
    # which ends the turn; a follow-up is the third request and runs the call again, so the probe runs once per run.
    node -e 'const call = { tool: "Bash", input: { command: process.argv[1], timeout: 590000, description: "lane" } };
        process.stdout.write(JSON.stringify([call, { tool: "LaneEndTurn", input: {} }, call]))' "$1"
}
st_model() { # st_model <label> <steps> -> the scripted model on $LANE_HOST; sets st_fake_pid and st_fake_port
    node scripts/fake-model-endpoint.mjs --steps "$2" >"$work/fake-st-$1.port" &
    st_fake_pid=$!
    lane_endpoint_started "$st_fake_pid"
    for _ in $(seq 1 40); do
        [ -s "$work/fake-st-$1.port" ] && break
        sleep 0.25
    done
    st_fake_port="$(cat "$work/fake-st-$1.port")"
}
st_executor() { # st_executor <name> <port> -> the organization executor that runs against that endpoint; its id, else "status: ..."
    local connection
    connection="$(lane_connection_id "http://$LANE_HOST:$2" org 2>&1)"
    st_post_id /api/org/executors "{\"name\":\"$1\",\"type\":\"claude-code\",\"config\":{\"model\":\"claude-lane-st\"},\"providerConnectionId\":\"$connection\"}" id
}
st_coordinator() { # st_coordinator <command> <executor> -> a task with no repository, recorded for teardown
    local payload id
    payload="$(node -e 'process.stdout.write(JSON.stringify({ command: process.argv[1], executor: process.argv[2], executorScope: "org" }))' "$1" "$2")"
    id="$(field "$(body "$(api POST /api/jobs "$payload")")" id)"
    printf '%s\n' "$id" >>"$work/created-jobs"
    printf '%s' "$id"
}
st_cat() { # st_cat <path> -> the file in the volume lane_use names; empty when it is not there
    lane_run 'cat "$1"' "$1" 2>/dev/null
}
st_advance() { # st_advance <subject> -> the sha of a new commit on the origin's main; empty when it did not land
    lane_origin lane_run '
        set -e
        rm -rf /tmp/st && git clone -q "$1" /tmp/st
        git -C /tmp/st -c user.name=lane -c user.email=lane@localhost commit -q --allow-empty -m "$2"
        git -C /tmp/st push -q origin HEAD:main
        git -C /tmp/st rev-parse HEAD' "/origins/$ST_ORIGIN" "$1" 2>/dev/null
}
st_seed() { # st_seed -> a tracked file on the origin's main (the fixtures start with an empty commit), so a checkout has a file to read
    lane_origin lane_run '
        set -e
        rm -rf /tmp/st && git clone -q "$1" /tmp/st
        printf "tracked\n" >/tmp/st/note.txt
        git -C /tmp/st add note.txt
        git -C /tmp/st -c user.name=lane -c user.email=lane@localhost commit -q -m "a tracked file for the subtask lane"
        git -C /tmp/st push -q origin HEAD:main
        git -C /tmp/st rev-parse HEAD' "/origins/$ST_ORIGIN" 2>/dev/null
}
st_probe_b64="$(base64 <scripts/lane-subtask-probe.cjs | tr -d '\n')"
st_probe() { # st_probe <args...> -> the Bash text that puts the probe in the container and runs it with those arguments, each whole
    # The hold outlasts every wait of this phase (the Bash tool ends a call at 590 s, so no more is possible): a run that ends before the lane is done takes its subtask with it.
    local quoted='' arg
    for arg in "$@"; do quoted="$quoted $(printf '%q' "$arg")"; done
    printf 'echo %s | base64 -d >/tmp/lane-st-probe.cjs && LANE_ST_HOLD_S=580 node /tmp/lane-st-probe.cjs%s' "$st_probe_b64" "$quoted"
}
st_is_sha() { # st_is_sha <value> -> success for 40 hex digits: a commit that was read, never "none", empty or "unread"
    case "$1" in *[!0-9a-f]* | '') return 1 ;; esac
    [ "${#1}" -eq 40 ]
}
st_quiet() { # st_quiet <root job id> -> stops what the thread still runs or queues (a wake after a settled subtask), then waits for none
    local ids id until=$(($(date +%s) + 60))
    while [ "$(date +%s)" -lt "$until" ]; do
        ids="$(compose exec -T postgres psql -U factory -d "$DB" -Atc "select id from job where root_job_id = '$1' and status in ('queued', 'running')" 2>/dev/null)" || return 1
        [ -z "$ids" ] && return 0
        for id in $ids; do api POST "/api/jobs/$id/stop" '{}' >/dev/null; done
        sleep 2
    done
    return 1
}
st_refused() { # st_refused <name> <report> <key> -> ok only when the file system said it is read-only: another code (EACCES) is another mount
    lane_check "$1" "$(st_json "$2" "$3")" EROFS
}

if ! docker image inspect "$ST_IMAGE" >/dev/null 2>&1; then
    bad 'subtasks: the run starts' "the $ST_IMAGE image is missing — run make runners, or name one in LANE_CLAUDE_IMAGE"
else
    # The board and the gateway of this phase (see the head of the file); the ordinary ones are back at its end.
    st_saved_base="$BASE"
    [ -n "$server_pid" ] && kill "$server_pid" 2>/dev/null && wait "$server_pid" 2>/dev/null
    [ -n "$gateway_pid" ] && kill "$gateway_pid" 2>/dev/null && wait "$gateway_pid" 2>/dev/null
    # Like MCP_BASE in mcp.sh: this board listens on loopback alone, so the lane's own clients reach it there, not on LANE_HOST.
    ST_BOARD_HOST=127.0.0.1
    ST_BASE="http://$ST_BOARD_HOST:$PORT"
    BASE="$ST_BASE"
    LANE_BOARD_ENV=("HOST=$ST_BOARD_HOST" MCP_ENABLED=true "PUBLIC_URL=$BASE")
    GATEWAY_EXTRA_ENV=("GATEWAY_BOARD_URL=$BASE")
    start_open_board
    start_gateway
    env RUNNER_SKIP_PERMISSIONS=1 JOB_BOARD_URL="$BASE" CLAUDE_EXECUTOR_IMAGE="$ST_IMAGE" OPENCODE_EXECUTOR_IMAGE="$ST_IMAGE" \
        RUNNER_SERVICES=0 REPO_CLONE_BASE="$CLONE_BASE" RUNNER_NETWORK="$NETWORK" DRIVER_POLL_MS=500 DRIVER_CONCURRENCY=4 \
        DRIVER_LEASE_SECONDS=60 GATE_LISTEN_HOST="$LANE_HOST" GATEWAY_URL="http://host.docker.internal:$GATEWAY_PORT" \
        node driver/dist/index.js >>"$work/driver.log" 2>&1 &
    driver_pid=$!

    # --- A coordinator without a repository: /source holds its files ---------------------------------
    st_model reader1 "$(st_steps "$(st_probe reader /source)")"
    st_reader1_pid="$st_fake_pid"
    st_executor "st-reader1-$ST_TAG" "$st_fake_port" >/dev/null
    st_model coord1 "$(st_steps "echo v1 >/task/note.txt; $(st_probe coordinator "st-reader1-$ST_TAG" - 'read /source/note.txt and report')")"
    st_coord1_pid="$st_fake_pid"
    st_made="$(st_executor "st-coord1-$ST_TAG" "$st_fake_port")"
    st_job1="$(st_coordinator 'start a subtask' "st-coord1-$ST_TAG")"
    if ! lane_is_uuid "$st_job1"; then
        bad 'subtasks: a coordinator without a repository is created' "job: $st_job1; executor: $st_made"
    else
        ok 'subtasks: a coordinator without a repository is created'
        lane_use "$st_job1"
        lane_await_file 240 /task/.lane-st-sub && ok 'subtasks: the coordinator started its subtask' ||
            bad 'subtasks: the coordinator started its subtask' "$(body "$(api GET "/api/jobs/$st_job1")" | cut -c1-300)"
        st_sub1="$(st_cat /task/.lane-st-sub | tr -d '\n')"
        if ! lane_is_uuid "$st_sub1"; then
            bad 'subtasks: the subtask was started' "id '$st_sub1'"
        else
            printf '%s\n' "$st_sub1" >>"$work/created-jobs"
            lane_use "$st_sub1"
            lane_await_file 240 /task/.lane-st-report && ok 'subtasks: the subtask reaches its barrier' ||
                bad 'subtasks: the subtask reaches its barrier' "$(body "$(api GET "/api/jobs/$st_sub1")" | cut -c1-300)"
            st_report="$(st_cat /task/.lane-st-report)"
            lane_check 'subtasks: its reader looked at /source' "$(st_json "$st_report" dir)" /source
            lane_check 'subtasks: it reads the file its coordinator just wrote' "$(st_json "$st_report" read1)" v1
            lane_check 'subtasks: a write in its scratch succeeds (control)' "$(st_json "$st_report" scratch)" ok
            lane_check 'subtasks: a copy of the file in its scratch can be changed (control)' "$(st_json "$st_report" copy)" ok
            st_refused 'subtasks: a new file in /source is refused' "$st_report" write
            st_refused 'subtasks: a change of a file in /source is refused' "$st_report" append
            st_refused 'subtasks: a rename in /source is refused' "$st_report" rename
            st_refused 'subtasks: a delete in /source is refused' "$st_report" delete
            lane_check 'subtasks: the file in /source is still there' "$(st_json "$st_report" still)" true

            # The coordinator changes the file while the subtask is still reading: the next read shows it.
            lane_use "$st_job1"
            # Written beside and renamed over, as an editor saves: the file is the tool uid's, the lane is another user.
            lane_run 'echo v2 >/task/note.v2 && mv -f /task/note.v2 /task/note.txt' && ok 'subtasks: the coordinator changes the file (control)' ||
                bad 'subtasks: the coordinator changes the file (control)' 'the write into its volume failed'
            lane_use "$st_sub1"
            lane_touch /task/.lane-st-go
            lane_await_file 120 /task/.lane-st-report2 && ok 'subtasks: the subtask reads again' ||
                bad 'subtasks: the subtask reads again' 'no second report'
            lane_check 'subtasks: it sees the later change' "$(st_json "$(st_cat /task/.lane-st-report2)" read2)" v2
            expect_contains 'subtasks: the subtask settles' "$(await_settled "$st_sub1" 240)" succeeded
            lane_check 'subtasks: the result says the files changed while it ran' \
                "$(st_json "$(body "$(api GET "/api/jobs/$st_sub1")")" sourceChanged)" yes
        fi
        lane_use "$st_job1"
        lane_touch /task/.lane-st-go-coord
        expect_contains 'subtasks: the coordinator settles' "$(await_settled "$st_job1" 240)" succeeded
        # Until the board stops waking a coordinator for a settled subtask, the coordinator's thread starts a run of its own.
        # Its endpoint goes next: that run must not be left holding a slot of the driver.
        st_quiet "$st_job1" && ok 'subtasks: the coordinator thread is quiet' || bad 'subtasks: the coordinator thread is quiet' 'a run of it is still queued or running'
    fi
    lane_endpoint_stop "$st_reader1_pid"
    lane_endpoint_stop "$st_coord1_pid"

    # --- A coordinator that names a repository: a read-only checkout ---------------------------------
    # The fixtures start with an empty commit: a tracked file goes in first, or the checkout has nothing to read.
    st_seeded="$(st_seed)"
    st_is_sha "$st_seeded" && ok 'subtasks: a tracked file is on the origin (control)' ||
        bad 'subtasks: a tracked file is on the origin (control)' "push answered '$st_seeded'"
    st_model reader2 "$(st_steps_resumed "$(st_probe reader "$ST_REPO_DIR")")"
    st_reader2_pid="$st_fake_pid"
    st_executor "st-reader2-$ST_TAG" "$st_fake_port" >/dev/null
    st_model coord2 "$(st_steps "echo v1 >/task/note.txt; $(st_probe coordinator "st-reader2-$ST_TAG" "$SMOKE_REPO" 'check the checkout and report')")"
    st_coord2_pid="$st_fake_pid"
    st_made="$(st_executor "st-coord2-$ST_TAG" "$st_fake_port")"
    st_job2="$(st_coordinator 'start a subtask on a repository' "st-coord2-$ST_TAG")"
    if ! lane_is_uuid "$st_job2"; then
        bad 'subtasks: a coordinator that names a repository is created' "job: $st_job2; executor: $st_made"
    else
        lane_use "$st_job2"
        lane_await_file 240 /task/.lane-st-sub || bad 'subtasks: the coordinator started its subtask on a repository' "$(body "$(api GET "/api/jobs/$st_job2")" | cut -c1-300)"
        st_sub2="$(st_cat /task/.lane-st-sub | tr -d '\n')"
        if ! lane_is_uuid "$st_sub2"; then
            bad 'subtasks: the subtask on a repository was started' "id '$st_sub2'"
        else
            printf '%s\n' "$st_sub2" >>"$work/created-jobs"
            lane_use "$st_sub2"
            lane_await_file 300 /task/.lane-st-report && ok 'subtasks: the subtask on a repository reaches its barrier' ||
                bad 'subtasks: the subtask on a repository reaches its barrier' "$(body "$(api GET "/api/jobs/$st_sub2")" | cut -c1-300)"
            st_report="$(st_cat /task/.lane-st-report)"
            st_head="$(st_json "$st_report" head)"
            st_host="$(st_json "$st_report" host)"
            lane_check 'subtasks: its reader looked at the checkout, not at /source' "$(st_json "$st_report" dir | cut -c1-18)" /factory/checkout/
            st_is_sha "$st_head" && ok 'subtasks: its working directory is a checkout at a commit' ||
                bad 'subtasks: its working directory is a checkout at a commit' "head '$st_head'"
            lane_check 'subtasks: it reads the tracked file of the checkout' "$(st_json "$st_report" read1)" tracked
            lane_check 'subtasks: a write in its scratch succeeds (control)' "$(st_json "$st_report" scratch)" ok
            lane_check 'subtasks: a copy of a checkout file in its scratch can be changed (control)' "$(st_json "$st_report" copy)" ok
            st_refused 'subtasks: a new file in the checkout is refused' "$st_report" write
            st_refused 'subtasks: a change of a file in the checkout is refused' "$st_report" append
            st_refused 'subtasks: a rename in the checkout is refused' "$st_report" rename
            st_refused 'subtasks: a delete in the checkout is refused' "$st_report" delete
            st_refused 'subtasks: a new directory in the checkout is refused' "$st_report" mkdir
            lane_check 'subtasks: the checkout file is still there' "$(st_json "$st_report" still)" true
            lane_touch /task/.lane-st-go
            expect_contains 'subtasks: the subtask on a repository settles' "$(await_settled "$st_sub2" 240)" succeeded

            # The origin moves on; a person's follow-up runs the probe again, and its checkout is on the commit of the first run.
            st_tip="$(st_advance 'the tip has moved on')"
            st_is_sha "$st_tip" && [ "$st_tip" != "$st_head" ] && ok 'subtasks: the origin moved on (control)' ||
                bad 'subtasks: the origin moved on (control)' "pinned '$st_head' tip '$st_tip'"
            st_follow="$(st_post_id "/api/jobs/$st_sub2/follow-up" '{"command":"look again"}' id)"
            if lane_is_uuid "$st_follow"; then
                printf '%s\n' "$st_follow" >>"$work/created-jobs"
                # The first run's report is still on the volume until the follow-up's reader removes it: wait for one from another container.
                st_again=""
                for _ in $(seq 1 240); do
                    st_again="$(st_cat /task/.lane-st-report)"
                    case "$(st_json "$st_again" host)" in unread | undefined | '' | "$st_host") ;; *) break ;; esac
                    st_again=""
                    sleep 1
                done
                if [ -z "$st_again" ]; then
                    bad 'subtasks: the follow-up runs the probe again' "no report from another container: $(body "$(api GET "/api/jobs/$st_follow")" | cut -c1-300)"
                else
                    ok 'subtasks: the follow-up runs the probe again'
                    if st_is_sha "$(st_json "$st_again" head)"; then
                        lane_check 'subtasks: the follow-up is on the same commit although the origin moved on' "$(st_json "$st_again" head)" "$st_head"
                    else
                        bad 'subtasks: the follow-up is on the same commit although the origin moved on' "its head: '$(st_json "$st_again" head)'"
                    fi
                    lane_check 'subtasks: the follow-up still refuses a write in the checkout' "$(st_json "$st_again" write)" EROFS
                    lane_touch /task/.lane-st-go
                fi
                expect_contains 'subtasks: the follow-up settles' "$(await_settled "$st_follow" 240)" succeeded
                st_pinned="$(compose exec -T postgres psql -U factory -d "$DB" -Atc "select start_revision from job where id = '$st_sub2'" 2>/dev/null)"
                if st_is_sha "$st_pinned"; then
                    lane_check 'subtasks: the thread is pinned to the commit its checkout stood at' "$st_pinned" "$st_head"
                else
                    bad 'subtasks: the thread is pinned to the commit its checkout stood at' "recorded '$st_pinned'"
                fi
            else
                bad 'subtasks: a person follows the subtask up' "$st_follow"
            fi
        fi
        lane_use "$st_job2"
        lane_touch /task/.lane-st-go-coord
        expect_contains 'subtasks: the coordinator that named a repository settles' "$(await_settled "$st_job2" 240)" succeeded
        st_quiet "$st_job2" && ok 'subtasks: the coordinator thread that named a repository is quiet' ||
            bad 'subtasks: the coordinator thread that named a repository is quiet' 'a run of it is still queued or running'
    fi
    lane_endpoint_stop "$st_reader2_pid"
    lane_endpoint_stop "$st_coord2_pid"

    # --- A driver with one slot: the asker's subtasks use its slot, one at a time -------------------
    # The coordinator holds the only slot. An ordinary task queued beside it waits, and its two subtasks run one after the other
    # on the coordinator's slot while it runs; the ordinary task starts once the coordinator has ended.
    stop_driver
    env RUNNER_SKIP_PERMISSIONS=1 JOB_BOARD_URL="$BASE" CLAUDE_EXECUTOR_IMAGE="$ST_IMAGE" OPENCODE_EXECUTOR_IMAGE="$ST_IMAGE" \
        RUNNER_SERVICES=0 REPO_CLONE_BASE="$CLONE_BASE" RUNNER_NETWORK="$NETWORK" DRIVER_POLL_MS=500 DRIVER_CONCURRENCY=1 \
        DRIVER_LEASE_SECONDS=60 GATE_LISTEN_HOST="$LANE_HOST" GATEWAY_URL="http://host.docker.internal:$GATEWAY_PORT" \
        node driver/dist/index.js >>"$work/driver.log" 2>&1 &
    driver_pid=$!
    st_status() { field "$(body "$(api GET "/api/jobs/$1")")" status; }
    st_model reader3a "$(st_steps "$(st_probe reader /source)")"
    st_reader3a_pid="$st_fake_pid"
    st_executor "st-reader3a-$ST_TAG" "$st_fake_port" >/dev/null
    st_model reader3b "$(st_steps "$(st_probe reader /source)")"
    st_reader3b_pid="$st_fake_pid"
    st_executor "st-reader3b-$ST_TAG" "$st_fake_port" >/dev/null
    st_model ordinary3 "$(st_steps 'echo ordinary')"
    st_ordinary3_pid="$st_fake_pid"
    st_executor "st-ordinary3-$ST_TAG" "$st_fake_port" >/dev/null
    st_model coord3 "$(st_steps "$(st_probe coordinator-two "st-reader3a-$ST_TAG" "st-reader3b-$ST_TAG" 'review the files')")"
    st_coord3_pid="$st_fake_pid"
    st_executor "st-coord3-$ST_TAG" "$st_fake_port" >/dev/null
    st_job3="$(st_coordinator 'start two subtasks' "st-coord3-$ST_TAG")"
    if ! lane_is_uuid "$st_job3"; then
        bad 'subtasks: a coordinator on a driver with one slot is created' "job: $st_job3"
    else
        lane_use "$st_job3"
        lane_await_file 240 /task/.lane-st-up && ok 'subtasks: the coordinator holds the only slot' ||
            bad 'subtasks: the coordinator holds the only slot' "$(body "$(api GET "/api/jobs/$st_job3")" | cut -c1-300)"
        st_ord3="$(st_coordinator 'an ordinary task' "st-ordinary3-$ST_TAG")"
        sleep 5
        lane_check 'subtasks: an ordinary task queued beside it waits for the slot' "$(st_status "$st_ord3")" queued
        lane_touch /task/.lane-st-go-start
        lane_await_file 240 /task/.lane-st-sub && ok 'subtasks: the coordinator started two subtasks' ||
            bad 'subtasks: the coordinator started two subtasks' 'no ids written'
        st_ids="$(st_cat /task/.lane-st-sub)"
        st_s1="$(printf '%s\n' "$st_ids" | sed -n 1p)"
        st_s2="$(printf '%s\n' "$st_ids" | sed -n 2p)"
        if lane_is_uuid "$st_s1" && lane_is_uuid "$st_s2"; then
            printf '%s\n%s\n' "$st_s1" "$st_s2" >>"$work/created-jobs"
            # The one that runs first writes its report; the other is not started on the full driver meanwhile.
            st_first="" st_other=""
            for _ in $(seq 1 240); do
                for st_id in "$st_s1" "$st_s2"; do
                    lane_use "$st_id"
                    if [ -n "$(st_cat /task/.lane-st-report)" ]; then
                        st_first="$st_id"
                        break 2
                    fi
                done
                sleep 1
            done
            if [ -z "$st_first" ]; then
                bad 'subtasks: a subtask runs on the coordinator’s slot' 'no report from either'
            else
                ok 'subtasks: a subtask runs on the coordinator’s slot'
                if [ "$st_first" = "$st_s1" ]; then st_other="$st_s2"; else st_other="$st_s1"; fi
                lane_check 'subtasks: the other subtask waits while the first runs' "$(st_status "$st_other")" queued
                lane_use "$st_first"
                lane_touch /task/.lane-st-go
                expect_contains 'subtasks: the first subtask settles' "$(await_settled "$st_first" 240)" succeeded
                lane_use "$st_other"
                lane_await_file 240 /task/.lane-st-report && ok 'subtasks: the other subtask runs once the first ended' ||
                    bad 'subtasks: the other subtask runs once the first ended' "$(body "$(api GET "/api/jobs/$st_other")" | cut -c1-300)"
                lane_touch /task/.lane-st-go
                expect_contains 'subtasks: the other subtask settles' "$(await_settled "$st_other" 240)" succeeded
                lane_check 'subtasks: the coordinator still runs' "$(st_status "$st_job3")" running
                lane_check 'subtasks: the ordinary task still waits' "$(st_status "$st_ord3")" queued
            fi
        else
            bad 'subtasks: the coordinator started two subtasks' "ids '$st_s1' '$st_s2'"
        fi
        lane_use "$st_job3"
        lane_touch /task/.lane-st-go-coord
        expect_contains 'subtasks: the coordinator on one slot settles' "$(await_settled "$st_job3" 240)" succeeded
        expect_contains 'subtasks: the ordinary task starts after the coordinator' "$(await_settled "$st_ord3" 240)" succeeded
        st_quiet "$st_job3" || true
    fi
    for st_pid in "$st_reader3a_pid" "$st_reader3b_pid" "$st_ordinary3_pid" "$st_coord3_pid"; do lane_endpoint_stop "$st_pid"; done
    stop_driver

    # The ordinary board and gateway, as the phases after this one expect them.
    kill "$server_pid" 2>/dev/null
    wait "$server_pid" 2>/dev/null
    kill "$gateway_pid" 2>/dev/null
    wait "$gateway_pid" 2>/dev/null
    BASE="$st_saved_base"
    LANE_BOARD_ENV=()
    GATEWAY_EXTRA_ENV=()
    start_open_board
    start_gateway
fi

fi
