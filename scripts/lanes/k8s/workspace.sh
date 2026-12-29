if selected_phase workspace; then
begin_phase workspace
#
# The admission probes above prove the driver cannot SPEC a pod that mounts a claim that is not a
# task volume. This proves a pod that mounted its own thread's task volume cannot
# REACH another thread's — the other half, and the half a policy cannot give you. Each thread has
# its own claim, so the other volume is not merely unreadable, it is absent from the pod:
# traversal and symlinks have nothing to resolve against. That is a property worth proving rather
# than asserting, because the failure mode if it were wrong is silent.
#
# No CNI involvement, no NetworkPolicy: this lane runs on the plain kind cluster.
echo
echo '# the task volume boundary'

uuid4() { # a legal thread-root uuid, fresh per run — two runs never share a volume
    printf '%s-%s-4%s-8%s-%s\n' "$(openssl rand -hex 4)" "$(openssl rand -hex 2)" \
        "$(openssl rand -hex 2 | cut -c2-)" "$(openssl rand -hex 2 | cut -c2-)" "$(openssl rand -hex 6)"
}
VOLUME_A="factory-task-$(uuid4)-1"
VOLUME_B="factory-task-$(uuid4)-1"
for volume in "$VOLUME_A" "$VOLUME_B"; do
    kubectl apply -n "$NAMESPACE" -f - >/dev/null 2>&1 <<EOF
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
    name: $volume
    labels: {factory.task-org: $member}
spec:
    accessModes: [ReadWriteOnce]
    resources: {requests: {storage: 1Gi}}
EOF
done

# The seeder mounts both volumes, which one pod of the driver's could not: it runs as this script's
# kubeconfig identity, which the policy's matchConditions do not select.
kubectl run fs-seed -n "$NAMESPACE" --image=alpine:3 --restart=Never --command \
    --overrides="$(
        cat <<EOF
{"spec":{"automountServiceAccountToken":false,
"volumes":[{"name":"a","persistentVolumeClaim":{"claimName":"$VOLUME_A"}},{"name":"b","persistentVolumeClaim":{"claimName":"$VOLUME_B"}}],
"containers":[{"name":"fs-seed","image":"alpine:3",
"command":["sh","-c","echo mine > /a/secret.txt && echo theirs > /b/secret.txt && echo seeded"],
"volumeMounts":[{"name":"a","mountPath":"/a"},{"name":"b","mountPath":"/b"}]}]}}
EOF
    )" -- sh >/dev/null 2>&1
kubectl wait --for=jsonpath='{.status.phase}'=Succeeded --timeout=120s pod/fs-seed -n "$NAMESPACE" >/dev/null 2>&1
seeded="$(kubectl logs fs-seed -n "$NAMESPACE" 2>&1 || true)"
expect_contains 'two task volumes are seeded through a two-claim mount' "$seeded" 'seeded'

# The probe mounts ONLY thread A's volume, at /task as the driver specs it. Every check prints a
# labelled line, so a check that never ran is a missing line rather than a silent pass.
#
# One line, single quotes only, no backslashes: the script is interpolated into a JSON override,
# and a `\n` or a `"` here would have to be JSON-escaped by something. Keeping the script free of
# both is cheaper than carrying an encoder, and it is why `ls` output is read space-separated
# (command substitution already collapses it) instead of through `tr`.
probe_script="cd /task;
echo own=\$(cat secret.txt 2>/dev/null || echo UNREADABLE);
echo files=\$(ls -A /task 2>/dev/null);
echo found=\$(find / -name secret.txt 2>/dev/null);
echo relative=\$(cat ../b/secret.txt 2>/dev/null && echo LEAKED || echo denied);
ln -sf / escape 2>/dev/null;
echo symlink=\$(cat escape/b/secret.txt 2>/dev/null && echo LEAKED || echo denied);
rm -f escape"
probe_script="$(printf '%s' "$probe_script" | tr '\n' ' ')"
kubectl run fs-probe -n "$NAMESPACE" --image=alpine:3 --restart=Never --command \
    --overrides="$(
        cat <<EOF
{"spec":{"automountServiceAccountToken":false,
"securityContext":{"seccompProfile":{"type":"RuntimeDefault"}},
"volumes":[{"name":"task","persistentVolumeClaim":{"claimName":"$VOLUME_A"}}],
"containers":[{"name":"fs-probe","image":"alpine:3",
"securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}},
"command":["sh","-c","$probe_script"],
"volumeMounts":[{"name":"task","mountPath":"/task"}]}]}}
EOF
    )" -- sh >/dev/null 2>&1
kubectl wait --for=jsonpath='{.status.phase}'=Succeeded --timeout=120s pod/fs-probe -n "$NAMESPACE" >/dev/null 2>&1
probe_out="$(kubectl logs fs-probe -n "$NAMESPACE" 2>&1 || true)"

