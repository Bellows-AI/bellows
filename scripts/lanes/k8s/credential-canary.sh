if selected_phase credential-canary; then
begin_phase credential-canary
# --- The credential canary on kubernetes -------------------------------------------------------
#
# "Agents get access, never keys", asserted on the kind cluster the way scripts/lanes/jobs/credential-canary.sh
# asserts it on docker, against the same ratchet (scripts/credential-canary.ratchet). A distinct canary value is
# planted into the runner credentials Secret the chart renders from `runner.credentials` (the two names the release
# forwards, ANTHROPIC_API_KEY); a task whose plan declares a gate and a reviewer is held at
# a barrier, and the probe (scripts/credential-canary.mjs) runs inside the pod's agent container as the CLI uid, its
# reviewer sidecar as the reviewer uid and its gate sidecar as its own uid. Each probe reads the env, every readable
# /proc/*/environ and every readable file under the places a planted value can land. The verdict judges only the
# surfaces and classes a probe read: this lane has no GitHub App, so the GitHub helper surfaces (git-credential-fill,
# helper-stdout) stay unprobed here, and the model classes the release does not forward are not planted. The Secret is
# put back as it was on every path of the phase; a run that stops earlier leaves it to the release teardown.
#
# The probe module and the manifest go into /dev/shm of each container: a tmpfs every uid writes, which the file scan
# skips (it never reads /dev), so the manifest is never found as a leak.

echo
echo '# credential canary (planted runner credentials, probed from the agent, reviewer and gate containers)'
echo 'NOTE: the kind lane has no GitHub App, so the GitHub helper surfaces (git-credential-fill, helper-stdout) are not probed here; the docker lane judges them'

CANARY_SECRET="$RELEASE-factory-runner-credentials"
CANARY_BARRIER=/task/.lane-canary
CANARY_DIR=/dev/shm
CANARY_ROOTS=/task,/factory,/home,/tmp,/run,/etc,/var,/opt,/mnt,/srv
CANARY_SURFACES=env,proc-environ,file
# The Secret's data as the chart renders it: the forwarded name, no value. Anything else is not this lane's to plant over.
CANARY_EMPTY='{"ANTHROPIC_API_KEY":""}'
canary_saved=''
canary_job=''

canary_in() { # canary_in <pod> <container> <uid, or - for the container's own> <seconds> <argv...> -> run as that uid, bounded
    local pod="$1" container="$2" uid="$3" secs="$4"
    shift 4
    if [ "$uid" = - ]; then
        bounded "$secs" kubectl exec "$pod" -c "$container" -n "$NAMESPACE" --request-timeout=60s -- "$@"
    else
        bounded "$secs" kubectl exec "$pod" -c "$container" -n "$NAMESPACE" --request-timeout=60s -- \
            setpriv --reuid "$uid" --regid "$uid" --clear-groups "$@"
    fi
}

canary_put() { # canary_put <pod> <container> <local file> <name> -> the file in $CANARY_DIR of that container
    bounded 30 kubectl exec -i "$1" -c "$2" -n "$NAMESPACE" --request-timeout=20s -- \
        sh -c 'cat >"$1/$2" && chmod 0644 "$1/$2"' sh "$CANARY_DIR" "$4" <"$3" >/dev/null 2>&1
}

canary_probe() { # canary_probe <pod> <container> <uid> <vantage> <output file> -> the probe's one JSON line in the file
    canary_in "$1" "$2" "$3" 300 env "CANARY_SURFACES=$CANARY_SURFACES" node "$CANARY_DIR/credential-canary.mjs" \
        probe "$4" "$CANARY_DIR/canaries.json" "$CANARY_ROOTS" >"$5" 2>"$5.err"
}

