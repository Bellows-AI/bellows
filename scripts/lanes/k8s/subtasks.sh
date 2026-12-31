if selected_phase subtasks; then
begin_phase subtasks
#
# What a subtask may read and change (docs/subtasks.md), in pods: the pod twin of the docker `subtasks` phase. A coordinator
# (a task with no repository) runs the stub image, whose `factory-stub-subtask-coordinator` starts a read-only subtask through
# the board's MCP tool on the pod's own token (scripts/lane-subtask-probe.cjs), and holds. The subtask is a pod of its own on
# the coordinator's node, with the coordinator's volume read-only at /source and its own at /task: its stub reads, tries to
# write, rename and delete, writes in its scratch, and writes what happened to files the lane reads through the supervisor
# container (the one that mounts the same volumes). Each refusal has a control that succeeds. Cases: a file the coordinator
# just wrote and a later change of it; a write to /source refused and /task writable; with a named repository the checkout
# refuses a write, a rename and a delete while a copy in scratch can be changed; a follow-up on the same commit although the
# origin moved on; the subtask's pod deleted, a new one going on on the same commit.
# Part C adds a task with a repository as the caller: it starts a subtask on its own repository, waits for it within its run and
# reads its result with `sourceChanged` (yes after an edit, no after none); both pods are on one node with the volume mounted (a
# check that needs two schedulable nodes); the relay of the caller, which listens on the caller's loopback only, is refused at the
# caller's pod address, where the caller's own test port connects (the control).
# One slot (the end of the phase): the release is resized to one run at a time, a coordinator starts two subtasks, an ordinary
# task queued beside it waits, the subtasks run one after the other on the coordinator's slot, then the ordinary task runs.
# Not here: what the docker phase checks (the end with the asker, delegation); they do not depend on the executor.
echo
echo '# subtasks in pods'