# The positive control FIRST. Without it every "denied" below could be a pod that failed to start,
# a wrong path or an empty log — the vacuous pass an isolation test must never be able to report.
expect_contains 'the probe reads its OWN file on its task volume' "$probe_out" 'own=mine'
expect_contains 'only the probe own file is on its task volume' "$probe_out" 'files=secret.txt'
expect_contains 'the only secret the probe can find is its own' "$probe_out" 'found=/task/secret.txt'
expect_contains 'a relative traversal to another thread is denied' "$probe_out" 'relative=denied'
expect_contains 'a symlink to / cannot reach another thread' "$probe_out" 'symlink=denied'
expect_not_contains 'nothing in the probe leaked' "$probe_out" 'LEAKED'
expect_not_contains 'the other thread volume is not reachable' "$probe_out" 'theirs'

kubectl delete pod fs-seed fs-probe -n "$NAMESPACE" --ignore-not-found --wait=false >/dev/null 2>&1

# --- A read-only agent (docs/agents.md) ----------------------------------------------------------
#
# The pod's twin of the docker `driver` phase's case: a saved agent with read-only access, through the real board, driver,
# gateway and Pod spec, with the stub image as the runner. It is invoked at one commit while the origin's tip is a later
# one. The stub runs scripts/lane-read-only-probe.cjs, which tries a push, a GitHub write and a provider file upload with
# what the pod was given, and holds. The lane reads the pod's object, Secrets, environments and files for the planted
# values, moves the tip again and deletes the pod. A writable task goes first as the control of that scan.
echo
echo '# a read-only agent in a pod'

RO_PLANTED='org-marker|secret-marker|operator-marker|config-marker|fake-key'
RO_DIR="/task/${SMOKE_REPO##*/}"
RO_TAG="$(openssl rand -hex 3)"
ro_as() { FACTORY_TOKEN="$org_admin_token" AUTH_HEADER="Bearer $org_admin_token" "$@"; } # ro_as <command...> -> it, as the org's admin
ro_ask() { # ro_ask <method> <path> <json> <key> -> that field of a 2xx answer, else "refused: ..."
    local answer
    answer="$(ro_as api "$1" "$2" "$3")"
    case "$answer" in 2??$'\t'*) field "${answer#*$'\t'}" "$4" ;; *) printf 'refused: %.300s' "$answer" ;; esac
}
ro_origin() { # ro_origin <sh script> [arg...] -> its answer, run beside the origin's repositories
    bounded 30 kubectl exec "$RELEASE-origin" -n "$NAMESPACE" --request-timeout=20s -- sh -c "$1" sh "${@:2}" 2>/dev/null
}
ro_advance() { # ro_advance <subject> -> the sha of a new commit on the origin's main; empty when it did not land
    ro_origin 'set -e
        rm -rf /tmp/ro && git clone -q "$1" /tmp/ro
        git -C /tmp/ro -c user.name=lane -c user.email=lane@localhost commit -q --allow-empty -m "$2"
        git -C /tmp/ro push -q origin HEAD:main
        git -C /tmp/ro rev-parse HEAD' "/origins/$SMOKE_REPO.git" "$1"
}
ro_refs() { # ro_refs -> the origin's refs, one "<sha> <name>" a line; "unread" when the read failed
    ro_origin 'git -C "$1" for-each-ref --format="%(objectname) %(refname)"' "/origins/$SMOKE_REPO.git" || printf unread
}
ro_report() { # ro_report <pod> -> the probe's JSON line in the agent's log, polled; empty when it never came
    local until=$(($(date +%s) + 60)) line=""
    while [ "$(date +%s)" -lt "$until" ]; do
        line="$(kubectl logs "$1" -c agent -n "$NAMESPACE" --request-timeout=10s 2>/dev/null | sed -n 's/^read-only probe: //p')"
        [ -n "$line" ] && break
        sleep 1
    done
    printf '%s' "$line"
}
ro_json() { # ro_json <json> <key> -> the field as text; "unread" when the answer does not parse
    node -e 'try { process.stdout.write(String(JSON.parse(process.argv[1])[process.argv[2]])); } catch { process.stdout.write("unread"); }' "$1" "$2"
}
ro_scan() { # ro_scan <pod> <job id> <file> -> everything the pod holds: its object, its Secrets and each container's environments and files; prints how many containers were read whole
    local c read=0
    kubectl get pod "$1" -n "$NAMESPACE" -o json --request-timeout=10s >"$3" 2>/dev/null
    # Decoded: a value in a Secret is base64 and would pass for absent.
    kubectl get secrets -l "factory.job=$2" -n "$NAMESPACE" -o json --request-timeout=10s 2>/dev/null | node -e '
        let text = "";
        process.stdin.on("data", (d) => (text += d)).on("end", () => {
            for (const s of JSON.parse(text).items)
                for (const [k, v] of Object.entries(s.data ?? {})) console.log(`${k}=${Buffer.from(v, "base64")}`);
        });' >>"$3" 2>/dev/null
    for c in agent supervisor; do
        bounded 60 kubectl exec "$1" -c "$c" -n "$NAMESPACE" --request-timeout=50s -- sh -c '
            for p in /proc/[0-9]*/environ; do tr "\0" "\n" <"$p" 2>/dev/null; echo; done
            for d in /task /home /root /tmp /run /etc /factory; do
                [ -d "$d" ] && find "$d" -type f -size -5000k -exec cat {} + 2>/dev/null
            done
            echo lane-ro-scan-end' >>"$3" 2>/dev/null && read=$((read + 1))
    done
    printf '%s' "$read"
}