canary_run() {
    local canaries="$work/canary.canaries.json" apikey leak planted id pod names end target container uid vantage got expected
    local probed=0 verdicts mark verdict_name detail
    canary_saved="$(kubectl get secret "$CANARY_SECRET" -n "$NAMESPACE" --request-timeout=20s -o jsonpath='{.data}' 2>/dev/null)"
    if [ "$canary_saved" != "$CANARY_EMPTY" ]; then
        bad 'the runner credentials Secret holds the forwarded name, empty' "data: ${canary_saved:-unread}"
        canary_saved=''
        return
    fi
    node scripts/credential-canary.mjs plant "$RELEASE" "$canaries" anthropic-api-key,secret-store-key ||
        { bad 'the canaries are planted' 'scripts/credential-canary.mjs plant failed'; return; }
    apikey="$(node scripts/credential-canary.mjs value "$canaries" anthropic-api-key)"
    leak="$(node scripts/credential-canary.mjs value "$canaries" secret-store-key)"
    commit_plan canary 'environment:
    image: '"$STUB_REF"'
    gates:
        - name: hold
          command: "true"
reviewers:
  - name: audit
    instructions: "Audit the tree."
    timeout: 5' || { bad 'a plan declaring a gate and a reviewer is committed' 'the plan pod did not commit'; return; }
    kubectl patch secret "$CANARY_SECRET" -n "$NAMESPACE" --request-timeout=20s --type merge \
        -p "{\"stringData\":{\"ANTHROPIC_API_KEY\":\"$apikey\"}}" >/dev/null 2>&1 ||
        { bad 'the canaries are planted in the runner credentials Secret' 'the Secret patch was refused'; return; }
    planted="$(kubectl get secret "$CANARY_SECRET" -n "$NAMESPACE" --request-timeout=20s \
        -o jsonpath='{.data.ANTHROPIC_API_KEY}' 2>/dev/null | base64 -d 2>/dev/null)"
    [ "$planted" = "$apikey" ] && ok 'the runner credentials Secret holds the planted canaries' ||
        { bad 'the runner credentials Secret holds the planted canaries' "read back: '${planted:-nothing}'"; return; }

    id="$(queue_job "factory-stub-wait-$CANARY_BARRIER canary")"
    canary_job="$id"
    pod="$(await_runner_pod "$id")"
    if [ -z "$id" ] || [ -z "$pod" ]; then
        bad 'the canary task pod is running' "job '$id': $(job_brief "$id")"
        return
    fi
    ok 'the canary task pod is running'
    names="$(kubectl get pod "$pod" -n "$NAMESPACE" --request-timeout=10s -o jsonpath='{.spec.initContainers[*].name}' 2>/dev/null)"
    expect_contains 'the runner pod carries a reviewer sidecar' "$names" reviewer
    expect_contains 'the runner pod carries a gate sidecar' "$names" gate
    await_blocked "$pod" "$CANARY_BARRIER" || return

    for target in 'agent 1000 claude/agent' 'reviewer 1002 claude/reviewer' 'gate - claude/gate'; do
        read -r container uid vantage <<<"$target"
        expected="$uid"
        [ "$uid" != - ] || expected=1000
        got="$(canary_in "$pod" "$container" "$uid" 60 id -u 2>&1)"
        if [ "$got" != "$expected" ]; then
            bad "the $container probe runs as uid $expected" "id -u answered '$got'"
            continue
        fi
        ok "the $container probe runs as uid $expected"
        if canary_put "$pod" "$container" scripts/credential-canary.mjs credential-canary.mjs &&
            canary_put "$pod" "$container" "$canaries" canaries.json &&
            canary_probe "$pod" "$container" "$uid" "$vantage" "$work/canary-$container.json" &&
            [ -s "$work/canary-$container.json" ]; then
            probed=$((probed + 1))
        else
            bad "the $container probe produces its output" "$(tail -3 "$work/canary-$container.json.err" 2>/dev/null)"
        fi
    done
    if [ "$probed" = 3 ]; then
        verdicts="$(node scripts/credential-canary.mjs verdict "$work/canary-agent.json" "$work/canary-reviewer.json" \
            "$work/canary-gate.json" 2>&1)" || { bad 'the verdict reads the three probes' "$verdicts"; verdicts=''; }
        if [ -n "$verdicts" ] && [ "$(printf '%s\n' "$verdicts" | grep -c .)" != 3 ]; then
            bad 'the verdict judges the three probes' "$verdicts"
        elif [ -n "$verdicts" ]; then
            while IFS=$'\t' read -r mark verdict_name detail; do
                if [ "$mark" = ok ]; then ok "kind: $verdict_name"; else bad "kind: $verdict_name" "$detail"; fi
            done <<<"$verdicts"
        fi
    fi

    verdicts="$(node scripts/credential-canary.mjs ratchet 2>&1)" || verdicts="bad"$'\t'"the canary ratchet is empty"$'\t'"$verdicts"
    IFS=$'\t' read -r mark verdict_name detail <<<"$verdicts"
    if [ "$mark" = ok ]; then ok "kind: $verdict_name"; else bad "kind: $verdict_name" "$detail"; fi

    # The failing direction, on this cluster: a canary the ratchet does not list, left where the CLI uid can read it.
    canary_in "$pod" agent 1000 60 sh -c 'printf %s "$1" >/tmp/canary-leak' sh "$leak" >/dev/null 2>&1
    canary_probe "$pod" agent 1000 claude/agent "$work/canary-leak.json"
    expect_contains 'the canary fails a canary planted where the ratchet does not list it' \
        "$(node scripts/credential-canary.mjs verdict "$work/canary-leak.json" 2>&1)" \
        'new exposure: secret-store-key file claude/agent'
    canary_in "$pod" agent 1000 60 rm -f /tmp/canary-leak >/dev/null 2>&1

    release_stub "$CANARY_BARRIER"
    end="$(await_brief "$id" 'succeeded*' 300)" && ok 'the canary task settles' ||
        bad 'the canary task settles' "status|attempts|count|claimSeq|reason: $end"
}

canary_cleanup() {
    local restored
    if [ -n "$canary_saved" ]; then
        kubectl patch secret "$CANARY_SECRET" -n "$NAMESPACE" --request-timeout=20s --type merge \
            -p "{\"data\":$canary_saved}" >/dev/null 2>&1
        restored="$(kubectl get secret "$CANARY_SECRET" -n "$NAMESPACE" --request-timeout=20s -o jsonpath='{.data}' 2>/dev/null)"
        [ "$restored" = "$canary_saved" ] && ok 'the runner credentials Secret is as it was' ||
            bad 'the runner credentials Secret is as it was' "data: ${restored:-unread}"
    fi
    commit_plan canary-restore '' && ok 'the plan is removed again' || bad 'the plan is removed again' 'the plan pod did not commit'
    if [ -n "$canary_job" ]; then
        kubectl delete jobs -l "factory.job=$canary_job,app.kubernetes.io/instance=$RELEASE" -n "$NAMESPACE" \
            --request-timeout=20s --ignore-not-found --wait=false >/dev/null 2>&1
    fi
}

canary_run
canary_cleanup
fi