ST_TAG="$(openssl rand -hex 3)"
st_json() { # st_json <json> <key> -> the field as text; "unread" when the answer does not parse
    node -e 'try { process.stdout.write(String(JSON.parse(process.argv[1])[process.argv[2]])); } catch { process.stdout.write("unread"); }' "$1" "$2"
}
st_queue() { # st_queue <command> [repo] -> the id of a new task with no repository; empty when the board refused it
    local id
    id="$(ACC_AUTH="${FACTORY_TOKEN:+Bearer $FACTORY_TOKEN}" node "$REPO/scripts/acceptance-job.mjs" POST "$BASE/api/jobs" id \
        "$(node -e 'process.stdout.write(JSON.stringify({ command: process.argv[1], executor: "claude" }))' "$1")")"
    case "$id" in unread:* | refused:*) ;; *) printf '%s' "$id" ;; esac
}
st_queue_repo() { # st_queue_repo <command> -> the id of a new task on the lane's repository; empty when the board refused it
    local id
    id="$(ACC_AUTH="${FACTORY_TOKEN:+Bearer $FACTORY_TOKEN}" node "$REPO/scripts/acceptance-job.mjs" POST "$BASE/api/jobs" id \
        "$(node -e 'process.stdout.write(JSON.stringify({ command: process.argv[1], executor: "claude", repo: process.argv[2] }))' "$1" "$SMOKE_REPO")")"
    case "$id" in unread:* | refused:*) ;; *) printf '%s' "$id" ;; esac
}
st_node_of() { # st_node_of <pod> -> the node the pod is on; empty when it could not be read
    kubectl get pod "$1" -n "$NAMESPACE" --request-timeout=10s -o jsonpath='{.spec.nodeName}' 2>/dev/null
}
st_follow_up() { # st_follow_up <id> <command> -> the id of the follow-up run; empty when the board refused it
    local id
    id="$(ACC_AUTH="${FACTORY_TOKEN:+Bearer $FACTORY_TOKEN}" node "$REPO/scripts/acceptance-job.mjs" POST "$BASE/api/jobs/$1/follow-up" id \
        "$(node -e 'process.stdout.write(JSON.stringify({ command: process.argv[1] }))' "$2")")"
    case "$id" in unread:* | refused:*) ;; *) printf '%s' "$id" ;; esac
}
st_exec() { # st_exec <pod> <command...> -> its output in the pod's supervisor container, which mounts the same volumes as the agent
    local pod="$1"
    shift
    bounded 20 kubectl exec "$pod" -c supervisor -n "$NAMESPACE" --request-timeout=10s -- "$@" 2>/dev/null
}
# One command in the pod: the run ends right after that report, so a second `kubectl exec` may find no pod to read it from.
st_release_and_read() { # st_release_and_read <pod> <release file> <report> <seconds> -> the report, once it is written; empty when it never was
    bounded $(($4 + 10)) kubectl exec "$1" -c supervisor -n "$NAMESPACE" --request-timeout="$(($4 + 5))s" -- sh -c \
        'touch "$1" && until [ -s "$2" ]; do [ "$3" -gt 0 ] || exit 1; set -- "$1" "$2" "$(($3 - 1))"; sleep 0.2; done; cat "$2"' sh "$2" "$3" "$(($4 * 5))" 2>/dev/null
}
st_await_file() { # st_await_file <pod> <path> <seconds> -> success once the file is in the pod's volume
    local until=$(($(date +%s) + $3))
    while [ "$(date +%s)" -lt "$until" ]; do
        st_exec "$1" test -f "$2" >/dev/null && return 0
        sleep 1
    done
    return 1
}
st_origin() { # st_origin <sh script> [arg...] -> its answer, run beside the origin's repositories
    bounded 30 kubectl exec "$RELEASE-origin" -n "$NAMESPACE" --request-timeout=20s -- sh -c "$1" sh "${@:2}" 2>/dev/null
}
st_advance() { # st_advance <subject> -> the sha of a new commit on the origin's main; empty when it did not land
    st_origin 'set -e
        rm -rf /tmp/st && git clone -q "$1" /tmp/st
        git -C /tmp/st -c user.name=lane -c user.email=lane@localhost commit -q --allow-empty -m "$2"
        git -C /tmp/st push -q origin HEAD:main
        git -C /tmp/st rev-parse HEAD' "/origins/$SMOKE_REPO.git" "$1"
}
st_refused() { # st_refused <name> <report> <key> -> ok only when the file system said it is read-only: another code (EACCES) is another mount
    lane_check "$1" "$(st_json "$2" "$3")" EROFS
}
st_is_sha() { # st_is_sha <value> -> success for 40 hex digits: a commit that was read, never "none", empty or "unread"
    case "$1" in *[!0-9a-f]* | '') return 1 ;; esac
    [ "${#1}" -eq 40 ]
}
# Every run of this phase holds 900 s (LANE_ST_HOLD_S in scripts/k8s-stub.sh), longer than the loss of a pod and its replacement
# take with their bounds (180 s for the pod, 180 s for the report): a coordinator that ended earlier would stop its subtask.
st_await_report() { # st_await_report <pod> <seconds> -> success once the pod's own reader wrote its report (an earlier pod's is on the same volume)
    local until=$(($(date +%s) + $2))
    while [ "$(date +%s)" -lt "$until" ]; do
        [ "$(st_json "$(st_exec "$1" cat /task/.lane-st-report)" host)" = "$1" ] && return 0
        sleep 1
    done
    return 1
}
st_started() { # st_started <coordinator pod> -> the id of the subtask its coordinator started; empty when it never did
    local id=""
    st_await_file "$1" /task/.lane-st-sub 180 && id="$(st_exec "$1" cat /task/.lane-st-sub | tr -d '\n')"
    lane_is_uuid "$id" && printf '%s' "$id"
}
st_pod_of() { # st_pod_of <job id> [not this pod] -> the name of a Running pod of that job that is not the one named; empty on timeout
    local pod="" until=$(($(date +%s) + 180))
    while [ "$(date +%s)" -lt "$until" ]; do
        pod="$(kubectl get pods -l "factory.job=$1,app.kubernetes.io/instance=$RELEASE" -n "$NAMESPACE" --request-timeout=10s \
            -o jsonpath='{range .items[?(@.status.phase=="Running")]}{.metadata.name}{"\n"}{end}' 2>/dev/null | awk -v old="${2:-}" '$1 != old && ! seen { print $1; seen = 1 }')"
        [ -n "$pod" ] && break
        sleep 1
    done
    printf '%s' "$pod"
}

