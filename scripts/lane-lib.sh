# The harness scripts/test-jobs.sh and scripts/test-k8s.sh share: phase timing, the ok/bad verdicts,
# the evidence bundle written on the first FAIL, and the acceptance helpers. Sourced once each lane
# has set TIMINGS_FILE, CHECKS_FILE, pass and fail. Pinned by driver/test/lane-lib.test.ts and
# driver/test/lane-stubs.test.ts.
#
# A lane may define lane_collect_evidence <dir> before its first check: it adds that lane's own
# state (containers or pods, the job rows) to the bundle. It is diagnostics, never a verdict.

phase_name=''
phase_started=$SECONDS
check_started=$SECONDS
lane_started=$SECONDS

end_phase() {
    [ -n "$phase_name" ] || return 0
    local elapsed=$((SECONDS - phase_started))
    printf '[timing] %s: %ss\n' "$phase_name" "$elapsed"
    printf '%s\t%s\n' "$phase_name" "$elapsed" >>"$TIMINGS_FILE"
    phase_name=''
}

begin_phase() {
    end_phase
    phase_name="$1"
    phase_started=$SECONDS
    check_started=$SECONDS
}

check_timing() { # check_timing <ok|FAIL> <name>
    printf '%s\t%s\t%s\t%s\n' "$phase_name" "$((SECONDS - check_started))" "$1" "$2" >>"$CHECKS_FILE"
    check_started=$SECONDS
}

lane_evidence() { # lane_evidence <check name> <message> — the bundle for the first FAIL: artifacts/<lane>/evidence-<phase>/
    local dir="${LANE_EVIDENCE_ROOT:-$(dirname "$TIMINGS_FILE")}/evidence-${phase_name:-none}"
    mkdir -p "$dir" 2>/dev/null || return 0
    {
        printf 'phase\t%s\ncheck\t%s\nat\t%s\n\n' "${phase_name:-none}" "$1" "$(date -u +%FT%TZ)"
        printf '%s\n' "$2"
    } >"$dir/failure.txt" 2>&1
    cp "$CHECKS_FILE" "$dir/checks.tsv" 2>/dev/null
    if type lane_collect_evidence >/dev/null 2>&1; then
        lane_collect_evidence "$dir" >"$dir/collect.log" 2>&1 || true
    fi
    printf '     evidence: %s\n' "$dir"
}

ok() {
    check_timing ok "$1"
    printf 'ok   %s\n' "$1"
    pass=$((pass + 1))
}

bad() {
    check_timing FAIL "$1"
    printf 'FAIL %s\n     %s\n' "$1" "${2:0:400}"
    if [ -z "${lane_evidence_taken:-}" ]; then
        lane_evidence_taken=1
        lane_evidence "$1" "${2:-}"
    fi
    fail=$((fail + 1))
}

lane_tree_snapshot() { # lane_tree_snapshot <checkout> — its git status, sorted; non-zero with git's error when unreadable
    local out
    if ! out="$(git -C "$1" status --porcelain=v1 --untracked-files=all 2>&1)"; then
        printf '%s\n' "$out"
        return 1
    fi
    [ -z "$out" ] || printf '%s\n' "$out" | LC_ALL=C sort
}

lane_tree_check() { # lane_tree_check <check name> <checkout> <before file> <before status> — FAIL on entries new since the snapshot
    local after new
    if [ "$4" != 0 ]; then
        after="$(cat "$3" 2>&1)"
        bad "$1" "could not read the checkout's git status before the run: ${after:0:300}"
        return
    fi
    if ! after="$(lane_tree_snapshot "$2")"; then
        bad "$1" "could not read the checkout's git status after the run: ${after:0:300}"
        return
    fi
    new="$(printf '%s\n' "$after" | LC_ALL=C comm -13 "$3" -)"
    if [ -z "$new" ]; then
        ok "$1"
    else
        bad "$1" "the run left new entries in the checkout: ${new:0:300}"
    fi
}

expect_contains() { # expect_contains <name> <haystack> <needle>
    case "$2" in
    *"$3"*) ok "$1" ;;
    *) bad "$1" "wanted substring '$3' in: ${2:0:200}" ;;
    esac
}

