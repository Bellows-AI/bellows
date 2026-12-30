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
st_steps() { # st_steps <bash command> -> the scripted model's --steps: one Bash call
    node -e 'process.stdout.write(JSON.stringify([{ tool: "Bash", input: { command: process.argv[1], timeout: 290000, description: "lane" } }]))' "$1"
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
st_probe_b64="$(base64 <scripts/lane-subtask-probe.cjs | tr -d '\n')"
st_probe() { # st_probe <args...> -> the Bash text that puts the probe in the container and runs it with those arguments
    printf 'echo %s | base64 -d >/tmp/lane-st-probe.cjs && node /tmp/lane-st-probe.cjs %s' "$st_probe_b64" "$*"
}
st_refused() { # st_refused <name> <report> <key> -> ok when the operation failed (any error code), not when it worked or was never reported
    local got
    got="$(st_json "$2" "$3")"
    case "$got" in ok | unread | undefined | '') bad "$1" "$3 answered '$got' in: ${2:0:300}" ;; *) ok "$1" ;; esac
}

if ! docker image inspect "$ST_IMAGE" >/dev/null 2>&1; then
    bad 'subtasks: the run starts' "the $ST_IMAGE image is missing — run make runners, or name one in LANE_CLAUDE_IMAGE"
else
    env RUNNER_SKIP_PERMISSIONS=1 JOB_BOARD_URL="$BASE" CLAUDE_EXECUTOR_IMAGE="$ST_IMAGE" OPENCODE_EXECUTOR_IMAGE="$ST_IMAGE" \
        RUNNER_SERVICES=0 REPO_CLONE_BASE="$CLONE_BASE" RUNNER_NETWORK="$NETWORK" DRIVER_POLL_MS=500 DRIVER_CONCURRENCY=2 \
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
            lane_run 'echo v2 >/task/note.txt' && ok 'subtasks: the coordinator changes the file (control)' ||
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
    fi
    lane_endpoint_stop "$st_reader1_pid"
    lane_endpoint_stop "$st_coord1_pid"

    # --- A coordinator that names a repository: a read-only checkout ---------------------------------
    st_model reader2 "$(st_steps "$(st_probe reader "$ST_REPO_DIR")")"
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
            case "$st_head" in ????????????????????????????????????????) ok 'subtasks: its working directory is a checkout at a commit' ;; *) bad 'subtasks: its working directory is a checkout at a commit' "head '$st_head'" ;; esac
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

            # The origin moves on; a person's follow-up is on the commit the thread was pinned to.
            st_pinned="$(compose exec -T postgres psql -U factory -d "$DB" -Atc "select start_revision from job where id = '$st_sub2'" 2>/dev/null)"
            lane_check 'subtasks: the thread is pinned to the commit its checkout stood at' "$st_pinned" "$st_head"
            st_tip="$(st_advance 'the tip has moved on')"
            [ -n "$st_tip" ] && [ "$st_tip" != "$st_head" ] && ok 'subtasks: the origin moved on (control)' ||
                bad 'subtasks: the origin moved on (control)' "pinned '$st_head' tip '$st_tip'"
            st_follow="$(st_post_id "/api/jobs/$st_sub2/follow-up" '{"command":"look again"}' id)"
            if lane_is_uuid "$st_follow"; then
                printf '%s\n' "$st_follow" >>"$work/created-jobs"
                expect_contains 'subtasks: the follow-up settles' "$(await_settled "$st_follow" 240)" succeeded
                lane_check 'subtasks: the thread is still pinned to the same commit' \
                    "$(compose exec -T postgres psql -U factory -d "$DB" -Atc "select start_revision from job where id = '$st_sub2'" 2>/dev/null)" "$st_head"
            else
                bad 'subtasks: a person follows the subtask up' "$st_follow"
            fi
        fi
        lane_use "$st_job2"
        lane_touch /task/.lane-st-go-coord
        expect_contains 'subtasks: the coordinator that named a repository settles' "$(await_settled "$st_job2" 240)" succeeded
    fi
    lane_endpoint_stop "$st_reader2_pid"
    lane_endpoint_stop "$st_coord2_pid"
    stop_driver
fi

fi