# --- A coordinator without a repository: /source holds its files -----------------------------------
st_job1="$(st_queue 'start a subtask factory-stub-subtask-coordinator')"
st_pod1="$([ -n "$st_job1" ] && await_runner_pod "$st_job1")"
st_sub1="$([ -n "$st_pod1" ] && st_started "$st_pod1")"
if [ -z "$st_sub1" ]; then
    bad 'subtasks: a coordinator starts a subtask' "job: '$st_job1' pod: '$st_pod1'"
else
    ok 'subtasks: a coordinator starts a subtask'
    st_subpod1="$(st_pod_of "$st_sub1")"
    if [ -n "$st_subpod1" ] && st_await_report "$st_subpod1" 120; then
        ok 'subtasks: the subtask pod reaches its barrier'
        st_report="$(st_exec "$st_subpod1" cat /task/.lane-st-report)"
        lane_check 'subtasks: its reader looked at /source' "$(st_json "$st_report" dir)" /source
        lane_check 'subtasks: it reads the file its coordinator just wrote' "$(st_json "$st_report" read1)" v1
        lane_check 'subtasks: a write in its scratch succeeds (control)' "$(st_json "$st_report" scratch)" ok
        lane_check 'subtasks: a copy of the file in its scratch can be changed (control)' "$(st_json "$st_report" copy)" ok
        st_refused 'subtasks: a new file in /source is refused' "$st_report" write
        st_refused 'subtasks: a change of a file in /source is refused' "$st_report" append
        st_refused 'subtasks: a rename in /source is refused' "$st_report" rename
        st_refused 'subtasks: a delete in /source is refused' "$st_report" delete
        lane_check 'subtasks: the file in /source is still there' "$(st_json "$st_report" still)" true
        # The coordinator saves the file again (write, then rename); the subtask's next read shows it.
        st_exec "$st_pod1" sh -c 'echo v2 >/task/note.v2 && mv -f /task/note.v2 /task/note.txt' >/dev/null &&
            ok 'subtasks: the coordinator changes the file (control)' || bad 'subtasks: the coordinator changes the file (control)' 'the write into its volume failed'
        st_report2="$(st_release_and_read "$st_subpod1" /task/.lane-st-go /task/.lane-st-report2 120)"
        [ -n "$st_report2" ] && ok 'subtasks: the subtask reads again' || bad 'subtasks: the subtask reads again' 'no second report'
        lane_check 'subtasks: it sees the later change' "$(st_json "$st_report2" read2)" v2
        lane_check 'subtasks: the subtask settles' "$(await_brief "$st_sub1" 'succeeded|*' 180 | cut -d'|' -f1)" succeeded
        lane_check 'subtasks: the result says the files changed while it ran' \
            "$(lane_psql "select source_changed from job where id = '$st_sub1'")" yes
    else
        bad 'subtasks: the subtask pod reaches its barrier' "pod: '$st_subpod1'"
    fi
    st_exec "$st_pod1" touch /task/.lane-st-go-coord >/dev/null
fi
lane_check 'subtasks: the coordinator settles' "$([ -n "$st_job1" ] && await_brief "$st_job1" 'succeeded|*' 180 | cut -d'|' -f1)" succeeded

# --- A coordinator that names a repository: a read-only checkout ------------------------------------
# The origin's fixture starts with an empty commit: a tracked file goes in first, or the checkout has nothing to read.
st_seeded="$(st_origin 'set -e
    rm -rf /tmp/st && git clone -q "$1" /tmp/st
    printf "tracked\n" >/tmp/st/note.txt
    git -C /tmp/st add note.txt
    git -C /tmp/st -c user.name=lane -c user.email=lane@localhost commit -q -m "a tracked file for the subtask lane"
    git -C /tmp/st push -q origin HEAD:main
    git -C /tmp/st rev-parse HEAD' "/origins/$SMOKE_REPO.git")"
st_is_sha "$st_seeded" && ok 'subtasks: a tracked file is on the origin (control)' || bad 'subtasks: a tracked file is on the origin (control)' "push answered '$st_seeded'"
st_job2="$(st_queue "start a subtask on a repository factory-stub-subtask-coordinator factory-stub-subtask-repo=$SMOKE_REPO")"
st_pod2="$([ -n "$st_job2" ] && await_runner_pod "$st_job2")"
st_sub2="$([ -n "$st_pod2" ] && st_started "$st_pod2")"
if [ -z "$st_sub2" ]; then
    bad 'subtasks: a coordinator starts a subtask on a repository' "job: '$st_job2' pod: '$st_pod2'"