expect_not_contains() { # expect_not_contains <name> <haystack> <needle>
    case "$2" in
    *"$3"*) bad "$1" "did not want '$3' in: ${2:0:200}" ;;
    *) ok "$1" ;;
    esac
}

lane_check() { # lane_check <name> <got> <want> -> ok when the read equals the want; an empty, ? or unread answer fails, never passes
    case "$2" in
    '' | '?' | unread*) bad "$1" "unconfirmed read: '$2'" ;;
    *)
        if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "got '$2', want '$3'"; fi
        ;;
    esac
}

lane_atleast() { # lane_atleast <name> <got> <min> -> ok when the read is a number of at least <min>
    case "$2" in
    '' | *[!0-9]*) bad "$1" "unconfirmed read: '$2'" ;;
    *)
        if [ "$2" -ge "$3" ]; then ok "$1"; else bad "$1" "got $2, want at least $3"; fi
        ;;
    esac
}

lane_data() { # lane_data <json> <dotted.path> -> the value at the path (the CLI's --json envelope keeps it under data); empty when absent or not JSON
    node -e 'try { let v = JSON.parse(process.argv[1]); for (const k of process.argv[2].split(".")) v = v?.[k]; process.stdout.write(v === undefined || v === null ? "" : String(v)); } catch {}' "$1" "$2"
}

lane_usage_totals() { # lane_usage_totals [poll seconds] [deadline seconds, default 90] -> telemetry.usage.totals of a /api/stats snapshot fetched after this call began (the cache answers the old one first), as one JSON line, only when it is a usable block (known state, numeric-or-null tokens, numeric counts); non-zero at the deadline
    local since out until
    since="$(node -e 'process.stdout.write(new Date().toISOString())')"
    until=$(($(date +%s) + ${2:-90}))
    while [ "$(date +%s)" -lt "$until" ]; do
        out="$(api GET '/api/stats?range=all')"
        if [ "${out%%$'\t'*}" = 200 ]; then
            node -e '
const p = JSON.parse(process.argv[1]);
if (!(p.meta.fetchedAt > process.argv[2])) process.exit(3);
const t = p.telemetry.usage.totals;
// A usable block: a known state, per-type tokens each a finite number (zero counts) or null (unmeasured), finite counts.
const num = (v) => typeof v === "number" && Number.isFinite(v);
const obj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const tokens = obj(t) && obj(t.tokens) ? Object.values(t.tokens) : [];
if (!obj(t) || !["measured", "unmeasured", "unavailable"].includes(t.state) || tokens.length === 0 ||
    !tokens.every((v) => v === null || num(v)) || !obj(t.counts) ||
    !["sessions", "runs", "tasks"].every((k) => num(t.counts[k]))) process.exit(4);
process.stdout.write(JSON.stringify(t));' "${out#*$'\t'}" "$since" 2>/dev/null && return 0
        fi
        sleep "${1:-2}"
    done
    return 1
}

lane_allowance_sql() { # lane_allowance_sql <org> -> the one statement behind the allowance reads: "<tokens>|<bytes>" (server/src/db/plan-allowances.ts, replay chunks exempt)
    printf "select (select coalesce(sum(u.tokens), 0) from org_token_usage u where u.org_id = '%s' and u.day >= coalesce((select (p.period_start at time zone 'UTC')::date from org_plan p where p.org_id = '%s' and p.period_start <= now() and (p.period_end is null or p.period_end > now())), date_trunc('month', now() at time zone 'UTC')::date))::text || '|' || ((select coalesce(sum(size_bytes), 0) from input_attachment where org_id = '%s' and state in ('pending', 'ready', 'bound')) + (select coalesce(sum(length), 0) from artifact_chunk where org_id = '%s' and not (root_job_id = any(array(select id::text from job where org_id = '%s' and is_replay)))))::text" "$1" "$1" "$1" "$1" "$1"
}

lane_allowance_read() { # lane_allowance_read <name> <got> -> ok when the read is exactly "<digits>|<digits>"; anything else is an unconfirmed read
    if [[ "$2" =~ ^[0-9]+\|[0-9]+$ ]]; then ok "$1"; else bad "$1" "unconfirmed read: '${2:0:200}'"; fi
}