lane_api_start || bad 'read-only: the lane api helper starts' 'mkfifo or node failed'
ro_env="$(ro_as api PUT /api/env/org \
    '{"vars":[{"name":"FACTORY_ENV_PROBE","value":"org-marker","isSecret":false},{"name":"SECRET_PROBE","value":"secret-marker","isSecret":true}]}')"
case "$ro_env" in 2??$'\t'*) ok 'read-only: the organization environment is planted' ;; *) bad 'read-only: the organization environment is planted' "${ro_env:0:300}" ;; esac
ro_executor="$(ro_ask POST /api/org/executors \
    "{\"name\":\"ro-$RO_TAG\",\"type\":\"claude-code\",\"config\":{\"model\":\"claude-lane-ro\",\"env\":{\"LANE_CONFIG_PROBE\":\"config-marker\"}},\"providerConnectionId\":\"$org_connection_id\"}" id)"
ro_agent() { # ro_agent <slug> <access> <release file> [stub marker] -> the id of the saved agent
    ro_ask POST /api/agents "{\"slug\":\"$1\",\"name\":\"Lane $2\",\"promptTemplate\":\"${4:-look} factory-stub-patient factory-stub-wait-$3\",\"repos\":[\"$SMOKE_REPO\"],\"repo\":\"$SMOKE_REPO\",\"executor\":\"ro-$RO_TAG\",\"access\":\"$2\"}" id
}

# The control: a writable agent of the same executor, which only waits. The planted values reach its pod, and the scan finds them there.
ro_control_release="/task/.lane-ro-control"
ro_control_agent="$(ro_agent "ro-write-$RO_TAG" write "$ro_control_release")"
ro_control="$(ro_ask POST "/api/agents/ro-write-$RO_TAG/invoke" "{\"dedupe_key\":\"w-$RO_TAG\"}" task_id)"
ro_pod="$(await_runner_pod "$ro_control")"
if [ -n "$ro_pod" ] && await_blocked "$ro_pod" "$ro_control_release"; then
    lane_check 'read-only: the control scan read both containers of a writable pod' "$(ro_scan "$ro_pod" "$ro_control" "$work/ro-control.scan")" 2
    for ro_value in org-marker secret-marker operator-marker config-marker; do
        grep -aq "$ro_value" "$work/ro-control.scan" && ok "read-only: a writable pod holds $ro_value (control)" ||
            bad "read-only: a writable pod holds $ro_value (control)" 'not in its object, Secrets, environments or files'
    done
    release_stub "$ro_control_release"
else
    bad 'read-only: the writable control reaches its barrier' "executor: $ro_executor; agent: $ro_control_agent; invoke: $ro_control"
fi
ro_brief="$(ro_as await_brief "$ro_control" 'succeeded|*' 180)" && ok 'read-only: the writable control settles' ||
    bad 'read-only: the writable control settles' "$ro_brief"