else
    ok 'subtasks: a coordinator starts a subtask on a repository'
    st_subpod2="$(st_pod_of "$st_sub2")"
    if [ -n "$st_subpod2" ] && st_await_report "$st_subpod2" 180; then
        st_report="$(st_exec "$st_subpod2" cat /task/.lane-st-report)"
        st_head="$(st_json "$st_report" head)"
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

        # The pod is deleted without a grace and the origin moves on: the next pod goes on, on the same commit.
        st_tip="$(st_advance 'the tip has moved on')"
        st_is_sha "$st_tip" && [ "$st_tip" != "$st_head" ] && ok 'subtasks: the origin moved on (control)' || bad 'subtasks: the origin moved on (control)' "pinned '$st_head' tip '$st_tip'"
        lane_kill_pod_hard "$st_subpod2" && ok 'subtasks: the subtask pod is deleted mid-run' || bad 'subtasks: the subtask pod is deleted mid-run' "$st_subpod2"
        st_next="$(st_pod_of "$st_sub2" "$st_subpod2")"
        if [ -n "$st_next" ] && st_await_report "$st_next" 180; then
            st_new_head="$(st_json "$(st_exec "$st_next" cat /task/.lane-st-report)" head)"
            if st_is_sha "$st_new_head"; then
                lane_check 'subtasks: the new pod is on the same commit' "$st_new_head" "$st_head"
            else
                bad 'subtasks: the new pod is on the same commit' "its head: '$st_new_head'"
            fi
            st_exec "$st_next" touch /task/.lane-st-go >/dev/null
        else
            bad 'subtasks: a new pod goes on' "next: '$st_next'"
        fi
        lane_check 'subtasks: the subtask on a repository settles' "$(await_brief "$st_sub2" 'succeeded|*' 240 | cut -d'|' -f1)" succeeded

        # A person's follow-up of it stays on the commit its thread was pinned to.
        st_pinned="$(lane_psql "select start_revision from job where id = '$st_sub2'")"
        if st_is_sha "$st_pinned"; then
            lane_check 'subtasks: the thread is pinned to the commit its checkout stood at' "$st_pinned" "$st_head"
        else
            bad 'subtasks: the thread is pinned to the commit its checkout stood at' "recorded '$st_pinned'"
        fi
        st_follow="$(st_follow_up "$st_sub2" 'look again factory-stub-subtask-reader factory-stub-subtask-checkout')"
        if [ -n "$st_follow" ]; then
            st_followpod="$(st_pod_of "$st_follow")"
            if [ -n "$st_followpod" ] && st_await_report "$st_followpod" 180; then
                st_follow_head="$(st_json "$(st_exec "$st_followpod" cat /task/.lane-st-report)" head)"
                if st_is_sha "$st_follow_head"; then
                    lane_check 'subtasks: the follow-up is on the same commit although the origin moved on' "$st_follow_head" "$st_head"
                else
                    bad 'subtasks: the follow-up is on the same commit although the origin moved on' "its head: '$st_follow_head'"
                fi
                st_exec "$st_followpod" touch /task/.lane-st-go >/dev/null
            else
                bad 'subtasks: the follow-up pod reaches its barrier' "pod: '$st_followpod'"
            fi
            lane_check 'subtasks: the follow-up settles' "$(await_brief "$st_follow" 'succeeded|*' 240 | cut -d'|' -f1)" succeeded
        else
            bad 'subtasks: a person follows the subtask up' 'the board refused it'
        fi
    else
        bad 'subtasks: the subtask pod on a repository reaches its barrier' "pod: '$st_subpod2'"
    fi
    st_exec "$st_pod2" touch /task/.lane-st-go-coord >/dev/null
fi
lane_check 'subtasks: the coordinator that named a repository settles' "$([ -n "$st_job2" ] && await_brief "$st_job2" 'succeeded|*' 240 | cut -d'|' -f1)" succeeded

