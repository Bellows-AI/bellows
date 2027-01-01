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
# Part C: a repository task as the caller (it waits within its run, and reads `sourceChanged` yes after an edit and no after none), a
# subtask that ends with the run that asked while the parent gets no run of its own, delegation (the same create_task is made with
# it on and refused with it off, while the subtask starts either way), and the parent's relay, which the subtask is refused at the
# parent's address. A driver with one slot (the end of the phase): a coordinator starts two subtasks, an ordinary task queued
# beside it waits, the subtasks run one after the other on the coordinator's slot, and the ordinary task starts after it.
# A question below a coordinator: a coordinator starts an ordinary task and ends its run; the
# task asks (scripts/fake-model-endpoint.mjs --ask) and waits; the board starts the coordinator again with a follow-up that names
# the task and the question; that run lists the questions and answers one; the task goes on with the answer and succeeds.
# The board's tools are called by the scripted model itself (mcp__bellows__*), never from Bash: a tool's environment has no relay key.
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
st_await_stop_marker() { # st_await_stop_marker <job id> <seconds> -> success once the stop marker (FACTORY_STOP_MARKER, /tmp/factory-stop) is in the run's agent container
    local until=$(($(date +%s) + $2)) c
    while [ "$(date +%s)" -lt "$until" ]; do
        for c in $(docker ps -q --filter "label=factory.job=$1" --filter 'label=factory.role=agent' 2>/dev/null); do
            docker exec --user 1000 "$c" sh -c 'test -e /tmp/factory-stop' >/dev/null 2>&1 && return 0
        done
        sleep 1
    done
    return 1
}
st_await_stop() { # st_await_stop <job id> <seconds> -> success once the driver has taken the stop of that run
    local until=$(($(date +%s) + $2))
    while [ "$(date +%s)" -lt "$until" ]; do
        grep -F "job $1: stop requested" "$work/driver.log" >/dev/null 2>&1 && return 0
        sleep 1
    done
    return 1
}
st_drop_executors() { # st_drop_executors -> deletes this phase's executors and their connections: an organization holds 10 and 20 at most, and a later phase stores its own
    local path answer
    answer="$(api GET /api/org/executors)"
    # Each executor before its connection, which cannot be deleted while an executor selects it.
    for path in $(body "$answer" | node -e '
        let s = "";
        process.stdin.on("data", (d) => (s += d)).on("end", () => {
            const mine = JSON.parse(s).executors.filter((e) => e.name.startsWith("st-"));
            const connections = new Set(mine.map((e) => e.providerConnectionId).filter(Boolean));
            for (const e of mine) console.log(`/api/org/executors/${e.id}`);
            for (const id of connections) console.log(`/api/provider-connections/${id}`);
        });'); do
        answer="$(api DELETE "$path")"
        case "$(status "$answer")" in 2??) ;; *) echo "subtasks: $path was not deleted: $answer" >&2 ;; esac
    done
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
st_advance() { # st_advance <subject> [repo] -> the sha of a new commit on the origin's main (the lane's repository, or [repo]); empty when it did not land
    lane_origin lane_run '
        set -e
        rm -rf /tmp/st && git clone -q "$1" /tmp/st
        git -C /tmp/st -c user.name=lane -c user.email=lane@localhost commit -q --allow-empty -m "$2"
        git -C /tmp/st push -q origin HEAD:main
        git -C /tmp/st rev-parse HEAD' "/origins/${2:-$SMOKE_REPO}.git" "$1" 2>/dev/null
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
st_extra_runs() { # st_extra_runs <root job id> -> how many runs the thread has besides its root; "unread" when that could not be read
    local n
    n="$(compose exec -T postgres psql -U factory -d "$DB" -Atc "select count(*) from job where root_job_id = '$1' and id <> '$1'" 2>/dev/null)" || n=''
    case "$n" in '' | *[!0-9]*) printf unread ;; *) printf '%s' "$n" ;; esac
}
st_no_wake() { # st_no_wake <name> <root job id> -> ok when, after three passes of the wake loop (5 s each), the thread has no run but its own
    # Until migration 209 a settled subtask woke its asker with a run of its own. An unread count is a failure, never a pass.
    sleep 20
    lane_check "$1" "$(st_extra_runs "$2")" 0
}
st_task() { # st_task <command> <executor> -> a task on the lane's repository, recorded for teardown
    local payload id
    payload="$(node -e 'process.stdout.write(JSON.stringify({ command: process.argv[1], executor: process.argv[2], executorScope: "org", repo: process.argv[3] }))' "$1" "$2" "$SMOKE_REPO")"
    id="$(field "$(body "$(api POST /api/jobs "$payload")")" id)"
    printf '%s\n' "$id" >>"$work/created-jobs"
    printf '%s' "$id"
}
st_nonempty() { # st_nonempty <name> <value> -> ok only for a value that was read: the address a refusal is tried at must exist
    case "$2" in
    '' | unread* | undefined | 'no address')
        bad "$1" "unconfirmed read: '$2'"
        return
        ;;
    esac
    ok "$1"
}
st_bash() { # st_bash <command> -> a scripted Bash step
    node -e 'process.stdout.write(JSON.stringify({ tool: "Bash", input: { command: process.argv[1], timeout: 590000, description: "lane" } }))' "$1"
}
st_mcp() { # st_mcp <tool of the board> <json input> -> a scripted step that calls mcp__bellows__<tool> itself
    node -e 'process.stdout.write(JSON.stringify({ tool: "mcp__bellows__" + process.argv[1], input: JSON.parse(process.argv[2]) }))' "$1" "$2"
}
st_search() { # st_search <tool of the board>... -> the step that loads those tools; the endpoint passes over it when the CLI already lists them
    node -e 'process.stdout.write(JSON.stringify({ tool: "ToolSearch", input: { query: "select:" + process.argv.slice(1).map((n) => "mcp__bellows__" + n).join(","), max_results: 10 } }))' "$@"
}
st_script() { # st_script <step json>... -> the scripted model's --steps; a step may name `{{uuid:N}}`, the id the result of step N holds
    node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1).map((s) => JSON.parse(s))))' "$@"
}
st_start_input() { # st_start_input <executor|-> <repo|-> <command> -> the input of start_subtask, with a key of its own
    node -e 'const [executor, repo, command] = process.argv.slice(1);
        process.stdout.write(JSON.stringify({ command, idempotencyKey: "lane-st-" + Math.random().toString(36).slice(2) + Date.now(),
            ...(executor === "-" ? {} : { executor, executorScope: "org" }), ...(repo === "-" ? {} : { repo }) }))' "$@"
}
st_create_input() { # st_create_input <executor> <command> [repo] -> the input of create_task
    node -e 'const [executor, command, repo] = process.argv.slice(1);
        process.stdout.write(JSON.stringify({ command, executor, executorScope: "org", ...(repo ? { repo } : {}), idempotencyKey: "lane-st-" + Math.random().toString(36).slice(2) + Date.now() }))' "$@"
}
st_subtasks_of() { # st_subtasks_of <root job id> -> the roots of its subtasks, oldest first; nothing when none or when the read failed
    compose exec -T postgres psql -U factory -d "$DB" -Atc "select id from job where orchestrator_root_job_id = '$1' and source_root_job_id is not null and id = root_job_id order by created_at, id" 2>/dev/null
}
st_await_subtasks() { # st_await_subtasks <root job id> <count> <seconds> -> its subtasks' ids once there are that many; what there is at the end
    local until=$(($(date +%s) + $3)) ids=""
    while :; do # reads at least once: the limit is checked after the look
        ids="$(st_subtasks_of "$1")"
        [ "$(printf '%s\n' "$ids" | grep -c .)" -ge "$2" ] && break
        [ "$(date +%s)" -lt "$until" ] || break
        sleep 1
    done
    printf '%s' "$ids"
}
st_await_subtask() { # st_await_subtask <root job id> <seconds> -> the id of its first subtask, from the board; empty when none came
    st_await_subtasks "$1" 1 "$2" | sed -n 1p
}
st_steps_json() { # st_steps_json <port> -> what the scripted endpoint saw come back, or "unread"
    curl -s --max-time 5 "http://127.0.0.1:$1/steps" 2>/dev/null || printf unread
}
st_steps_seen() { # st_steps_seen <port> -> the results of the model's tool calls, one short line, for a failure's evidence
    st_steps_json "$1" | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).results.map((r)=>(r.isError?"ERR ":"")+String(r.text).replace(/\n/g," ").slice(0,120)).join(" | "))}catch{process.stdout.write("steps unread")}})'
}
st_step_result() { # st_step_result <port> <n> <what: error|field:<path>|uuid> -> that of the result of step n; "unread" when it is not there
    st_steps_json "$1" | node -e '
        const [n, what] = process.argv.slice(1);
        let s = "";
        process.stdin.on("data", (d) => (s += d)).on("end", () => {
            try {
                const r = JSON.parse(s).results.find((x) => x.id === "toolu_" + n);
                if (!r) return process.stdout.write("unread");
                if (what === "error") return process.stdout.write(String(r.isError));
                if (what === "text") return process.stdout.write(String(r.text));
                if (what === "code") return process.stdout.write(/\b[A-Z]+(?:_[A-Z]+)+\b/.exec(r.text)?.[0] ?? "unread");
                if (what === "uuid") return process.stdout.write(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(r.text)?.[0] ?? "unread");
                // The tool answers a sentence and then its data as JSON: the data is the first brace that parses to the end.
                let data;
                for (let i = r.text.indexOf("{"); i >= 0 && data === undefined; i = r.text.indexOf("{", i + 1)) {
                    try { data = JSON.parse(r.text.slice(i)); } catch {}
                }
                let v = data;
                for (const key of what.slice(6).split(".")) v = v === undefined || v === null ? undefined : v[key];
                process.stdout.write(v === undefined ? "unread" : String(v));
            } catch { process.stdout.write("unread"); }
        });' "$2" "$3"
}
st_step_error() { st_step_result "$1" "$2" error; }
st_step_text() { st_step_result "$1" "$2" text; } # the whole text of a result, a refusal's words included
st_step_code() { st_step_result "$1" "$2" code; } # the first code a refusal's text names, whatever the CLI puts before it: "DELEGATION_DISABLED: ..."
st_step_uuid() { st_step_result "$1" "$2" uuid; }
st_step_field() { st_step_result "$1" "$2" "field:$3"; }
st_await_step() { # st_await_step <port> <n> <seconds> -> success once the result of step n came back
    local until=$(($(date +%s) + $3))
    while :; do # reads at least once: the limit is checked after the look
        [ "$(st_step_error "$1" "$2")" != unread ] && return 0
        [ "$(date +%s)" -lt "$until" ] || break
        sleep 1
    done
    return 1
}
st_ask_model() { # st_ask_model <label> -> the scripted model of the question mode on $LANE_HOST; sets st_fake_pid and st_fake_port
    node scripts/fake-model-endpoint.mjs --ask >"$work/fake-st-$1.port" &
    st_fake_pid=$!
    lane_endpoint_started "$st_fake_pid"
    for _ in $(seq 1 40); do
        [ -s "$work/fake-st-$1.port" ] && break
        sleep 0.25
    done
    st_fake_port="$(cat "$work/fake-st-$1.port")"
}
st_psql() { # st_psql <sql> -> one value from the board's database; "unread" when the read failed, never an empty answer
    local out
    out="$(compose exec -T postgres psql -U factory -d "$DB" -Atc "$1" 2>/dev/null)" || out=''
    [ -n "$out" ] && printf '%s' "$out" || printf unread
}
st_await_extra_runs() { # st_await_extra_runs <root job id> <count> <seconds> -> the number of runs besides the root once it is at least count; what there is at the end
    local until=$(($(date +%s) + $3)) n=unread
    while :; do # reads at least once: the limit is checked after the look
        n="$(st_extra_runs "$1")"
        case "$n" in unread) ;; *) [ "$n" -ge "$2" ] && break ;; esac
        [ "$(date +%s)" -lt "$until" ] || break
        sleep 1
    done
    printf '%s' "$n"
}
st_await_idle() { # st_await_idle <root job id> <seconds> -> success once no run of the thread is queued or running; an unread count never counts as idle
    local until=$(($(date +%s) + $2)) n
    while :; do # reads at least once: the limit is checked after the look
        n="$(st_psql "select count(*) from job where root_job_id = '$1' and status in ('queued','running')")"
        [ "$n" = 0 ] && return 0
        [ "$(date +%s)" -lt "$until" ] || break
        sleep 1
    done
    return 1
}
st_await_question() { # st_await_question <job id> <seconds> -> `true` once the task's question is on the board and no person answered it; the last value read otherwise
    # The board may have started the coordinator, which answers, before this reads the row: only who answered is judged, never `pending`.
    local until=$(($(date +%s) + $2)) value=unread
    while :; do # reads at least once: the limit is checked after the look
        value="$(st_psql "select (answered_by is null)::text from job_question where job_id = '$1' order by asked_at limit 1")"
        case "$value" in true | false) break ;; esac
        [ "$(date +%s)" -lt "$until" ] || break
        sleep 1
    done
    printf '%s' "$value"
}
st_revision() { # st_revision <job id> <seconds> -> the start revision the board recorded for it, once it is a commit; "unread" at the end
    local until=$(($(date +%s) + $2)) value=unread
    while :; do # reads at least once: the limit is checked after the look
        value="$(st_psql "select start_revision from job where id = '$1'")"
        st_is_sha "$value" && break
        value=unread
        [ "$(date +%s)" -lt "$until" ] || break
        sleep 1
    done
    printf '%s' "$value"
}
st_origin_ref() { # st_origin_ref <repo> <ref> -> the commit of a ref on the origin, read in one command; "unread" when it could not be read
    local out
    out="$(lane_origin lane_run 'git -C "$1" rev-parse --verify -q "$2"' "/origins/$1.git" "$2" 2>/dev/null)" || out=''
    if st_is_sha "$out"; then printf '%s' "$out"; else printf unread; fi
}
st_origin_blob() { # st_origin_blob <repo> <ref> <path> -> the text of a file at a ref of the origin; "unread" when it could not be read
    local out
    out="$(lane_origin lane_run 'git -C "$1" show "$2:$3"' "/origins/$1.git" "$2" "$3" 2>/dev/null)" || out=''
    printf '%s' "${out:-unread}"
}
st_gates_of() { # st_gates_of <the text of a .bellows.yaml> -> "no", "yes: <gate names>", or "unread" when the text does not parse
    node -e 'try {
        const parsed = require("yaml").parse(process.argv[1]);
        if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) throw new Error("not a plan");
        const plan = parsed ?? {};
        const gates = [...(Array.isArray(plan.environment?.gates) ? plan.environment.gates : []), ...(Array.isArray(plan.gates) ? plan.gates : [])];
        process.stdout.write(gates.length === 0 ? "no" : "yes: " + gates.map((g) => g?.name ?? "?").join(", "));
    } catch { process.stdout.write("unread"); }' "$1"
}
st_origin_declares_gate() { # st_origin_declares_gate <repo> -> "no" (no file, or a file without gates), "yes: <names>", or "unread" when the origin or the file could not be read
    local raw
    raw="$(lane_origin lane_run 'git -C "$1" rev-parse --verify -q main >/dev/null || { echo unread; exit 0; }
        if git -C "$1" cat-file -e main:.bellows.yaml 2>/dev/null; then echo present; git -C "$1" show main:.bellows.yaml || echo unread; else echo absent; fi' "/origins/$1.git" 2>/dev/null)" || raw=''
    case "$raw" in
    absent) printf no ;;
    present) printf no ;;
    present$'\n'*) st_gates_of "${raw#present$'\n'}" ;;
    *) printf unread ;;
    esac
}
ST_SECOND_REPO='factory-smoke/second'
st_second_repo() { # st_second_repo -> a second repository on the origin volume with a tracked file, selected for the member; its tip, else "unread"
    local tip
    tip="$(lane_origin lane_run '
        set -e
        git init -q --bare -b main "/origins/$1.git"
        rm -rf /tmp/st2 && git init -q -b main /tmp/st2
        printf "second\n" >/tmp/st2/second.txt
        git -C /tmp/st2 add second.txt
        git -C /tmp/st2 -c user.name=lane -c user.email=lane@localhost commit -q -m "a tracked file of the second repository"
        git -C /tmp/st2 push -q "/origins/$1.git" HEAD:main
        git -C /tmp/st2 rev-parse HEAD' "$ST_SECOND_REPO" 2>/dev/null)" || tip=''
    st_is_sha "$tip" || { printf unread; return; }
    compose exec -T postgres psql -U factory -d "$DB" -q -v ON_ERROR_STOP=1 -c \
        "insert into session_branch (org_id, agent, session_id, repo, branch, first_seen, last_seen)
         values ('$member_org', 'claude-code', 'test-jobs-fixture-second', '$ST_SECOND_REPO', 'main', now(), now()) on conflict do nothing" >/dev/null 2>&1 || { printf unread; return; }
    printf '%s' "$tip"
}
st_kv() { # st_kv <text> <key> -> the value of `key=value` in a text of such words; "unread" when it is not there
    local out
    out="$(printf '%s' "$1" | tr ' ' '\n' | sed -n "s/^$2=//p" | sed -n 1p)"
    printf '%s' "${out:-unread}"
}
ST_CASE_IDS=''
st_known() { # st_known <job id> -> remembers a task of the running case, for its end and for a failure's evidence
    lane_is_uuid "$1" || return 0
    case " $ST_CASE_IDS " in *" $1 "*) return 0 ;; esac
    ST_CASE_IDS="$ST_CASE_IDS $1"
    printf '%s\n' "$1" >>"$work/created-jobs"
}
st_case_state() { # st_case_state -> the status of every task of the case on one line
    local id out=''
    for id in $ST_CASE_IDS; do out="$out ${id%%-*}=$(st_psql "select status from job where id = '$id'")"; done
    printf 'tasks:%s' "${out:- none}"
}
st_evidence() { # st_evidence <scripted model port>... -> what the models saw and the statuses of the case, for a failure
    local port out=''
    for port in "$@"; do out="$out [$port: $(st_steps_seen "$port")]"; done
    printf '%s; %s' "$out" "$(st_case_state)"
}
st_check() { # st_check <name> <got> <want> <port>... -> lane_check, and what the models saw when it fails
    local name="$1" got="$2" want="$3"
    shift 3
    case "$got" in
    '' | '?' | unread*) bad "$name" "unconfirmed read: '$got'; $(st_evidence "$@")" ;;
    "$want") ok "$name" ;;
    *) bad "$name" "got '$got', want '$want'; $(st_evidence "$@")" ;;
    esac
}
# The words of the board's refusals, which both executors' lanes match (server/src/routes/route-guards.ts, job-handlers-subtask.ts).
ST_SIBLING_TEXT='A task may read only itself and the tasks it started.'
st_own_repo_text() { # st_own_repo_text <own repo> -> `FORBIDDEN: ` and the whole sentence of a create in another repository
    printf 'FORBIDDEN: A task with a repository starts tasks and subtasks only in its own repository: pass repo "%s". Work in another repository, or without one, belongs to a task without a repository: say so in your answer to the person.' "$1"
}
st_check_refusal() { # st_check_refusal <name> <port> <step> <sentence> -> ok only when the call came back as an error holding the sentence
    local error text
    error="$(st_step_error "$2" "$3")"
    text="$(st_step_text "$2" "$3")"
    case "$error" in
    true)
        case "$text" in
        *"$4"*)
            ok "$1"
            ;;
        *) bad "$1" "an error, but not the board's sentence: ${text:0:300}" ;;
        esac
        ;;
    false) bad "$1" "the call came back: ${text:0:300}" ;;
    *) bad "$1" "unconfirmed read: '$error'; $(st_evidence "$2")" ;;
    esac
}
st_case_end() { # st_case_end <root job id> <model pid>... -> on every way out of a case: stops what is left, waits, then stops the models and drops the executors
    local root="$1" pid id left list=''
    shift
    if lane_is_uuid "$root"; then
        # The tasks of the case are read from the board by its root, at any depth: an early exit has not recorded the ones below.
        # A read that failed adds none, and the ids known so far stay.
        for id in $(st_psql "with recursive t as (select id from job where id = '$root' union select j.id from job j join t on j.orchestrator_root_job_id = t.id or j.source_root_job_id = t.id or j.root_job_id = t.id) select id from t"); do
            st_known "$id"
        done
        st_known "$root"
        for id in $ST_CASE_IDS; do list="$list'$id',"; done
        left="$(st_psql "select count(*) from job where (id in (${list%,}) or root_job_id in (${list%,})) and status in ('queued','running')")"
        if [ "$left" != 0 ]; then
            # An unread count stops too. Every hold of the case is released around the stop, or a stopped run waits out its step.
            st_release_holds
            api POST "/api/jobs/$root/stop" '{}' >/dev/null
            st_release_holds
            for id in $ST_CASE_IDS; do
                st_await_idle "$id" 120 || echo "subtasks: $id was still running at the end of its case" >&2
            done
        fi
    fi
    for pid in "$@"; do lane_endpoint_stop "$pid"; done
    st_drop_executors
    ST_CASE_IDS=''
}
st_release_holds() { # st_release_holds -> creates every file a task of the case may hold at, in its volume (a task that has none is skipped)
    local id
    for id in $ST_CASE_IDS; do
        lane_use "$id"
        lane_run 'cd /task && : >.lane-st-go && : >.lane-st-go-start && : >.lane-st-go-parent && : >.lane-st-go-coord && : >.lane-goal-sibling' >/dev/null 2>&1
    done
}
st_refused() { # st_refused <name> <report> <key> -> ok only when the file system said it is read-only: another code (EACCES) is another mount
    lane_check "$1" "$(st_json "$2" "$3")" EROFS
}

