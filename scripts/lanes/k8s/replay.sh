if selected_phase replay; then
begin_phase replay
# --- A replay re-runs a finished task's root turn and leaves nothing behind ----------------------------
# The twin of scripts/lanes/jobs/replay.sh through the port-forward, with a model override: the kind member
# stores only a claude executor.

echo
echo '# replay'

mkdir -p "$work/replay-cli-home"
rp_cli() { # rp_cli <bellows args...> -> the CLI against the port-forwarded board, with its own HOME
    bounded 300 env HOME="$work/replay-cli-home" FACTORY_URL="$BASE" FACTORY_TOKEN="${FACTORY_TOKEN:-}" node cli/dist/index.js "$@"
}
rp_api() { AUTH_HEADER="${FACTORY_TOKEN:+Bearer $FACTORY_TOKEN}" api "$@"; }
rp_tasks() { # rp_tasks <api answer> <source id> [replay id] -> what one GET /api/tasks answer shows; "unread: ..." when it is not a task list or lacks the source (the control)
    node -e '
const [answer, src, rid] = process.argv.slice(1);
const tab = answer.indexOf("\t");
if (answer.slice(0, tab) !== "200") { console.log("unread: status " + answer.slice(0, tab)); process.exit(0); }
let items;
try { items = JSON.parse(answer.slice(tab + 1)).page.items.map((i) => i.id); } catch { items = null; }
if (!Array.isArray(items)) console.log("unread: not a task list");
else if (!items.includes(src)) console.log("unread: the source is missing from the list");
else console.log(rid && items.includes(rid) ? "replay listed" : rid ? "source listed, replay absent" : "source listed");' "$@"
}
rp_usage() { AUTH_HEADER="${FACTORY_TOKEN:+Bearer $FACTORY_TOKEN}" lane_usage_totals; }
rp_sql() { # rp_sql <sql> -> the answer, unaligned; non-zero when the read failed
    local out
    out="$(lane_psql "$1")" || return 1
    printf '%s' "${out//$'\r'/}"
}
rp_minted() { # rp_minted -> receive-pack requests the lane origin saw with a gateway-minted credential
    tk_origin sh -c 'grep -c "^POST /$1.git/git-receive-pack minted$" /origins/.lane-origin.log || true' sh "$SMOKE_REPO" 2>/dev/null
}

rp_setup_failure=''
npm run build -w cli >"$work/replay-cli-build.log" 2>&1 || rp_setup_failure="the CLI did not build: $(tail -3 "$work/replay-cli-build.log")"
lane_api_start || rp_setup_failure='the lane api helper did not start'
if [ -n "$rp_setup_failure" ]; then
    bad 'replay: the lane is set up' "$rp_setup_failure"