# --- A task WITH a repository starts a subtask on its own repository (part C) --------------------------
# The caller (the stub, which starts its own relay with a key and calls the board's tools in one process) starts a subtask on its
# own repository, waits for it within its run and reads its result. One run edits a tracked file of the caller's checkout while
# the subtask reads (`sourceChanged` yes), one edits nothing (`no`); the edited file is restored once the result was read, so the
# run has nothing to commit. Both pods are on one node with the volume mounted: that is only worth a check on a cluster with two
# schedulable nodes, where the scheduler had a choice; on one it is reported as skipped, never as passed.
ST_REPO_NAME="${SMOKE_REPO##*/}"
# `unschedulable` is absent on a node that takes pods, and a jsonpath filter drops items without the field: awk decides instead.
st_nodes="$(kubectl get nodes -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.spec.unschedulable}{"\t"}{.spec.taints[*].effect}{"\n"}{end}' --request-timeout=10s 2>/dev/null |
    awk -F'\t' '$1 != "" && $2 != "true" && $3 !~ /(^| )No(Schedule|Execute)( |$)/ { n++ } END { print n + 0 }')"
st_repo_case() { # st_repo_case <label> <yes|no>
    local label="$1" edit="$2" j pod sub subpod report facts result
    j="$(st_queue_repo "start a subtask factory-stub-subtask-coordinator factory-stub-subtask-wait factory-stub-subtask-reponame=$ST_REPO_NAME")"
    pod="$([ -n "$j" ] && await_runner_pod "$j")"
    sub="$([ -n "$pod" ] && st_started "$pod")"
    if [ -z "$sub" ]; then
        bad "subtasks: a task with a repository starts a subtask ($label)" "job: '$j' pod: '$pod'"
        return
    fi
    ok "subtasks: a task with a repository starts a subtask ($label)"
    subpod="$(st_pod_of "$sub")"
    if [ -z "$subpod" ] || ! st_await_report "$subpod" 180; then
        bad "subtasks: the subtask pod of a task with a repository reaches its barrier ($label)" "pod: '$subpod'"
        st_exec "$pod" touch /task/.lane-st-go-coord >/dev/null
        return
    fi
    report="$(st_exec "$subpod" cat /task/.lane-st-report)"
    lane_check "subtasks: its reader looked at the caller's checkout under /source ($label)" "$(st_json "$report" dir)" "/source/$ST_REPO_NAME"
    lane_check "subtasks: it reads the tracked file of the caller's checkout ($label)" "$(st_json "$report" read1)" tracked
    lane_check "subtasks: a write in its scratch succeeds, control ($label)" "$(st_json "$report" scratch)" ok
    st_refused "subtasks: a new file in the caller's checkout is refused ($label)" "$report" write
    st_refused "subtasks: a change of a file in the caller's checkout is refused ($label)" "$report" append
    st_refused "subtasks: a delete in the caller's checkout is refused ($label)" "$report" delete

    # Both pods on one node, the volume mounted in both.
    if [ "$st_nodes" -ge 2 ] 2>/dev/null; then
        local n_parent n_sub
        n_parent="$(st_node_of "$pod")"
        n_sub="$(st_node_of "$subpod")"
        if [ -n "$n_parent" ] && [ -n "$n_sub" ]; then
            lane_check "subtasks: the parent and its subtask are on one node, of $st_nodes ($label)" "$n_sub" "$n_parent"
        else
            bad "subtasks: the parent and its subtask are on one node, of $st_nodes ($label)" "unconfirmed read: parent '$n_parent' subtask '$n_sub'"
        fi
    else
        printf 'skip subtasks: the parent and its subtask are on one node (%s)\n     the cluster has %s schedulable node(s): the scheduler had no choice, so a pass would prove nothing\n' "$label" "${st_nodes:-?}"
    fi
    st_exec "$pod" test -f "/task/$ST_REPO_NAME/note.txt" >/dev/null &&
        ok "subtasks: the parent's pod has the volume mounted, control ($label)" || bad "subtasks: the parent's pod has the volume mounted, control ($label)" 'its file is not there'
    st_exec "$subpod" test -f "/source/$ST_REPO_NAME/note.txt" >/dev/null &&
        ok "subtasks: the subtask's pod has it mounted too, control ($label)" || bad "subtasks: the subtask's pod has it mounted too, control ($label)" 'its file is not there'

    # The relay of the parent listens on the parent's loopback. The parent tried its OWN pod address: the open test port connects
    # and the relay's port is refused. The subtask then tried the same address: whatever the network lets through, it is not
    # connected there (a blocked network answers "unreachable", an open one "refused").
    facts="$(st_exec "$pod" cat /task/.lane-st-parent)"
    lane_check "subtasks: the parent reached the board through its own relay, control ($label)" "$(st_json "$facts" started)" true
    lane_check "subtasks: the parent's relay refuses a call without the key, control ($label)" "$(st_json "$facts" noKey)" 403
    lane_check "subtasks: the test port at the parent's own address connects, control ($label)" "$(st_json "$facts" selfControl)" connected
    lane_check "subtasks: nothing listens on the relay's port at the parent's own address ($label)" "$(st_json "$facts" selfRelay)" refused
    case "$(st_json "$report" relayAddr)" in '' | unread* | 'no address') bad "subtasks: the subtask read the parent's address ($label)" "got '$(st_json "$report" relayAddr)'" ;; *) ok "subtasks: the subtask read the parent's address ($label)" ;; esac
    case "$(st_json "$report" relayParent)" in
    refused | unreachable) ok "subtasks: the relay of the parent cannot be reached at the parent's address ($label)" ;;
    *) bad "subtasks: the relay of the parent cannot be reached at the parent's address ($label)" "got '$(st_json "$report" relayParent)'" ;;
    esac

    if [ "$edit" = yes ]; then
        st_exec "$pod" sh -c "echo edited >/task/$ST_REPO_NAME/note.v2 && mv -f /task/$ST_REPO_NAME/note.v2 /task/$ST_REPO_NAME/note.txt" >/dev/null &&
            ok "subtasks: the parent changes a file of its checkout, control ($label)" || bad "subtasks: the parent changes a file of its checkout, control ($label)" 'the write into its volume failed'
    fi
    st_exec "$subpod" touch /task/.lane-st-go >/dev/null
    lane_check "subtasks: the subtask settles ($label)" "$(await_brief "$sub" 'succeeded|*' 180 | cut -d'|' -f1)" succeeded
    st_await_file "$pod" /task/.lane-st-result 120 && ok "subtasks: the parent read the result within its run ($label)" || bad "subtasks: the parent read the result within its run ($label)" 'no result file'
    result="$(st_exec "$pod" cat /task/.lane-st-result)"
    lane_check "subtasks: wait_task answered done ($label)" "$(st_json "$result" waited)" done
    lane_check "subtasks: the result says succeeded ($label)" "$(st_json "$result" status)" succeeded
    lane_check "subtasks: the parent's result says sourceChanged $edit ($label)" "$(st_json "$result" sourceChanged)" "$edit"
    lane_check "subtasks: the board holds the same answer ($label)" "$(lane_psql "select source_changed from job where id = '$sub'")" "$edit"
    if [ "$edit" = yes ]; then
        st_exec "$pod" sh -c "printf 'tracked\n' >/task/$ST_REPO_NAME/note.txt" >/dev/null &&
            ok "subtasks: the file is restored, so the run has nothing to commit ($label)" || bad "subtasks: the file is restored, so the run has nothing to commit ($label)" 'the write into its volume failed'
    fi
    st_exec "$pod" touch /task/.lane-st-go-coord >/dev/null
    lane_check "subtasks: the task with a repository settles ($label)" "$(await_brief "$j" 'succeeded|*' 240 | cut -d'|' -f1)" succeeded
}
st_repo_case edited yes
st_repo_case untouched no

