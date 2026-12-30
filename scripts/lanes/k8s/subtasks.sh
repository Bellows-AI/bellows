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
# Part C adds a repository task as the caller: it starts a subtask on its own repository, waits for it within its run and reads its
# result with `sourceChanged`; both pods are on one node with the volume mounted; the relay of the caller, which listens on the
# caller's loopback only, cannot be reached from the subtask at the caller's pod address (the caller reaches it: the control).
# Not here: what the docker phase checks (the end with the asker, delegation off); they do not depend on the executor.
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
        st_exec "$st_subpod1" touch /task/.lane-st-go >/dev/null
        st_await_file "$st_subpod1" /task/.lane-st-report2 120 && ok 'subtasks: the subtask reads again' || bad 'subtasks: the subtask reads again' 'no second report'
        lane_check 'subtasks: it sees the later change' "$(st_json "$(st_exec "$st_subpod1" cat /task/.lane-st-report2)" read2)" v2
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
ST_REPO_NAME="${SMOKE_REPO##*/}"
st_job3="$(st_queue_repo "start a subtask factory-stub-subtask-coordinator factory-stub-subtask-wait factory-stub-subtask-reponame=$ST_REPO_NAME")"
st_pod3="$([ -n "$st_job3" ] && await_runner_pod "$st_job3")"
st_sub3="$([ -n "$st_pod3" ] && st_started "$st_pod3")"
if [ -z "$st_sub3" ]; then
    bad 'subtasks: a task with a repository starts a subtask' "job: '$st_job3' pod: '$st_pod3'"
else
    ok 'subtasks: a task with a repository starts a subtask'
    st_subpod3="$(st_pod_of "$st_sub3")"
    if [ -n "$st_subpod3" ] && st_await_report "$st_subpod3" 180; then
        st_report="$(st_exec "$st_subpod3" cat /task/.lane-st-report)"
        lane_check 'subtasks: its reader looked at the caller’s checkout under /source' "$(st_json "$st_report" dir)" "/source/$ST_REPO_NAME"
        lane_check 'subtasks: it reads the tracked file of the caller’s checkout' "$(st_json "$st_report" read1)" tracked
        lane_check 'subtasks: a write in its scratch succeeds (control)' "$(st_json "$st_report" scratch)" ok
        st_refused 'subtasks: a new file in the caller’s checkout is refused' "$st_report" write
        st_refused 'subtasks: a change of a file in the caller’s checkout is refused' "$st_report" append
        st_refused 'subtasks: a delete in the caller’s checkout is refused' "$st_report" delete

        # One node, both with the volume mounted: the caller's pod holds it, and the subtask's pod read its file from it.
        st_node_parent="$(st_node_of "$st_pod3")"
        st_node_sub="$(st_node_of "$st_subpod3")"
        if [ -n "$st_node_parent" ] && [ -n "$st_node_sub" ]; then
            lane_check 'subtasks: the parent and its subtask are on one node' "$st_node_sub" "$st_node_parent"
        else
            bad 'subtasks: the parent and its subtask are on one node' "unconfirmed read: parent '$st_node_parent' subtask '$st_node_sub'"
        fi
        st_exec "$st_pod3" test -f "/task/$ST_REPO_NAME/note.txt" >/dev/null &&
            ok 'subtasks: the parent’s pod has the volume mounted (control)' || bad 'subtasks: the parent’s pod has the volume mounted (control)' 'its file is not there'

        # The relay of the parent listens on the parent's loopback. From the subtask it is not there at the parent's address; the
        # parent reaches it (its call through it started this subtask) and its relay answers a call without the key 403 (up, keyed).
        # Whether the pod network lets the two pods talk at all is the CNI's (the chart's policy forbids it): not asserted.
        st_parent_report="$(st_exec "$st_pod3" cat /task/.lane-st-parent)"
        lane_check 'subtasks: the parent reached the board through its own relay (control)' "$(st_json "$st_parent_report" started)" true
        lane_check 'subtasks: the parent’s relay refuses a call without the key (control)' "$(st_json "$st_parent_report" noKey)" 403
        case "$(st_json "$st_report" relayAddr)" in '' | unread* | 'no address') bad 'subtasks: the subtask read the parent’s address' "got '$(st_json "$st_report" relayAddr)'" ;; *) ok 'subtasks: the subtask read the parent’s address' ;; esac
        lane_check 'subtasks: the relay of the parent cannot be reached at the parent’s address' "$(st_json "$st_report" relayParent)" unreachable

        # The parent saves a file of its checkout while the subtask still reads, then the subtask is released.
        st_exec "$st_pod3" sh -c "echo edited >/task/$ST_REPO_NAME/note.v2 && mv -f /task/$ST_REPO_NAME/note.v2 /task/$ST_REPO_NAME/note.txt" >/dev/null &&
            ok 'subtasks: the parent changes a file of its checkout (control)' || bad 'subtasks: the parent changes a file of its checkout (control)' 'the write into its volume failed'
        st_exec "$st_subpod3" touch /task/.lane-st-go >/dev/null
        lane_check 'subtasks: the subtask settles' "$(await_brief "$st_sub3" 'succeeded|*' 180 | cut -d'|' -f1)" succeeded
        st_await_file "$st_pod3" /task/.lane-st-result 120 && ok 'subtasks: the parent read the result within its run' || bad 'subtasks: the parent read the result within its run' 'no result file'
        st_result="$(st_exec "$st_pod3" cat /task/.lane-st-result)"
        lane_check 'subtasks: wait_task answered done' "$(st_json "$st_result" waited)" done
        lane_check 'subtasks: the result says succeeded' "$(st_json "$st_result" status)" succeeded
        lane_check 'subtasks: the parent’s result says the files changed while it ran' "$(st_json "$st_result" sourceChanged)" yes
        lane_check 'subtasks: the board holds the same answer' "$(lane_psql "select source_changed from job where id = '$st_sub3'")" yes
    else
        bad 'subtasks: the subtask pod of a task with a repository reaches its barrier' "pod: '$st_subpod3'"
    fi
    st_exec "$st_pod3" touch /task/.lane-st-go-coord >/dev/null
fi
lane_check 'subtasks: the task with a repository settles' "$([ -n "$st_job3" ] && await_brief "$st_job3" 'succeeded|*' 240 | cut -d'|' -f1)" succeeded

fi