if ! docker image inspect "$ST_IMAGE" >/dev/null 2>&1; then
    bad 'subtasks: the run starts' "the $ST_IMAGE image is missing — run make runners, or name one in LANE_CLAUDE_IMAGE"
else
    # The run publishes a change (the own case below leaves one), and the publish runs `gh` in the image: the lane's stand-in.
    if lane_gh_image "$ST_IMAGE" "$IMAGE_FINISH-claude"; then
        ST_IMAGE="$IMAGE_FINISH-claude"
        ok 'subtasks: the executor image with the gh stand-in is built'
    else
        bad 'subtasks: the executor image with the gh stand-in is built' "docker build of $IMAGE_FINISH-claude from $ST_IMAGE failed"
    fi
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
    # The model itself calls the board's tools (mcp__bellows__*), as a real agent does: the CLI adds the relay key from its own
    # configuration, and a tool's environment has none, on purpose. The CLI may load them on demand (ToolSearch) or list
    # them at once: every script has the search, which the endpoint passes over in the second case. The subtask's id is read from the board.
    st_model reader1 "$(st_steps "$(st_probe reader /source)")"
    st_reader1_pid="$st_fake_pid"
    st_reader1_port="$st_fake_port"
    st_executor "st-reader1-$ST_TAG" "$st_fake_port" >/dev/null
    st_model coord1 "$(st_script \
        "$(st_bash 'echo v1 >/task/note.txt')" \
        "$(st_search start_subtask)" \
        "$(st_mcp start_subtask "$(st_start_input "st-reader1-$ST_TAG" - 'read /source/note.txt and report')")" \
        "$(st_bash "$(st_probe parent-hold .lane-st-go-coord)")")"
    st_coord1_pid="$st_fake_pid"
    st_coord1_port="$st_fake_port"
    st_made="$(st_executor "st-coord1-$ST_TAG" "$st_fake_port")"
    st_job1="$(st_coordinator 'start a subtask' "st-coord1-$ST_TAG")"
    if ! lane_is_uuid "$st_job1"; then
        bad 'subtasks: a coordinator without a repository is created' "job: $st_job1; executor: $st_made"
    else
        ok 'subtasks: a coordinator without a repository is created'
        lane_use "$st_job1"
        st_sub1="$(st_await_subtask "$st_job1" 240)"
        lane_is_uuid "$st_sub1" && ok 'subtasks: the coordinator started its subtask through the tool' ||
            bad 'subtasks: the coordinator started its subtask through the tool' "$(st_steps_seen "$st_coord1_port"); $(body "$(api GET "/api/jobs/$st_job1")" | cut -c1-300)"
        # The board has the row before the CLI hands the tool's result back to the model.
        st_await_step "$st_coord1_port" 3 60
        lane_check 'subtasks: the tool call succeeded, with the relay key the CLI added' "$(st_step_error "$st_coord1_port" 3)" false
        if lane_is_uuid "$st_sub1"; then
            printf '%s\n' "$st_sub1" >>"$work/created-jobs"
            lane_use "$st_sub1"
            lane_await_file 240 /task/.lane-st-report && ok 'subtasks: the subtask reaches its barrier' ||
                bad 'subtasks: the subtask reaches its barrier' "$(st_steps_seen "$st_reader1_port"); $(body "$(api GET "/api/jobs/$st_sub1")" | cut -c1-300)"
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
        # A settled subtask wakes nobody (migration 209): the thread has no run but its own, however long the loop looks.
        st_no_wake 'subtasks: a settled subtask wakes its coordinator with no run' "$st_job1"
    fi
    lane_endpoint_stop "$st_reader1_pid"
    lane_endpoint_stop "$st_coord1_pid"
    st_drop_executors

    # --- A coordinator that names a repository: a read-only checkout ---------------------------------
    # The fixtures start with an empty commit: a tracked file goes in first, or the checkout has nothing to read.
    st_seeded="$(st_seed)"
    st_is_sha "$st_seeded" && ok 'subtasks: a tracked file is on the origin (control)' ||
        bad 'subtasks: a tracked file is on the origin (control)' "push answered '$st_seeded'"
    st_model reader2 "$(st_steps_resumed "$(st_probe reader "$ST_REPO_DIR")")"
    st_reader2_pid="$st_fake_pid"
    st_reader2_port="$st_fake_port"
    st_executor "st-reader2-$ST_TAG" "$st_fake_port" >/dev/null
    st_model coord2 "$(st_script \
        "$(st_bash 'echo v1 >/task/note.txt')" \
        "$(st_search start_subtask)" \
        "$(st_mcp start_subtask "$(st_start_input "st-reader2-$ST_TAG" "$SMOKE_REPO" 'check the checkout and report')")" \
        "$(st_bash "$(st_probe parent-hold .lane-st-go-coord)")")"
    st_coord2_pid="$st_fake_pid"
    st_made="$(st_executor "st-coord2-$ST_TAG" "$st_fake_port")"
    st_job2="$(st_coordinator 'start a subtask on a repository' "st-coord2-$ST_TAG")"
    if ! lane_is_uuid "$st_job2"; then
        bad 'subtasks: a coordinator that names a repository is created' "job: $st_job2; executor: $st_made"
    else
        lane_use "$st_job2"
        st_sub2="$(st_await_subtask "$st_job2" 240)"
        lane_is_uuid "$st_sub2" || bad 'subtasks: the coordinator started its subtask on a repository' "$(body "$(api GET "/api/jobs/$st_job2")" | cut -c1-300)"
        if ! lane_is_uuid "$st_sub2"; then
            bad 'subtasks: the subtask on a repository was started' "id '$st_sub2'"
        else
            printf '%s\n' "$st_sub2" >>"$work/created-jobs"
            lane_use "$st_sub2"
            lane_await_file 300 /task/.lane-st-report && ok 'subtasks: the subtask on a repository reaches its barrier' ||
                bad 'subtasks: the subtask on a repository reaches its barrier' "$(st_steps_seen "$st_reader2_port"); $(body "$(api GET "/api/jobs/$st_sub2")" | cut -c1-300)"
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
        st_no_wake 'subtasks: a settled subtask of a coordinator that named a repository wakes it with no run' "$st_job2"
    fi
    lane_endpoint_stop "$st_reader2_pid"
    lane_endpoint_stop "$st_coord2_pid"
    st_drop_executors

    # --- A task WITH a repository starts a subtask on its own repository (part C) --------------------
    # The caller waits for the subtask within its run (wait_task, get_task_result: the model calls them) and the lane reads what
    # they answered from the scripted endpoint. The subtask's /source holds the caller's volume (its checkout is
    # /source/<name>). A subtask during which the caller edits a tracked file reads `sourceChanged` yes; one during which
    # nothing is edited reads `no`. A file the lane edited is restored once the result was read, or the run would commit it,
    # push it and open a pull request, which the lane's `gh` stand-in answers.
    ST_REPO_NAME="${SMOKE_REPO##*/}"
    st_repo_case() { # st_repo_case <label> <yes|no> -> one task with a repository, its subtask and what the caller read of it
        local label="$1" edit="$2" j sub port wait_port rep_pid rep_reader_port rep_port task_pid
        st_model "reader-$label" "$(st_steps "$(st_probe reader "/source/$ST_REPO_NAME")")"
        rep_pid="$st_fake_pid"
        rep_reader_port="$st_fake_port"
        st_executor "st-reader-$label-$ST_TAG" "$st_fake_port" >/dev/null
        st_model "task-$label" "$(st_script \
            "$(st_search start_subtask wait_task get_task_result)" \
            "$(st_mcp start_subtask "$(st_start_input "st-reader-$label-$ST_TAG" - 'check my change and report')")" \
            "$(st_bash "$(st_probe parent-hold .lane-st-go-parent)")" \
            "$(st_mcp wait_task '{"taskIds":["{{uuid:2}}"],"budgetSeconds":55}')" \
            "$(st_mcp wait_task '{"taskIds":["{{uuid:2}}"],"budgetSeconds":55}')" \
            "$(st_mcp wait_task '{"taskIds":["{{uuid:2}}"],"budgetSeconds":55}')" \
            "$(st_mcp get_task_result '{"taskId":"{{uuid:2}}"}')" \
            "$(st_bash 'until [ -f /task/.lane-st-go-coord ]; do sleep 1; done')")"
        task_pid="$st_fake_pid"
        port="$st_fake_port"
        st_executor "st-task-$label-$ST_TAG" "$st_fake_port" >/dev/null
        j="$(st_task "start a subtask of a repository task ($label)" "st-task-$label-$ST_TAG")"
        if ! lane_is_uuid "$j"; then
            bad "subtasks: a task with a repository is created ($label)" "job: $j"
        else
            ok "subtasks: a task with a repository is created ($label)"
            lane_use "$j"
            lane_await_file 300 /task/.lane-st-parent && ok "subtasks: the repository task started its subtask and holds ($label)" ||
                bad "subtasks: the repository task started its subtask and holds ($label)" "$(st_steps_seen "$port"); $(body "$(api GET "/api/jobs/$j")" | cut -c1-300)"
            sub="$(st_await_subtask "$j" 120)"
            st_parent="$(st_cat /task/.lane-st-parent)"
            # The controls of the relay check, from the caller's own side: its relay is up and keyed (403 without the key), nothing
            # listens on its relay's port at its own address (refused: the relay is on loopback), and the open test port connects.
            lane_check "subtasks: the caller's own relay refuses a call without the key, control ($label)" "$(st_json "$st_parent" noKey)" 403
            lane_check "subtasks: nothing listens on the relay's port at the caller's address, control ($label)" "$(st_json "$st_parent" selfRelay)" refused
            lane_check "subtasks: the test port at the caller's address connects, control ($label)" "$(st_json "$st_parent" selfControl)" connected
            lane_check "subtasks: the start_subtask call of the model succeeded ($label)" "$(st_step_error "$port" 2)" false
            if ! lane_is_uuid "$sub"; then
                bad "subtasks: the repository task's subtask was started ($label)" "id '$sub'"
            else
                printf '%s\n' "$sub" >>"$work/created-jobs"
                lane_use "$sub"
                lane_await_file 300 /task/.lane-st-report && ok "subtasks: the repository task's subtask reaches its barrier ($label)" ||
                    bad "subtasks: the repository task's subtask reaches its barrier ($label)" "$(st_steps_seen "$rep_reader_port"); $(body "$(api GET "/api/jobs/$sub")" | cut -c1-300)"
                st_report="$(st_cat /task/.lane-st-report)"
                lane_check "subtasks: its reader looked at the caller's checkout under /source ($label)" "$(st_json "$st_report" dir)" "/source/$ST_REPO_NAME"
                lane_check "subtasks: it reads the tracked file of the caller's checkout ($label)" "$(st_json "$st_report" read1)" tracked
                lane_check "subtasks: a write in its scratch succeeds, control ($label)" "$(st_json "$st_report" scratch)" ok
                st_refused "subtasks: a new file in the caller's checkout is refused ($label)" "$st_report" write
                st_refused "subtasks: a change of a file in the caller's checkout is refused ($label)" "$st_report" append
                st_refused "subtasks: a delete in the caller's checkout is refused ($label)" "$st_report" delete
                st_nonempty "subtasks: the subtask read the caller's address ($label)" "$(st_json "$st_report" relayAddr)"
                lane_check "subtasks: a listener of the caller answers at that address, control ($label)" "$(st_json "$st_report" relayControl)" connected
                lane_check "subtasks: the relay of the caller is refused at the caller's address ($label)" "$(st_json "$st_report" relayParent)" refused
                if [ "$edit" = yes ]; then
                    lane_use "$j"
                    lane_run 'echo edited >"/task/$1/note.v2" && mv -f "/task/$1/note.v2" "/task/$1/note.txt"' "$ST_REPO_NAME" &&
                        ok "subtasks: the caller changes a file of its checkout, control ($label)" ||
                        bad "subtasks: the caller changes a file of its checkout, control ($label)" 'the write into its volume failed'
                fi
                lane_use "$sub"
                lane_touch /task/.lane-st-go
                expect_contains "subtasks: the subtask of a repository task settles ($label)" "$(await_settled "$sub" 240)" succeeded
                lane_use "$j"
                lane_touch /task/.lane-st-go-parent
                # The last wait_task and the get_task_result the model made, within its run.
                st_await_step "$port" 7 120 && ok "subtasks: the caller read the result within its run ($label)" ||
                    bad "subtasks: the caller read the result within its run ($label)" "$(st_steps_seen "$port")"
                lane_check "subtasks: wait_task answered done ($label)" "$(st_step_field "$port" 6 result)" done
                lane_check "subtasks: wait_task answered succeeded for the subtask ($label)" "$(st_step_field "$port" 6 tasks.0.result)" succeeded
                lane_check "subtasks: get_task_result says sourceChanged $edit ($label)" "$(st_step_field "$port" 7 sourceChanged)" "$edit"
                lane_check "subtasks: the board holds the same answer ($label)" "$(st_json "$(body "$(api GET "/api/jobs/$sub")")" sourceChanged)" "$edit"
                if [ "$edit" = yes ]; then
                    lane_use "$j"
                    lane_run 'printf "tracked\n" >"/task/$1/note.txt"' "$ST_REPO_NAME" &&
                        ok "subtasks: the file is restored, so the run has nothing to commit ($label)" ||
                        bad "subtasks: the file is restored, so the run has nothing to commit ($label)" 'the write into its volume failed'
                fi
            fi
            lane_use "$j"
            lane_touch /task/.lane-st-go-coord
            expect_contains "subtasks: the repository task settles ($label)" "$(await_settled "$j" 240)" succeeded
            st_no_wake "subtasks: a repository task is not started again by its settled subtask ($label)" "$j"
        fi
        lane_endpoint_stop "$rep_pid"
        lane_endpoint_stop "$task_pid"
        st_drop_executors
    }
    st_repo_case edited yes
    st_repo_case untouched no

    # --- It ends with the run that asked, and wakes nobody ---------------------------------------------
    # The caller does not wait: it ends while the subtask still holds at its barrier. The subtask is stopped with it, and the
    # caller's thread gets no run of its own (three passes of the wake loop are 15 s; the check waits 20). It writes no address
    # (`{}`), here and on the one-slot driver: the relay is not looked at, and the reader would wait a minute for the file.
    st_model reader4 "$(st_steps "$(st_probe reader "/source/$ST_REPO_NAME")")"
    st_reader4_pid="$st_fake_pid"
    st_reader4_port="$st_fake_port"
    st_executor "st-reader4-$ST_TAG" "$st_fake_port" >/dev/null
    st_model task4 "$(st_script \
        "$(st_search start_subtask)" \
        "$(st_mcp start_subtask "$(st_start_input "st-reader4-$ST_TAG" - 'look and report')")" \
        "$(st_bash 'echo "{}" >/task/.lane-st-parent; until [ -f /task/.lane-st-go-coord ]; do sleep 1; done')")"
    st_task4_pid="$st_fake_pid"
    st_made="$(st_executor "st-task4-$ST_TAG" "$st_fake_port")"
    st_job4="$(st_task 'start a subtask and end first' "st-task4-$ST_TAG")"
    if ! lane_is_uuid "$st_job4"; then
        bad 'subtasks: a task that ends before its subtask is created' "job: $st_job4; executor: $st_made"
    else
        st_sub4="$(st_await_subtask "$st_job4" 300)"
        if ! lane_is_uuid "$st_sub4"; then
            bad 'subtasks: the subtask of a task that ends first was started' "id '$st_sub4'; $(body "$(api GET "/api/jobs/$st_job4")" | cut -c1-300)"
        else
            printf '%s\n' "$st_sub4" >>"$work/created-jobs"
            lane_use "$st_sub4"
            lane_await_file 300 /task/.lane-st-report && ok 'subtasks: the subtask is running at its barrier when its asker ends (control)' ||
                bad 'subtasks: the subtask is running at its barrier when its asker ends (control)' "$(st_steps_seen "$st_reader4_port"); $(body "$(api GET "/api/jobs/$st_sub4")" | cut -c1-300)"
            lane_use "$st_job4"
            lane_touch /task/.lane-st-go-coord
            expect_contains 'subtasks: the asking run ends' "$(await_settled "$st_job4" 240)" succeeded
            # A stop lets the agent finish its step (300 s of grace), and this step holds: so the stop has to reach the driver
            # first, and then the step is released, which must end the run as stopped and not as succeeded.
            st_await_stop "$st_sub4" 60 && ok 'subtasks: the stop reaches the subtask when the run that asked ends' ||
                bad 'subtasks: the stop reaches the subtask when the run that asked ends' "$(body "$(api GET "/api/jobs/$st_sub4")" | cut -c1-300)"
            # The driver hands the stop to the container after it logs it: release the step only once the marker the stop hook reads is there.
            st_await_stop_marker "$st_sub4" 60 && ok 'subtasks: the stop marker is in the subtask’s container' ||
                bad 'subtasks: the stop marker is in the subtask’s container' "no /tmp/factory-stop in the agent container of $st_sub4 within 60 s"
            lane_use "$st_sub4"
            lane_touch /task/.lane-st-go
            expect_contains 'subtasks: the subtask is stopped with the run that asked' "$(await_settled "$st_sub4" 120)" stopped
            st_no_wake 'subtasks: the parent gets no run of its own within three passes of the wake loop' "$st_job4"
        fi
    fi
    lane_endpoint_stop "$st_reader4_pid"
    lane_endpoint_stop "$st_task4_pid"
    st_drop_executors

    # --- Delegation: the same create_task succeeds with it on and is refused with it off ----------------
    # Each coordinator starts a subtask (a quick one that settles by itself) and then asks for a task. The setting is read at the
    # call: on, the create is made; off, it answers DELEGATION_DISABLED while the subtask above still started.
    st_model quick "$(st_steps 'echo quick')"
    st_quick_pid="$st_fake_pid"
    st_executor "st-quick-$ST_TAG" "$st_fake_port" >/dev/null
    for st_state in on off; do
        st_model "deleg-$st_state" "$(st_script \
            "$(st_search start_subtask create_task)" \
            "$(st_mcp start_subtask "$(st_start_input "st-quick-$ST_TAG" - 'look and report')")" \
            "$(st_mcp create_task "$(st_create_input "st-quick-$ST_TAG" 'a task a coordinator asks for')")" \
            "$(st_bash 'until [ -f /task/.lane-st-go-coord ]; do sleep 1; done')")"
        st_deleg_pid="$st_fake_pid"
        st_deleg_port="$st_fake_port"
        st_executor "st-deleg-$st_state-$ST_TAG" "$st_fake_port" >/dev/null
        if [ "$st_state" = off ]; then
            st_off="$(api PUT /api/org/delegation '{"enabled":false}')"
            case "$(status "$st_off")" in
            2??) ok 'subtasks: delegation is turned off (control)' ;;
            *) bad 'subtasks: delegation is turned off (control)' "$st_off" ;;
            esac
        fi
        st_jobd="$(st_coordinator "start a subtask and ask for a task ($st_state)" "st-deleg-$st_state-$ST_TAG")"
        if ! lane_is_uuid "$st_jobd"; then
            bad "subtasks: a coordinator is created with delegation $st_state" "job: $st_jobd"
        else
            st_subd="$(st_await_subtask "$st_jobd" 300)"
            lane_is_uuid "$st_subd" && printf '%s\n' "$st_subd" >>"$work/created-jobs"
            lane_is_uuid "$st_subd" && ok "subtasks: the subtask starts with delegation $st_state" ||
                bad "subtasks: the subtask starts with delegation $st_state" "$(st_steps_seen "$st_deleg_port")"
            st_await_step "$st_deleg_port" 3 120 && ok "subtasks: the coordinator asked for a task, delegation $st_state" ||
                bad "subtasks: the coordinator asked for a task, delegation $st_state" "$(st_steps_seen "$st_deleg_port")"
            if [ "$st_state" = on ]; then
                lane_check 'subtasks: create_task is not an error with delegation on' "$(st_step_error "$st_deleg_port" 3)" false
                st_made_id="$(st_step_uuid "$st_deleg_port" 3)"
                lane_is_uuid "$st_made_id" && printf '%s\n' "$st_made_id" >>"$work/created-jobs"
                # Settled before its model stops: a task left over would take the only slot of the case below.
                lane_is_uuid "$st_made_id" && expect_contains 'subtasks: the task the coordinator created settles' "$(await_settled "$st_made_id" 240)" succeeded
                lane_is_uuid "$st_made_id" && ok 'subtasks: create_task returned the id of a task with delegation on' ||
                    bad 'subtasks: create_task returned the id of a task with delegation on' "id '$st_made_id'"
            else
                lane_check 'subtasks: create_task is an error with delegation off' "$(st_step_error "$st_deleg_port" 3)" true
                lane_check 'subtasks: create_task answers DELEGATION_DISABLED with delegation off' "$(st_step_code "$st_deleg_port" 3)" DELEGATION_DISABLED
            fi
            # While the coordinator still runs: its end would stop the subtask.
            lane_is_uuid "$st_subd" && expect_contains "subtasks: the quick subtask settles, delegation $st_state" "$(await_settled "$st_subd" 240)" succeeded
            lane_use "$st_jobd"
            lane_touch /task/.lane-st-go-coord
            expect_contains "subtasks: the coordinator settles with delegation $st_state" "$(await_settled "$st_jobd" 240)" succeeded
        fi
        lane_endpoint_stop "$st_deleg_pid"
        if [ "$st_state" = off ]; then
            st_on="$(api PUT /api/org/delegation '{"enabled":true}')"
            case "$(status "$st_on")" in
            2??) ok 'subtasks: delegation is turned on again (control)' ;;
            *) bad 'subtasks: delegation is turned on again (control)' "$st_on" ;;
            esac
        fi
    done
    lane_endpoint_stop "$st_quick_pid"
    st_drop_executors

    # --- A question below a coordinator: the coordinator is started again and answers it ----------------
    # Delegation is on (the loop above turned it on again). The driver has room for both runs: the asking task keeps its slot while
    # it waits, and the coordinator's second run takes another. Nothing here holds a step: the coordinator's model ends its turn
    # itself, and the question is answered by the coordinator's own tool call, so no wait runs into a timeout.
    st_ask_model asker
    st_asker_pid="$st_fake_pid"
    st_executor "st-asker-$ST_TAG" "$st_fake_port" >/dev/null
    st_model coordq "$(st_script \
        "$(st_search create_task list_questions answer_question)" \
        "$(st_mcp create_task "$(st_create_input "st-asker-$ST_TAG" 'ask which colour')")" \
        '{"tool":"LaneEndTurn","input":{}}' \
        "$(st_mcp list_questions '{"jobId":"{{uuid:2}}"}')" \
        "$(st_mcp answer_question '{"jobId":"{{uuid:2}}","questionId":"toolu_ask","answers":["Blue"]}')")"
    st_coordq_pid="$st_fake_pid"
    st_coordq_port="$st_fake_port"
    st_executor "st-coordq-$ST_TAG" "$st_fake_port" >/dev/null
    st_jobq="$(st_coordinator 'start a task that asks, then answer it' "st-coordq-$ST_TAG")"
    if ! lane_is_uuid "$st_jobq"; then
        bad 'subtasks: a coordinator that starts a task that asks is created' "job: $st_jobq"
    else
        st_await_step "$st_coordq_port" 2 240 && ok 'subtasks: the coordinator started an ordinary task' ||
            bad 'subtasks: the coordinator started an ordinary task' "$(st_steps_seen "$st_coordq_port")"
        st_askq="$(st_step_uuid "$st_coordq_port" 2)"
        if ! lane_is_uuid "$st_askq"; then
            bad 'subtasks: create_task returned the id of the task that asks' "id '$st_askq'"
        else
            printf '%s\n' "$st_askq" >>"$work/created-jobs"
            # The board starts the coordinator again: a run of its thread that no person and no tool of it asked for.
            # At least one: the finish of the task wakes the coordinator once more, so a later count may be higher.
            st_extra="$(st_await_extra_runs "$st_jobq" 1 240)"
            case "$st_extra" in
            '' | unread | 0) bad 'subtasks: the coordinator is started again by the board' "runs besides the root: '$st_extra'; $(st_steps_seen "$st_coordq_port")" ;;
            *) ok 'subtasks: the coordinator is started again by the board' ;;
            esac
            lane_check 'subtasks: that run was started with the board’s follow-up about the question' \
                "$(st_psql "select (command like 'Factory: tasks you started%' and command like '%$st_askq%' and request_job_id is not null)::text from job where root_job_id = '$st_jobq' and id <> '$st_jobq' order by created_at, id limit 1")" true
            st_await_step "$st_coordq_port" 5 240 && ok 'subtasks: the coordinator listed and answered the question' ||
                bad 'subtasks: the coordinator listed and answered the question' "$(st_steps_seen "$st_coordq_port")"
            lane_check 'subtasks: list_questions is not an error' "$(st_step_error "$st_coordq_port" 4)" false
            lane_check 'subtasks: answer_question is not an error' "$(st_step_error "$st_coordq_port" 5)" false
            expect_contains 'subtasks: the task that asked settles' "$(await_settled "$st_askq" 240)" succeeded
            expect_contains 'subtasks: the task received the answer (ANSWER=Blue)' "$(field "$(body "$(api GET "/api/jobs/$st_askq")")" output)" 'ANSWER=Blue'
            # By the coordinator's task (its root) and by no person.
            lane_check 'subtasks: the answer names the coordinator’s task and no person' \
                "$(node -e 'try { const q = JSON.parse(process.argv[1]).questions.find((x) => x.id === "toolu_ask"); process.stdout.write(q.answeredBy === null && q.status === "answered" ? String(q.answeredByTask.taskId) : "not by a task"); } catch { process.stdout.write("unread"); }' "$(body "$(api GET "/api/jobs/$st_askq")")")" "$st_jobq"
            lane_check 'subtasks: the row records the coordinator’s run and no person' \
                "$(st_psql "select (q.answered_by is null and a.root_job_id = '$st_jobq')::text from job_question q join job a on a.id = q.answered_by_job_id where q.job_id = '$st_askq' and q.question_id = 'toolu_ask'")" true
        fi
        # Every run of the coordinator's thread has ended before its model stops: a run that is left would wait out a timeout.
        st_await_idle "$st_jobq" 240 && ok 'subtasks: the coordinator’s thread settles' ||
            bad 'subtasks: the coordinator’s thread settles' "$(st_psql "select string_agg(status, ',' order by created_at) from job where root_job_id = '$st_jobq'")"
    fi
    lane_endpoint_stop "$st_coordq_pid"
    lane_endpoint_stop "$st_asker_pid"
    st_drop_executors

    # --- Two cases of a task that starts tasks (the final check of the orchestration project) ----------------
    # The own case: a task with a repository changes a file, starts one full task in its own repository, waits for it and is
    # continued by the board, on its own branch, with its change still there. The goal case: a coordinator with no repository, a goal
    # and no steps starts a task in each of two repositories and waits for both. `lead` starts a read-only subtask (depth two); `other`
    # asks one question, which the coordinator answers while its wait goes on. Refusals are the board's own words, read from what the
    # scripted models saw. Every model is scripted: the numbers of the steps (`toolu_N`, `{{uuid:N}}`) are pinned by
    # server/test/test-jobs.phases.test.ts. The order is the same on kubernetes (scripts/lanes/k8s/subtasks.sh), compared by check name.
    st_second_tip="$(st_second_repo)"
    st_is_sha "$st_second_tip" && ok 'subtasks: a second repository is on the origin (control)' ||
        bad 'subtasks: a second repository is on the origin (control)' "push answered '$st_second_tip'"
    # A gate declared on main would run for the change of the own case and could keep its turn open.
    lane_check 'subtasks: main of the origin declares no gate (control)' "$(st_origin_declares_gate "$SMOKE_REPO")" no
    ST_NAME2="${ST_SECOND_REPO##*/}"

    st_own_case() {
        local child_pid child_port parent_pid parent_port parent child cmd tip_main branch_sha first
        ST_CASE_IDS=''
        st_model child-own "$(st_steps "until [ -f /task/.lane-st-go ]; do sleep 1; done; echo \"head=\$(git -c safe.directory='*' -C /task/$ST_REPO_NAME rev-parse HEAD) change=\$(if [ -e /task/$ST_REPO_NAME/lane-change ]; then echo present; else echo absent; fi)\"")"
        child_pid="$st_fake_pid"
        child_port="$st_fake_port"
        st_executor "st-child-own-$ST_TAG" "$child_port" >/dev/null
        st_model parent-own "$(st_script \
            "$(st_bash "echo changed >/task/$ST_REPO_NAME/lane-change")" \
            "$(st_search create_task await_children read_result)" \
            "$(st_mcp create_task "$(st_create_input "st-child-own-$ST_TAG" 'start from the main branch and report where you stand' "$SMOKE_REPO")")" \
            "$(st_mcp await_children '{"requestIds":["{{uuid:3}}"],"timeoutSeconds":1800}')" \
            '{"tool":"LaneEndTurn","input":{}}' \
            "$(st_bash "echo \"branch=\$(git -c safe.directory='*' -C /task/$ST_REPO_NAME symbolic-ref --short HEAD) head=\$(git -c safe.directory='*' -C /task/$ST_REPO_NAME rev-parse HEAD) change=\$(cat /task/$ST_REPO_NAME/lane-change)\"")" \
            "$(st_mcp read_result '{"requestId":"{{uuid:3}}"}')")"
        parent_pid="$st_fake_pid"
        parent_port="$st_fake_port"
        st_executor "st-parent-own-$ST_TAG" "$parent_port" >/dev/null
        tip_main="$(st_origin_ref "$SMOKE_REPO" refs/heads/main)"
        parent="$(st_task 'change a file, start a task in this repository and wait for it' "st-parent-own-$ST_TAG")"
        if ! lane_is_uuid "$parent"; then
            bad 'subtasks: own: a task with a repository is created' "job: $parent"
            st_case_end '' "$child_pid" "$parent_pid"
            return
        fi
        st_known "$parent"
        st_await_step "$parent_port" 4 300 && ok 'subtasks: own: the task started a task and waits' ||
            { bad 'subtasks: own: the task started a task and waits' "$(st_evidence "$parent_port")"; st_case_end "$parent" "$child_pid" "$parent_pid"; return; }
        child="$(st_step_uuid "$parent_port" 3)"
        st_known "$child"
        st_check 'subtasks: own: create_task in its own repository is no error' "$(st_step_error "$parent_port" 3)" false "$parent_port"
        st_check 'subtasks: own: await_children answers waiting' "$(st_step_field "$parent_port" 4 result)" waiting "$parent_port"
        if ! lane_is_uuid "$child"; then
            bad 'subtasks: own: create_task returned the id of a task' "id '$child'"
            st_case_end "$parent" "$child_pid" "$parent_pid"
            return
        fi
        # The first run ends to wait: it is published like any run that succeeded, on the branch of its thread.
        expect_contains 'subtasks: own: the first run settles' "$(await_settled "$parent" 300)" succeeded
        branch_sha="$(st_origin_ref "$SMOKE_REPO" "refs/heads/factory/$parent")"
        st_is_sha "$branch_sha" && ok 'subtasks: own: the branch of the task is on the origin' ||
            bad 'subtasks: own: the branch of the task is on the origin' "read '$branch_sha'; $(st_case_state)"
        lane_check 'subtasks: own: the change left the volume with it' "$(st_origin_blob "$SMOKE_REPO" "refs/heads/factory/$parent" lane-change)" changed
        lane_check 'subtasks: own: main did not move' "$(st_origin_ref "$SMOKE_REPO" refs/heads/main)" "$tip_main"
        # The task below starts from main, in a volume of its own: it has neither the branch nor the change.
        lane_use "$child"
        lane_touch /task/.lane-st-go
        expect_contains 'subtasks: own: the task below settles' "$(await_settled "$child" 300)" succeeded
        first="$(st_step_text "$child_port" 1)"
        st_check 'subtasks: own: the task below starts at the tip of main' "$(st_kv "$first" head)" "$tip_main" "$child_port"
        lane_check 'subtasks: own: the task below is not on the branch of the task' "$([ "$(st_kv "$first" head)" != "$branch_sha" ] && echo apart || echo same)" apart
        st_check 'subtasks: own: the change is not in the task below' "$(st_kv "$first" change)" absent "$child_port"
        st_check 'subtasks: own: the start revision of the task below is its head' "$(st_revision "$child" 60)" "$(st_kv "$first" head)" "$child_port"
        # The board continues the task that waited: one run, in its own thread.
        st_await_extra_runs "$parent" 1 300 >/dev/null
        cmd="$(st_psql "select command from job where root_job_id = '$parent' and id <> '$parent' order by created_at, id limit 1")"
        case "$cmd" in
        'Factory: your wait is over (all): 1 of 1 requests are answered.'*"$child"*) ok 'subtasks: own: the board continues the task with its wait over' ;;
        *) bad 'subtasks: own: the board continues the task with its wait over' "command: ${cmd:0:300}" ;;
        esac
        st_await_step "$parent_port" 7 300 && ok 'subtasks: own: the continuation printed its tree and read the result' ||
            bad 'subtasks: own: the continuation printed its tree and read the result' "$(st_evidence "$parent_port")"
        first="$(st_step_text "$parent_port" 6)"
        st_check 'subtasks: own: the continuation is on the branch of its thread' "$(st_kv "$first" branch)" "factory/$parent" "$parent_port"
        st_check 'subtasks: own: the continuation stands where the first run was published' "$(st_kv "$first" head)" "$branch_sha" "$parent_port"
        st_check 'subtasks: own: its earlier change is still there' "$(st_kv "$first" change)" changed "$parent_port"
        st_check 'subtasks: own: read_result says the task below succeeded' "$(st_step_field "$parent_port" 7 status)" succeeded "$parent_port"
        st_check 'subtasks: own: both runs are one session' \
            "$(st_psql "select (count(distinct session_id) = 1 and count(session_id) = 2)::text from job where root_job_id = '$parent'")" true "$parent_port"
        # Nothing starts it again, and the publish opened one pull request, not two.
        st_await_idle "$parent" 300 && ok 'subtasks: own: the thread settles' ||
            bad 'subtasks: own: the thread settles' "$(st_evidence "$parent_port")"
        sleep 20
        st_check 'subtasks: own: exactly one run besides the root' "$(st_extra_runs "$parent")" 1 "$parent_port"
        st_check 'subtasks: own: no run is queued or running' \
            "$(st_psql "select count(*) from job where root_job_id = '$parent' and status in ('queued','running')")" 0 "$parent_port"
        lane_use "$parent"
        st_check 'subtasks: own: the stand-in of gh holds one pull request' "$(lane_count "$LANE_GH_DIR/lane-gh-prs")" 1 "$parent_port"
        st_case_end "$parent" "$child_pid" "$parent_pid"
    }
    st_own_case

    st_goal_case() {
        local reader_pid reader_port other_pid other_port lead_pid lead_port coord_pid coord_port root other lead sub
        local pin_lead pin_other tip_lead tip_other tree report text answered tips_moved
        ST_CASE_IDS=''
        st_model reader-goal "$(st_steps "$(st_probe reader "/source/$ST_REPO_NAME")")"
        reader_pid="$st_fake_pid"
        reader_port="$st_fake_port"
        st_executor "st-reader-goal-$ST_TAG" "$reader_port" >/dev/null
        st_model other-goal "$(st_script \
            "$(st_bash "until [ -f /task/.lane-st-go ]; do sleep 1; done; git -c safe.directory='*' -C /task/$ST_NAME2 rev-parse HEAD")" \
            '{"tool":"AskUserQuestion","input":{"questions":[{"question":"Which name should both repositories use?","header":"Name","multiSelect":false,"options":[{"label":"Red","description":"red"},{"label":"Blue","description":"blue"}]}]}}')"
        other_pid="$st_fake_pid"
        other_port="$st_fake_port"
        st_executor "st-other-goal-$ST_TAG" "$other_port" >/dev/null
        st_model lead-goal "$(st_script \
            "$(st_search start_subtask wait_task get_task_result get_task create_task)" \
            "$(st_bash 'echo "{}" >/task/.lane-st-parent; until [ -f /task/.lane-goal-sibling ]; do sleep 1; done; cat /task/.lane-goal-sibling')" \
            "$(st_mcp start_subtask "$(st_start_input "st-reader-goal-$ST_TAG" - 'read my change and report')")" \
            "$(st_mcp get_task '{"taskId":"{{uuid:2}}"}')" \
            "$(st_mcp create_task "$(st_create_input "st-other-goal-$ST_TAG" 'a task in the other repository' "$ST_SECOND_REPO")")" \
            "$(st_bash 'until [ -f /task/.lane-st-go-parent ]; do sleep 1; done')" \
            "$(st_mcp wait_task '{"taskIds":["{{uuid:3}}"],"budgetSeconds":55}')" \
            "$(st_mcp get_task_result '{"taskId":"{{uuid:3}}"}')")"
        lead_pid="$st_fake_pid"
        lead_port="$st_fake_port"
        st_executor "st-lead-goal-$ST_TAG" "$lead_port" >/dev/null
        st_model coord-goal "$(st_script \
            "$(st_search create_task await_children list_questions answer_question read_result)" \
            "$(st_mcp create_task "$(st_create_input "st-other-goal-$ST_TAG" 'change the second repository; ask which name to use' "$ST_SECOND_REPO")")" \
            "$(st_mcp create_task "$(st_create_input "st-lead-goal-$ST_TAG" 'change the first repository' "$SMOKE_REPO")")" \
            "$(st_mcp await_children '{"requestIds":["{{uuid:2}}","{{uuid:3}}"],"timeoutSeconds":1800}')" \
            '{"tool":"LaneEndTurn","input":{}}' \
            "$(st_mcp list_questions '{"jobId":"{{uuid:2}}"}')" \
            "$(st_mcp answer_question '{"jobId":"{{uuid:2}}","questionId":"toolu_2","answers":["Blue"]}')" \
            '{"tool":"LaneEndTurn","input":{}}' \
            "$(st_mcp read_result '{"requestId":"{{uuid:2}}"}')" \
            "$(st_mcp read_result '{"requestId":"{{uuid:3}}"}')")"
        coord_pid="$st_fake_pid"
        coord_port="$st_fake_port"
        st_executor "st-coord-goal-$ST_TAG" "$coord_port" >/dev/null
        root="$(st_coordinator 'Reach the goal: one name, used the same way in both repositories.' "st-coord-goal-$ST_TAG")"
        if ! lane_is_uuid "$root"; then
            bad 'subtasks: goal: a coordinator with a goal is created' "job: $root"
            st_case_end '' "$reader_pid" "$other_pid" "$lead_pid" "$coord_pid"
            return
        fi
        st_known "$root"
        # 1. Two repositories, one wait for both.
        st_await_step "$coord_port" 4 300 && ok 'subtasks: goal: the coordinator started two tasks and waits' ||
            { bad 'subtasks: goal: the coordinator started two tasks and waits' "$(st_evidence "$coord_port")"; st_case_end "$root" "$reader_pid" "$other_pid" "$lead_pid" "$coord_pid"; return; }
        other="$(st_step_uuid "$coord_port" 2)"
        lead="$(st_step_uuid "$coord_port" 3)"
        st_known "$other"
        st_known "$lead"
        st_check 'subtasks: goal: the create in the second repository is no error' "$(st_step_error "$coord_port" 2)" false "$coord_port"
        st_check 'subtasks: goal: the create in the first repository is no error' "$(st_step_error "$coord_port" 3)" false "$coord_port"
        st_check 'subtasks: goal: one wait for both answers waiting' "$(st_step_field "$coord_port" 4 result)" waiting "$coord_port"
        if ! lane_is_uuid "$other" || ! lane_is_uuid "$lead"; then
            bad 'subtasks: goal: both creates returned a task' "other '$other' lead '$lead'"
            st_case_end "$root" "$reader_pid" "$other_pid" "$lead_pid" "$coord_pid"
            return
        fi
        # 2. Each repository is pinned on its own: the start revision is the tip the lane read, and the two differ.
        tip_lead="$(st_origin_ref "$SMOKE_REPO" refs/heads/main)"
        tip_other="$(st_origin_ref "$ST_SECOND_REPO" refs/heads/main)"
        pin_lead="$(st_revision "$lead" 300)"
        pin_other="$(st_revision "$other" 300)"
        st_check 'subtasks: goal: the first repository is pinned at its tip' "$pin_lead" "$tip_lead" "$lead_port"
        st_check 'subtasks: goal: the second repository is pinned at its tip' "$pin_other" "$tip_other" "$other_port"
        lane_check 'subtasks: goal: the two pins differ' "$([ "$pin_lead" != "$pin_other" ] && echo differ || echo same)" differ
        # 3. Both origins move on (the control of the pins), then lead is released.
        tips_moved="$(st_advance 'goal: the first tip moves on')"
        st_check 'subtasks: goal: the first origin moved on (control)' "$([ "$tips_moved" != "$pin_lead" ] && st_is_sha "$tips_moved" && echo moved || echo "$tips_moved")" moved
        tips_moved="$(st_advance 'goal: the second tip moves on' "$ST_SECOND_REPO")"
        st_check 'subtasks: goal: the second origin moved on (control)' "$([ "$tips_moved" != "$pin_other" ] && st_is_sha "$tips_moved" && echo moved || echo "$tips_moved")" moved
        lane_use "$lead"
        lane_run 'printf "%s\n" "$1" >/task/.lane-goal-sibling' "$other" ||
            { bad 'subtasks: goal: lead is released' "the write into its volume failed"; st_case_end "$root" "$reader_pid" "$other_pid" "$lead_pid" "$coord_pid"; return; }
        # 4 and 5. lead starts a read-only subtask, which still reads the first pin although the origin moved.
        sub="$(st_await_subtask "$lead" 240)"
        if ! lane_is_uuid "$sub"; then
            bad 'subtasks: goal: lead started a subtask' "id '$sub'; $(st_evidence "$lead_port")"
            st_case_end "$root" "$reader_pid" "$other_pid" "$lead_pid" "$coord_pid"
            return
        fi
        st_known "$sub"
        lane_use "$sub"
        lane_await_file 300 /task/.lane-st-report && ok 'subtasks: goal: the subtask reaches its barrier' ||
            { bad 'subtasks: goal: the subtask reaches its barrier' "$(st_evidence "$reader_port" "$lead_port")"; st_case_end "$root" "$reader_pid" "$other_pid" "$lead_pid" "$coord_pid"; return; }
        report="$(st_cat /task/.lane-st-report)"
        st_check 'subtasks: goal: the subtask is on the first pin although the origin moved' "$(st_json "$report" head)" "$pin_lead" "$reader_port"
        st_refused 'subtasks: goal: a write in its checkout is refused' "$report" write
        lane_check 'subtasks: goal: a write in its scratch succeeds (control)' "$(st_json "$report" scratch)" ok
        # Refusals: lead's sibling and a task in another repository.
        st_await_step "$lead_port" 5 240 || bad 'subtasks: goal: lead tried both refusals' "$(st_evidence "$lead_port")"
        st_check_refusal 'subtasks: goal: reading a sibling is refused with the board’s words' "$lead_port" 4 "$ST_SIBLING_TEXT"
        st_check_refusal 'subtasks: goal: a create in another repository is refused with the board’s words' "$lead_port" 5 "$(st_own_repo_text "$SMOKE_REPO")"
        # 6. The tree: depth two, two repositories, and the refused create made nothing.
        tree="$(ACC_AUTH='' node scripts/acceptance-job.mjs GET "$BASE/api/jobs/$root/tree" tree)"
        case "$tree" in
        unread*) bad 'subtasks: goal: the tree was read' "$tree" ;;
        *)
            lane_check 'subtasks: goal: the tree has four tasks' "$(printf '%s\n' "$tree" | grep -c .)" 4
            lane_check 'subtasks: goal: the subtask is at depth two below lead' "$(printf '%s\n' "$tree" | grep -Fxc "2 subtask $SMOKE_REPO $lead $sub")" 1
            lane_check 'subtasks: goal: the second repository is one level down' "$(printf '%s\n' "$tree" | grep -Fxc "1 task $ST_SECOND_REPO $root $other")" 1
            lane_check 'subtasks: goal: lead has exactly one task below it, and it is a subtask' "$(printf '%s\n' "$tree" | awk -v p="$lead" '$4 == p' | grep -c "^2 subtask ")" 1
            lane_check 'subtasks: goal: nothing else is below lead' "$(printf '%s\n' "$tree" | awk -v p="$lead" '$4 == p' | grep -c .)" 1
            ;;
        esac
        # 7. lead reads its subtask's result and settles; then other is released, prints its head and asks.
        lane_use "$sub"
        lane_touch /task/.lane-st-go
        expect_contains 'subtasks: goal: the subtask settles' "$(await_settled "$sub" 240)" succeeded
        lane_use "$lead"
        lane_touch /task/.lane-st-go-parent
        expect_contains 'subtasks: goal: lead settles' "$(await_settled "$lead" 240)" succeeded
        st_check 'subtasks: goal: lead read the subtask’s result' "$(st_step_field "$lead_port" 8 status)" succeeded "$lead_port"
        lane_use "$other"
        lane_touch /task/.lane-st-go
        st_await_step "$other_port" 1 240 && ok 'subtasks: goal: the second task ran its first step' ||
            bad 'subtasks: goal: the second task ran its first step' "$(st_evidence "$other_port")"
        text="$(st_step_text "$other_port" 1)"
        st_check 'subtasks: goal: the second task started at its pin' "$text" "$pin_other" "$other_port"
        st_check 'subtasks: goal: the second task asked its question and no person answered it' "$(st_await_question "$other" 60)" true "$other_port"
        # 8. The board starts the coordinator, whose wait goes on, and it answers.
        st_await_extra_runs "$root" 1 300 >/dev/null
        text="$(st_psql "select command from job where root_job_id = '$root' and id <> '$root' order by created_at, id limit 1")"
        case "$text" in
        'Factory: tasks you started ask'*"$other"*'You also have a pending wait ('*) ok 'subtasks: goal: the board started the coordinator for the question, its wait stays' ;;
        *) bad 'subtasks: goal: the board started the coordinator for the question, its wait stays' "command: ${text:0:300}" ;;
        esac
        st_await_step "$coord_port" 7 300 && ok 'subtasks: goal: the coordinator listed and answered' ||
            bad 'subtasks: goal: the coordinator listed and answered' "$(st_evidence "$coord_port")"
        st_check 'subtasks: goal: answer_question is no error' "$(st_step_error "$coord_port" 7)" false "$coord_port"
        st_check 'subtasks: goal: the answer names a task of the coordinator and no person' \
            "$(st_psql "select (q.answered_by is null and a.root_job_id = '$root')::text from job_question q join job a on a.id = q.answered_by_job_id where q.job_id = '$other' and q.question_id = 'toolu_2'")" true "$coord_port"
        # 9. The answer arrived in the same run of the second task.
        expect_contains 'subtasks: goal: the second task settles' "$(await_settled "$other" 240)" succeeded
        answered="$(st_step_text "$other_port" 2)"
        expect_contains 'subtasks: goal: the answer reached the second task in the same run' "$answered" Blue
        # 10. One wait for both ends; the coordinator reads both results.
        st_await_extra_runs "$root" 2 300 >/dev/null
        text="$(st_psql "select command from job where root_job_id = '$root' and id <> '$root' order by created_at, id offset 1 limit 1")"
        case "$text" in
        'Factory: your wait is over (all): 2 of 2 requests are answered.'*"$other"*"$lead"* | 'Factory: your wait is over (all): 2 of 2 requests are answered.'*"$lead"*"$other"*)
            ok 'subtasks: goal: the wait for both ended, naming both' ;;
        *) bad 'subtasks: goal: the wait for both ended, naming both' "command: ${text:0:400}" ;;
        esac
        st_await_step "$coord_port" 10 300 && ok 'subtasks: goal: the coordinator read both results' ||
            bad 'subtasks: goal: the coordinator read both results' "$(st_evidence "$coord_port")"
        st_check 'subtasks: goal: read_result of the second task says succeeded' "$(st_step_field "$coord_port" 9 status)" succeeded "$coord_port"
        st_check 'subtasks: goal: read_result of the first task says succeeded' "$(st_step_field "$coord_port" 10 status)" succeeded "$coord_port"
        # 11. Nothing wakes it again.
        st_await_idle "$root" 300 && ok 'subtasks: goal: the coordinator’s thread settles' ||
            bad 'subtasks: goal: the coordinator’s thread settles' "$(st_evidence "$coord_port")"
        sleep 20
        st_check 'subtasks: goal: exactly two runs besides the root' "$(st_extra_runs "$root")" 2 "$coord_port"
        st_check 'subtasks: goal: no run of the case is queued or running' \
            "$(st_psql "select count(*) from job where (root_job_id = '$root' or orchestrator_root_job_id = '$root' or source_root_job_id = '$root') and status in ('queued','running')")" 0 "$coord_port"
        st_case_end "$root" "$reader_pid" "$other_pid" "$lead_pid" "$coord_pid"
    }
    st_goal_case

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
    st_model reader7a "$(st_steps "$(st_probe reader /source)")"
    st_reader7a_pid="$st_fake_pid"
    st_executor "st-reader7a-$ST_TAG" "$st_fake_port" >/dev/null
    st_model reader7b "$(st_steps "$(st_probe reader /source)")"
    st_reader7b_pid="$st_fake_pid"
    st_executor "st-reader7b-$ST_TAG" "$st_fake_port" >/dev/null
    st_model ordinary7 "$(st_steps 'echo ordinary')"
    st_ordinary7_pid="$st_fake_pid"
    st_executor "st-ordinary7-$ST_TAG" "$st_fake_port" >/dev/null
    st_model coord7 "$(st_script \
        "$(st_bash 'echo "{}" >/task/.lane-st-parent; : >/task/.lane-st-up; until [ -f /task/.lane-st-go-start ]; do sleep 1; done')" \
        "$(st_search start_subtask)" \
        "$(st_mcp start_subtask "$(st_start_input "st-reader7a-$ST_TAG" - 'review the files')")" \
        "$(st_mcp start_subtask "$(st_start_input "st-reader7b-$ST_TAG" - 'review the files')")" \
        "$(st_bash 'until [ -f /task/.lane-st-go-coord ]; do sleep 1; done')")"
    st_coord7_pid="$st_fake_pid"
    st_executor "st-coord7-$ST_TAG" "$st_fake_port" >/dev/null
    st_job7="$(st_coordinator 'start two subtasks' "st-coord7-$ST_TAG")"
    if ! lane_is_uuid "$st_job7"; then
        bad 'subtasks: a coordinator on a driver with one slot is created' "job: $st_job7"
    else
        lane_use "$st_job7"
        lane_await_file 240 /task/.lane-st-up && ok 'subtasks: the coordinator holds the only slot' ||
            bad 'subtasks: the coordinator holds the only slot' "$(body "$(api GET "/api/jobs/$st_job7")" | cut -c1-300)"
        st_ord7="$(st_coordinator 'an ordinary task' "st-ordinary7-$ST_TAG")"
        sleep 5
        lane_check 'subtasks: an ordinary task queued beside it waits for the slot' "$(st_status "$st_ord7")" queued
        lane_touch /task/.lane-st-go-start
        st_ids="$(st_await_subtasks "$st_job7" 2 240)"
        st_s1="$(printf '%s\n' "$st_ids" | sed -n 1p)"
        st_s2="$(printf '%s\n' "$st_ids" | sed -n 2p)"
        if lane_is_uuid "$st_s1" && lane_is_uuid "$st_s2"; then
            ok 'subtasks: the coordinator started two subtasks'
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
                lane_check 'subtasks: the coordinator still runs' "$(st_status "$st_job7")" running
                lane_check 'subtasks: the ordinary task still waits' "$(st_status "$st_ord7")" queued
            fi
        else
            bad 'subtasks: the coordinator started two subtasks' "ids '$st_s1' '$st_s2'"
        fi
        lane_use "$st_job7"
        lane_touch /task/.lane-st-go-coord
        expect_contains 'subtasks: the coordinator on one slot settles' "$(await_settled "$st_job7" 240)" succeeded
        expect_contains 'subtasks: the ordinary task starts after the coordinator' "$(await_settled "$st_ord7" 240)" succeeded
        st_no_wake 'subtasks: the coordinator on one slot gets no run of its own' "$st_job7"
    fi
    for st_pid in "$st_reader7a_pid" "$st_reader7b_pid" "$st_ordinary7_pid" "$st_coord7_pid"; do lane_endpoint_stop "$st_pid"; done
    st_drop_executors
    stop_driver

    docker image rm -f "$IMAGE_FINISH-claude" >/dev/null 2>&1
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