# --- A driver with one slot: the asker's subtasks use its slot, one at a time ----------------------
# The release goes to one slot for these cases and back to what it was after them. The coordinator (the stub with
# `factory-stub-subtask-two`) holds the only slot; an ordinary task queued after it waits, and its two subtasks run one after
# the other on its slot while it runs; the ordinary task starts once the coordinator has ended.
st_slots="$(bounded 30 helm get values "$RELEASE" -n "$NAMESPACE" -o json 2>/dev/null | node -e 'let t="";process.stdin.on("data",(d)=>t+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(t).driver?.concurrency ?? ""))}catch{}})')"
st_resize() { # st_resize <slots> -> the release's drivers hold that many runs, rolled out; success when they do
    bounded 300 helm upgrade "$RELEASE" charts/factory --reuse-values -n "$NAMESPACE" --set-string "driver.concurrency=$1" >/dev/null 2>&1 &&
        bounded 210 kubectl rollout status "$DRIVER_DEPLOY" -n "$NAMESPACE" --timeout=180s >/dev/null 2>&1
}
if st_resize 1; then
    ok 'subtasks: the driver holds one run at a time'
    st_job7="$(st_queue 'start two subtasks factory-stub-subtask-coordinator factory-stub-subtask-two')"
    st_pod7="$([ -n "$st_job7" ] && await_runner_pod "$st_job7")"
    if [ -z "$st_pod7" ]; then
        bad 'subtasks: a coordinator on a driver with one slot runs' "job: '$st_job7'"
    else
        st_ord7="$(st_queue 'an ordinary task')"
        sleep 5
        lane_check 'subtasks: an ordinary task queued beside it waits for the slot' "$(lane_psql "select status from job where id = '$st_ord7'")" queued
        st_exec "$st_pod7" touch /task/.lane-st-go-start >/dev/null
        st_await_file "$st_pod7" /task/.lane-st-sub 180 && ok 'subtasks: the coordinator started two subtasks' || bad 'subtasks: the coordinator started two subtasks' 'no ids written'
        st_s1="$(st_exec "$st_pod7" cat /task/.lane-st-sub | sed -n 1p)"
        st_s2="$(st_exec "$st_pod7" cat /task/.lane-st-sub | sed -n 2p)"
        if lane_is_uuid "$st_s1" && lane_is_uuid "$st_s2"; then
            st_first=""
            for _ in $(seq 1 120); do
                for st_id in "$st_s1" "$st_s2"; do
                    [ "$(lane_psql "select status from job where id = '$st_id'")" = running ] && st_first="$st_id" && break 2
                done
                sleep 1
            done
            if [ -z "$st_first" ]; then
                bad 'subtasks: a subtask runs on the coordinator’s slot' 'neither is running'
            else
                ok 'subtasks: a subtask runs on the coordinator’s slot'
                if [ "$st_first" = "$st_s1" ]; then st_other="$st_s2"; else st_other="$st_s1"; fi
                lane_check 'subtasks: the other subtask waits while the first runs' "$(lane_psql "select status from job where id = '$st_other'")" queued
                st_firstpod="$(st_pod_of "$st_first")"
                if [ -n "$st_firstpod" ] && st_await_report "$st_firstpod" 120; then
                    st_exec "$st_firstpod" touch /task/.lane-st-go >/dev/null
                else
                    bad 'subtasks: the first subtask reaches its barrier' "pod: '$st_firstpod'"
                fi
                lane_check 'subtasks: the first subtask settles' "$(await_brief "$st_first" 'succeeded|*' 180 | cut -d'|' -f1)" succeeded
                st_otherpod="$(st_pod_of "$st_other")"
                if [ -n "$st_otherpod" ] && st_await_report "$st_otherpod" 120; then
                    ok 'subtasks: the other subtask runs once the first ended'
                    st_exec "$st_otherpod" touch /task/.lane-st-go >/dev/null
                else
                    bad 'subtasks: the other subtask runs once the first ended' "pod: '$st_otherpod'"
                fi
                lane_check 'subtasks: the other subtask settles' "$(await_brief "$st_other" 'succeeded|*' 180 | cut -d'|' -f1)" succeeded
                lane_check 'subtasks: the coordinator still runs' "$(lane_psql "select status from job where id = '$st_job7'")" running
                lane_check 'subtasks: the ordinary task still waits' "$(lane_psql "select status from job where id = '$st_ord7'")" queued
            fi
        else
            bad 'subtasks: the coordinator started two subtasks' "ids '$st_s1' '$st_s2'"
        fi
        st_exec "$st_pod7" touch /task/.lane-st-go-coord >/dev/null
        lane_check 'subtasks: the coordinator on one slot settles' "$(await_brief "$st_job7" 'succeeded|*' 240 | cut -d'|' -f1)" succeeded
        lane_check 'subtasks: the ordinary task starts after the coordinator' "$([ -n "$st_ord7" ] && await_brief "$st_ord7" 'succeeded|*' 240 | cut -d'|' -f1)" succeeded
    fi
    st_resize "${st_slots:-2}" || bad 'subtasks: the driver is put back' "slots '${st_slots:-2}'"
else
    bad 'subtasks: the driver holds one run at a time' 'the release did not roll out'
fi

fi
