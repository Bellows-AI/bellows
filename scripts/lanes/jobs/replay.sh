if selected_phase replay; then
begin_phase replay
# --- A replay re-runs a finished task's root turn and leaves nothing behind ----------------------------
# A source task commits one file and publishes, so each counter below moved once (the controls). The CLI
# then replays it with an org-executor override and waits; the replay must move none of them and store a
# replay-diff stream. The kubernetes twin is scripts/lanes/k8s/replay.sh.

echo
echo '# replay (board + driver + CLI, stub runner)'

RP_ORIGIN="$SMOKE_REPO.git"
RP_GH='/task/.lane-gh' # the gh stand-in's per-task state
mkdir -p "$work/replay-cli-home"

rp_cli() { # rp_cli <bellows args...> -> the CLI against this board, with its own HOME and no token
    timeout 300 env HOME="$work/replay-cli-home" FACTORY_URL="$BASE" FACTORY_TOKEN= node cli/dist/index.js "$@"
}
rp_sql() { # rp_sql <sql> -> the answer, unaligned; non-zero when the read failed
    local out
    out="$(compose exec -T postgres psql -U factory -d "$DB" -qtA -v ON_ERROR_STOP=1 -c "$1")" || return 1
    printf '%s' "${out//$'\r'/}"
}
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
rp_minted() { # rp_minted -> receive-pack requests the lane origin saw with a gateway-minted credential
    lane_origin lane_run 'grep -c "^POST /$2.git/git-receive-pack minted$" .lane-origin.log || true' "$RP_ORIGIN" "$SMOKE_REPO" 2>/dev/null
}

# The origin's plan is restored at the end; its push log hook is installed here.
rp_plan_saved="$work/replay.plan"
lane_origin lane_run '
    if git -C "$1" cat-file -e main:.bellows.yaml 2>/dev/null; then git -C "$1" show main:.bellows.yaml; fi' \
    "$RP_ORIGIN" >"$rp_plan_saved" || {
    echo 'test-jobs: could not read the origin plan to restore'
    exit 1
}
# The plan push goes first: the push-log hook installed after it must start empty, so the
# control below counts only the source task's own push.
write_bellows "$(printf "environment:\n    image: %s\n    gates:\n        - name: replay\n          command: 'true'\n" "$IMAGE_BASE")"
lane_origin lane_run 'printf "%s\n" "#!/bin/sh" "while read old new ref; do echo \"\$ref\" >>lane-pushes.log; done" >"$1/hooks/post-receive" &&
    chmod 0755 "$1/hooks/post-receive"' "$RP_ORIGIN" || {
    echo 'test-jobs: could not prepare the replay push log'
    exit 1
}

disruption_driver
rp_pushes_start="$(lane_origin lane_count "$RP_ORIGIN/lane-pushes.log")"
rp_minted_start="$(rp_minted)"
rp_src="$(create_job 'cd "$WORKDIR" && echo x >lane-change && git add lane-change && git -c user.name=lane -c user.email=lane@localhost commit -q -m lane-commit && echo replay-source-done')"
expect_contains 'replay: the source task settles succeeded' "$(await_settled "$rp_src" 180)" succeeded

# What the source task moved, read before the replay.
rp_org="$(rp_sql "select org_id from job where id = '$rp_src'")"
case "$rp_org" in
'' | '?' | unread*) bad 'replay: the source org is read (control)' "unconfirmed read: '$rp_org'" ;;
*) ok 'replay: the source org is read (control)' ;;
esac
rp_pushes_before="$(lane_origin lane_count "$RP_ORIGIN/lane-pushes.log")"
rp_minted_before="$(rp_minted)"
lane_use "$rp_src"
rp_prs_before="$(lane_count "$RP_GH/lane-gh-prs")"
rp_notes_before="$(rp_sql "select count(*) from notification_event where org_id = '$rp_org'")"
rp_src_notes="$(rp_sql "select count(*) from notification_event where root_job_id = '$rp_src'")"
rp_stats_before="$(lane_usage_totals)"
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
lane_check 'replay: the source is in GET /api/tasks (control)' "$(rp_tasks "$(api GET /api/tasks)" "$rp_src")" 'source listed'