else
    commit_plan replay "$(tk_plan 'true')" || bad 'replay: the plan is committed' 'the plan pod did not commit'
    tk_prepare # after the plan push, so the plan commit never lands in the origin's push log
    rp_pushes_start="$(tk_origin_count "$TK_REPO/lane-pushes.log")"
    rp_minted_start="$(rp_minted)"
    rp_src="$(queue_job 'factory-stub-commit')"
    if [ -z "$rp_src" ]; then
        bad 'replay: the source task is queued' 'the board refused it'
    else
        tk_use "$rp_src"
        rp_brief="$(await_brief "$rp_src" 'succeeded|*' 300)"
        lane_check 'replay: the source task settles succeeded' "${rp_brief%%|*}" succeeded

        rp_org="$(rp_sql "select org_id from job where id = '$rp_src'")"
        case "$rp_org" in
        '' | '?' | unread*) bad 'replay: the source org is read (control)' "unconfirmed read: '$rp_org'" ;;
        *) ok 'replay: the source org is read (control)' ;;
        esac
        rp_pushes_before="$(tk_origin_count "$TK_REPO/lane-pushes.log")"
        rp_minted_before="$(rp_minted)"
        rp_prs_before="$(tk_final tk_count "$TK_GH/lane-gh-prs")"
        rp_notes_before="$(rp_sql "select count(*) from notification_event where org_id = '$rp_org'")"
        rp_src_notes="$(rp_sql "select count(*) from notification_event where root_job_id = '$rp_src'")"
        rp_stats_before="$(rp_usage)"
        rp_allow_before="$(rp_sql "$(lane_allowance_sql "$rp_org")")"
        lane_check 'replay: the usage totals were read (control)' "${rp_stats_before:+read}" read
        lane_allowance_read 'replay: the allowance was read (control)' "$rp_allow_before"
        lane_atleast 'replay: the org notification count was read (control)' "$rp_notes_before" 1
        case "$rp_pushes_start" in
        '' | *[!0-9]*) bad 'replay: the source pushed its branch (control)' "unconfirmed read: '$rp_pushes_start'" ;;
        *) lane_atleast 'replay: the source pushed its branch (control)' "$rp_pushes_before" "$((rp_pushes_start + 1))" ;;
        esac
        case "$rp_minted_start" in
        '' | *[!0-9]*) bad 'replay: the source pushed through the gateway (control)' "unconfirmed read: '$rp_minted_start'" ;;
        *) lane_atleast 'replay: the source pushed through the gateway (control)' "$rp_minted_before" "$((rp_minted_start + 1))" ;;
        esac
        lane_atleast 'replay: the source opened a PR (control)' "$rp_prs_before" 1
        lane_atleast 'replay: the source has its task.ready event (control)' "$rp_src_notes" 1
        lane_check 'replay: the source is in GET /api/tasks (control)' "$(rp_tasks "$(rp_api GET /api/tasks)" "$rp_src")" 'source listed'

        rp_out="$(rp_cli replay create "$rp_src" --model lane-replay-model --wait --timeout 240 --json)"
        rp_rc=$?
        rp_id="$(lane_data "$rp_out" data.id)"
        if lane_is_uuid "$rp_id"; then
            ok 'replay: the CLI created a replay'
            lane_check 'replay: the CLI waited and exited 0' "$rp_rc" 0
            lane_check 'replay: the replay succeeded' "$(lane_data "$(rp_cli replay show "$rp_id" --json)" data.status)" succeeded
            lane_check 'replay: the row is flagged is_replay' "$(rp_sql "select is_replay from job where id = '$rp_id'")" t
            lane_check 'replay: the row names its source' "$(rp_sql "select replay_of from job where id = '$rp_id'")" "$rp_src"
            lane_check 'replay: the model override is recorded' "$(rp_sql "select replay_overrides->>'model' from job where id = '$rp_id'")" lane-replay-model

            lane_check 'replay: no push reaches the origin' "$(tk_origin_count "$TK_REPO/lane-pushes.log")" "$rp_pushes_before"
            lane_check 'replay: no push reaches the origin through the gateway' "$(rp_minted)" "$rp_minted_before"
            tk_use "$rp_id"
            lane_check 'replay: the replay has its own task volume (control)' "$(kubectl get pvc "factory-task-$rp_id-1" -n "$NAMESPACE" --request-timeout=10s -o name 2>/dev/null)" "persistentvolumeclaim/factory-task-$rp_id-1"
            lane_check 'replay: no PR is opened' "$(tk_final tk_count "$TK_GH/lane-gh-prs")" 0

            lane_check 'replay: the replay has no task notification event' "$(rp_sql "select count(*) from notification_event where (job_id = '$rp_id' or root_job_id = '$rp_id') and kind like 'task.%'")" 0
            lane_check 'replay: the replay has exactly one replay.finished event' "$(rp_sql "select count(*) from notification_event where (job_id = '$rp_id' or root_job_id = '$rp_id') and kind = 'replay.finished'")" 1
            lane_check 'replay: the org gains only the replay.finished event' "$(rp_sql "select count(*) from notification_event where org_id = '$rp_org'")" "$((rp_notes_before + 1))"

            lane_atleast 'replay: the replay stored its own chunks (control for the allowance)' "$(rp_sql "select count(*) from artifact_chunk where job_id = '$rp_id'")" 1
            lane_check 'replay: the usage totals are unchanged (smoke: the stub reports no tokens)' "$(rp_usage)" "$rp_stats_before"
            lane_allowance_unchanged 'replay: the allowance reads are unchanged (token half is a smoke: the stub reports no tokens)' "$rp_allow_before" "$(rp_sql "$(lane_allowance_sql "$rp_org")")"

            lane_atleast 'replay: a replay-diff stream is stored' "$(rp_sql "select count(*) from artifact_chunk where job_id = '$rp_id' and stream = 'replay-diff'")" 1
            expect_contains 'replay: replay diff shows the replay change' "$(rp_cli replay diff "$rp_id")" lane-commit-file

            lane_check 'replay: the replay is absent from GET /api/tasks' "$(rp_tasks "$(rp_api GET /api/tasks)" "$rp_src" "$rp_id")" 'source listed, replay absent'
        else
            bad 'replay: the CLI created a replay' "exit $rp_rc, output: ${rp_out:0:200}"
        fi
    fi
    commit_plan replay-restore '' && ok 'replay: the plan is removed again' || bad 'replay: the plan is removed again' 'the plan pod did not commit'
fi
lane_api_stop
fi