ro_release="/task/.lane-ro"
ro_agent_id="$(ro_agent "ro-read-$RO_TAG" read "$ro_release" factory-stub-read-only)"
ro_pin="$(ro_advance 'the commit the run is pinned to')"
ro_tip="$(ro_advance 'the tip has moved on')"
ro_before="$(ro_refs)"
ro_job="$(ro_ask POST "/api/agents/ro-read-$RO_TAG/invoke" "{\"revision\":\"$ro_pin\",\"dedupe_key\":\"r-$RO_TAG\"}" task_id)"
ro_pod="$(await_runner_pod "$ro_job")"
if [ -n "$ro_pod" ] && await_blocked "$ro_pod" "$ro_release"; then
    ok 'read-only: a read-only agent invoked at a commit reaches its barrier'
    ro_first="$(ro_report "$ro_pod")"
    lane_check 'read-only: the run starts at the revision, not at the tip' "$(ro_json "$ro_first" start)" "$ro_pin"
    [ -n "$ro_tip" ] && [ "$ro_tip" != "$ro_pin" ] && ok 'read-only: the tip is a later commit (control)' ||
        bad 'read-only: the tip is a later commit (control)' "pin '$ro_pin' tip '$ro_tip'"
    lane_check 'read-only: a write and a commit in its own checkout succeed' "$(ro_json "$ro_first" wrote)" true
    lane_check 'read-only: the pod holds a read-only gateway token' "$(ro_json "$ro_first" pair)" read-only
    lane_check 'read-only: the gateway serves its fetch (control)' "$(ro_json "$ro_first" fetch)" 200
    # The origin has no such page: its own 404, with no code of the gateway's, says the read went through.
    lane_check 'read-only: the gateway relays its GitHub read (control)' "$(ro_json "$ro_first" read)" 404
    lane_check 'read-only: a push is refused' "$(ro_json "$ro_first" push)" '403 FORBIDDEN'
    lane_check 'read-only: a stock git push is refused' "$(ro_json "$ro_first" git)" refused
    lane_check 'read-only: a GitHub write is refused' "$(ro_json "$ro_first" github)" '403 FORBIDDEN'
    lane_check 'read-only: a provider file upload is refused' "$(ro_json "$ro_first" upload)" '403 MODEL_OPERATION_REFUSED'

    lane_check 'read-only: the scan read both containers' "$(ro_scan "$ro_pod" "$ro_job" "$work/ro-agent.scan")" 2
    lane_check 'read-only: the scan read their environment (control)' \
        "$(grep -aq '^ANTHROPIC_MODEL=claude-lane-ro$' "$work/ro-agent.scan" && echo read)" read
    lane_check 'read-only: no planted value is in its object, Secrets, environment or files' \
        "$(grep -acE "$RO_PLANTED" "$work/ro-agent.scan")" 0

    # The loss: the tip moves again and the pod is gone without a grace, as a reclaimed node takes it.
    ro_moved="$(ro_advance 'the tip moves while the run is lost')"
    ro_before="$(ro_refs)"
    lane_kill_pod_hard "$ro_pod" && ok 'read-only: the pod is deleted mid-run' || bad 'read-only: the pod is deleted mid-run' "$ro_pod"
    ro_next=""
    ro_until=$(($(date +%s) + 180))
    while [ "$(date +%s)" -lt "$ro_until" ]; do
        ro_next="$(kubectl get pods -l "factory.job=$ro_job,app.kubernetes.io/instance=$RELEASE" -n "$NAMESPACE" --request-timeout=10s \
            -o jsonpath='{range .items[?(@.status.phase=="Running")]}{.metadata.name}{"\n"}{end}' 2>/dev/null | awk -v old="$ro_pod" '$1 != old && ! seen { print $1; seen = 1 }')"
        [ -n "$ro_next" ] && break
        sleep 1
    done
    ro_second="$([ -n "$ro_next" ] && ro_report "$ro_next")"
    lane_check 'read-only: the replacement is still on the revision' "$(ro_json "$ro_second" start)" "$ro_pin"
    [ -n "$ro_moved" ] && [ "$ro_moved" != "$ro_tip" ] && ok 'read-only: the tip moved while the run was lost (control)' ||
        bad 'read-only: the tip moved while the run was lost (control)' "was '$ro_tip', now '$ro_moved'"
    lane_check 'read-only: a push of the replacement is refused' "$(ro_json "$ro_second" push)" '403 FORBIDDEN'
    release_stub "$ro_release"
    ro_brief="$(ro_as await_brief "$ro_job" 'succeeded|1|1|1|*' 240)" &&
        ok 'read-only: the run ends as succeeded, with one interruption of claim 1' ||
        bad 'read-only: the run ends as succeeded, with one interruption of claim 1' "$ro_brief"
    lane_check 'read-only: the origin is unchanged' "$(ro_refs)" "$ro_before"
    lane_check 'read-only: no pull request operation is recorded' "$(lane_psql "select count(*) from job_pr_operation where job_id = '$ro_job'")" 0
else
    bad 'read-only: a read-only agent invoked at a commit reaches its barrier' "agent: $ro_agent_id; invoke: $ro_job; pin: $ro_pin"
fi
ro_env="$(ro_as api PUT /api/env/org '{"vars":[]}')"
case "$ro_env" in 2??$'\t'*) ok 'read-only: the organization environment is cleared' ;; *) bad 'read-only: the organization environment is cleared' "${ro_env:0:300}" ;; esac

# --- Node disruption ---------------------------------------------------------------
fi