rp_out="$(rp_cli replay create "$rp_src" --executor "$ORG_EXECUTOR" --executor-scope org --wait --timeout 240 --json)"
rp_rc=$?
rp_id="$(lane_data "$rp_out" data.id)"
if lane_is_uuid "$rp_id"; then
    printf '%s\n' "$rp_id" >>"$work/created-jobs"
    ok 'replay: the CLI created a replay'
    lane_check 'replay: the CLI waited and exited 0' "$rp_rc" 0
    lane_check 'replay: the replay succeeded' "$(lane_data "$(rp_cli replay show "$rp_id" --json)" data.status)" succeeded
    lane_check 'replay: the row is flagged is_replay' "$(rp_sql "select is_replay from job where id = '$rp_id'")" t
    lane_check 'replay: the row names its source' "$(rp_sql "select replay_of from job where id = '$rp_id'")" "$rp_src"
    lane_check 'replay: the executor override is recorded' "$(rp_sql "select replay_overrides->>'executor' from job where id = '$rp_id'")" "$ORG_EXECUTOR"
    lane_check 'replay: the executor scope is the org' "$(rp_sql "select executor_scope from job where id = '$rp_id'")" org

    lane_check 'replay: no push reaches the origin' "$(lane_origin lane_count "$RP_ORIGIN/lane-pushes.log")" "$rp_pushes_before"
    lane_check 'replay: no push reaches the origin through the gateway' "$(rp_minted)" "$rp_minted_before"
    lane_use "$rp_id"
    lane_check 'replay: the replay has its own task volume (control)' "$(lane_vol_state)" present
    lane_check 'replay: no PR is opened' "$(lane_count "$RP_GH/lane-gh-prs")" 0
    lane_use "$rp_src"
    lane_check 'replay: the source keeps its one PR' "$(lane_count "$RP_GH/lane-gh-prs")" "$rp_prs_before"

    lane_check 'replay: the replay has no task notification event' "$(rp_sql "select count(*) from notification_event where (job_id = '$rp_id' or root_job_id = '$rp_id') and kind like 'task.%'")" 0
    lane_check 'replay: the replay has exactly one replay.finished event' "$(rp_sql "select count(*) from notification_event where (job_id = '$rp_id' or root_job_id = '$rp_id') and kind = 'replay.finished'")" 1
    lane_check 'replay: the org gains only the replay.finished event' "$(rp_sql "select count(*) from notification_event where org_id = '$rp_org'")" "$((rp_notes_before + 1))"

    lane_atleast 'replay: the replay stored its own chunks (control for the allowance)' "$(rp_sql "select count(*) from artifact_chunk where job_id = '$rp_id'")" 1
    lane_check 'replay: the usage totals are unchanged (smoke: the stub reports no tokens)' "$(lane_usage_totals)" "$rp_stats_before"
    lane_allowance_unchanged 'replay: the allowance reads are unchanged (token half is a smoke: the stub reports no tokens)' "$rp_allow_before" "$(rp_sql "$(lane_allowance_sql "$rp_org")")"

    lane_atleast 'replay: a replay-diff stream is stored' "$(rp_sql "select count(*) from artifact_chunk where job_id = '$rp_id' and stream = 'replay-diff'")" 1
    expect_contains 'replay: replay diff shows the replay change' "$(rp_cli replay diff "$rp_id")" lane-change

    lane_check 'replay: the replay is absent from GET /api/tasks' "$(rp_tasks "$(api GET /api/tasks)" "$rp_src" "$rp_id")" 'source listed, replay absent'
else
    bad 'replay: the CLI created a replay' "exit $rp_rc, output: ${rp_out:0:200}"
fi

stop_driver
write_bellows "$(cat "$rp_plan_saved")"
fi