lane_allowance_unchanged() { # lane_allowance_unchanged <name> <before> <after> -> ok only when both reads are well formed and equal
    if [[ "$2" =~ ^[0-9]+\|[0-9]+$ && "$3" =~ ^[0-9]+\|[0-9]+$ ]]; then lane_check "$1" "$3" "$2"; else bad "$1" "unconfirmed read: before '${2:0:100}', after '${3:0:100}'"; fi
}

# --- the acceptance helpers both lanes' acceptance phases share ---------------------------------

acc_poll() { # acc_poll <want> <seconds> <function> [arg...] -> the function's last answer, once it equals <want> or the time is up
    # A read that failed on a loaded host answers "unread" or nothing and is asked again; only the last answer is judged.
    local want="$1" until=$(($(date +%s) + $2)) got=''
    shift 2
    while :; do
        got="$("$@")"
        [ "$got" = "$want" ] && break
        [ "$(date +%s)" -lt "$until" ] || break
        sleep "${ACC_POLL_EVERY:-3}"
    done
    printf '%s' "$got"
}

acc_until() { # acc_until <seconds> <command> [arg...] -> 0 once the command succeeds, 1 when the deadline passes; asked every second
    # Wall-clock seconds, not a count of polls: a slow docker or board answer spends the deadline, never extends it.
    # The command runs in this shell, so it may set the variables its caller reads afterwards.
    local until=$(($(date +%s) + $1))
    shift
    while :; do
        "$@" && return 0
        [ "$(date +%s)" -lt "$until" ] || return 1
        sleep "${ACC_UNTIL_EVERY:-1}"
    done
}

acc_transcript() { # acc_transcript <board base> <id> <session> <first> <last> [lossy] -> "exact" when the job's artifact read is records first..last, whole
    # Every page of the read, followed by cursor; the streams must be complete, the chunks gapless from the
    # byte where record <first> starts, and the text exactly those records. Anything else says why;
    # a read that did not answer 200 with a well-formed body says "unread: ..." and is never "no transcript".
    node "$(dirname "${BASH_SOURCE[0]}")/acceptance-transcript.mjs" "$1/api/jobs/$2/artifacts" "$3" "$4" "$5" "${6-}"
}

acc_stored_short() { # acc_stored_short <board base> <id> <session> <first> <last> -> "short" only when the store is confirmed to hold fewer than records first..last
    node "$(dirname "${BASH_SOURCE[0]}")/acceptance-transcript.mjs" "$1/api/jobs/$2/artifacts" "$3" "$4" "$5" before-loss
}

acc_job_read() { # acc_job_read <board base> <id> <brief|session|cause> -> the validated value, or "unread: <why>"
    # "brief" is "status|attempts|interruptions|first claimSeq|first reason". A non-200, a body that is not a
    # job object or a field of the wrong shape says "unread"; it is never a value a check can pass on.
    node "$(dirname "${BASH_SOURCE[0]}")/acceptance-job.mjs" GET "$1/api/jobs/$2" "$3"
}

acc_post_id() { # acc_post_id <board base> <path> [json] -> the new job's id, empty unless the board answered 201 with one
    # Why not, in $work/acc-post.refusal. Callers read $work from their lane.
    local out
    out="$(node "$(dirname "${BASH_SOURCE[0]}")/acceptance-job.mjs" POST "$1$2" id "${3-}")"
    case "$out" in
    unread:* | refused:*) printf '%s' "$out" >"$work/acc-post.refusal" ;;
    *) printf '%s' "$out" ;;
    esac
}

# --- HTTP and JSON through one long-lived node helper (scripts/lane-api.mjs) -----------------------
# lane_api_start runs once, in the lane's own shell, before the first api/field call; lane_api_stop in
# its cleanup. A call is a request file and a private fifo: the helper answers into "<file>.out" and
# says "done" on the fifo, so concurrent callers (subshells, workers) never read each other's answers.

lane_api_start() {
    LANE_API_DIR="$(mktemp -d)" || return 1
    mkfifo "$LANE_API_DIR/requests" || return 1
    exec 9<>"$LANE_API_DIR/requests"
    node "$(dirname "${BASH_SOURCE[0]}")/lane-api.mjs" "$LANE_API_DIR/requests" &
    LANE_API_PID=$!
}

lane_api_stop() {
    if [ -n "${LANE_API_PID:-}" ]; then
        kill "$LANE_API_PID" 2>/dev/null
        wait "$LANE_API_PID" 2>/dev/null
    fi
    [ -n "${LANE_API_DIR:-}" ] && rm -rf "$LANE_API_DIR"
    LANE_API_PID=''
    LANE_API_DIR=''
}

lane_is_uuid() { # lane_is_uuid <value> -> 0 when it is a uuid; no pipeline, so no reader quits before EOF under pipefail
    [[ "$1" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]
}

lane_scrub_secret() { # lane_scrub_secret <file> <secret> -> the file with every occurrence of the secret replaced by ***
    [ -n "$2" ] || return 0
    LANE_SCRUB="$2" awk '{ while ((i = index($0, ENVIRON["LANE_SCRUB"])) > 0) $0 = substr($0, 1, i - 1) "***" substr($0, i + length(ENVIRON["LANE_SCRUB"])); print }' "$1" >"$1.scrub" &&
        mv "$1.scrub" "$1"
}

lane_call() { # lane_call <op> <arg...> -> the helper's answer, "000<TAB>helper ..." when it is not running or does not answer
    local req
    if [ -z "${LANE_API_DIR:-}" ] || ! kill -0 "$LANE_API_PID" 2>/dev/null; then
        printf '000\tlane api helper is not running'
        return 0
    fi
    req="$(mktemp "$LANE_API_DIR/req.XXXXXX")" || return 1
    mkfifo "$req.resp" || return 1
    printf '%s\0' "$@" >"$req"
    printf '%s\n' "$req" >&9
    # Read-write, so the open never blocks on a helper that has died; the deadline outlasts the helper's own 10 s fetch timeout.
    if IFS= read -r -t 30 _ <>"$req.resp"; then
        cat "$req.out"
    else
        printf '000\tlane api helper did not answer'
    fi
    rm -f "$req" "$req.out" "$req.resp"
}

api() { # api METHOD PATH [json] -> "<status>\t<body>"; BASE and AUTH_HEADER come from the environment
    lane_call api "$BASE" "$1" "$2" "${3:-}" "${AUTH_HEADER:-}"
}

field() { # field <json> <key>
    lane_call field "$1" "$2"
}

# Every executor selects a provider connection, and the claim replaces the runner's model env with the
# connection's key and endpoint (applyConnectionLayer), so the connection carries the scripted model's
# address. scripts/lane-connection.mjs is the one implementation (one connection per endpoint and scope, reused by retries); the token is AUTH_HEADER or FACTORY_TOKEN.
lane_connection_id() { # lane_connection_id <baseUrl> [org|personal] -> the id of the anthropic connection at <baseUrl>, created once, key fake-key
    node "$REPO/scripts/lane-connection.mjs" connection "$BASE" "$1" "${2:-org}"
}

lane_executors_json() { # lane_executors_json <connection id> [opencode [config json]] -> the PUT /api/workspace/executors body
    node "$REPO/scripts/lane-connection.mjs" executors "$@"
}

lane_store_executors() { # lane_store_executors <org|personal> <baseUrl> [opencode [config json]] -> "<status>\t<body>" of the PUT, after creating the connection
    local scope="$1" base_url="$2" conn
    shift 2
    conn="$(lane_connection_id "$base_url" "$scope" 2>&1)" || {
        printf '000\t%s' "$conn"
        return 1
    }
    api PUT /api/workspace/executors "$(lane_executors_json "$conn" "$@")"
}

lane_kill_pod_hard() { # lane_kill_pod_hard <pod> [kubectl args...] -> kubectl's status; no grace, forced, bounded
    kubectl delete pod "$@" -n "$NAMESPACE" --grace-period=0 --force --wait=false --request-timeout=20s >/dev/null 2>&1
}
lane_kill_pid_hard() { kill -KILL "$1" 2>/dev/null; } # lane_kill_pid_hard <pid> -> kill's status; no chance to clean up
