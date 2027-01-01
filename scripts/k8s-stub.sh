#!/bin/sh
# The kind lane releases a blocked agent only after observing the disruption it is testing.
set -eu
echo "${CLAUDE_CODE_CONFIG_CONTENT:-none}"
echo "$@"
# `factory-stub-model-env`: the model credential names the pod's env carries — the key itself (a lane-made value)
# and the endpoint, `unset` when absent and empty when the claim blanked it — so a lane proves what a selected provider
# connection delivered through the per-attempt Secret.
case "$*" in
*factory-stub-model-env*)
    echo "model-env key=${ANTHROPIC_API_KEY-unset} base=${ANTHROPIC_BASE_URL-unset} bearer=${ANTHROPIC_AUTH_TOKEN-unset}"
    ;;
esac
# `factory-stub-gateway-call`: one streamed model call through the credential gateway with the pair the supervisor
# relays (scripts/lane-model-call.cjs retries a lost connection, as Claude Code does).
case "$*" in
*factory-stub-gateway-call*) FACTORY_CONTROL_SOCKET="$FACTORY_CTL_OUT/control.sock" node /usr/local/bin/lane-model-call.cjs || exit 1 ;;
esac
# `factory-stub-read-only`: one line of what a read-only agent may do with what it was given, and where its checkout
# stands (scripts/lane-read-only-probe.cjs); a replacement pod on the same volume prints its own.
case "$*" in
*factory-stub-read-only*)
    cd "$WORKDIR" || exit 1 # the checkout, where the real images' entrypoint starts the agent
    printf 'read-only probe: '
    FACTORY_CONTROL_SOCKET="$FACTORY_CTL_OUT/control.sock" node /usr/local/bin/lane-read-only-probe.cjs || exit 1
    ;;
esac
# `factory-stub-subtask-coordinator`: a task with no repository starts a read-only subtask through the board's MCP tool, on the
# run's own token (the relay adds it), and holds until the lane releases it (scripts/lane-subtask-probe.cjs). The subtask's
# executor and repository ride the prompt as `factory-stub-subtask-executor=<name>` and `factory-stub-subtask-repo=<owner/name>`;
# its prompt carries `factory-stub-subtask-reader` (and `factory-stub-subtask-checkout` when it works in a checkout), which
# makes it the reader below.
stub_word() { printf "%s" "$2" | sed -n "s/.*$1=\([^ ]*\).*/\1/p"; }
case "$*" in
*factory-stub-subtask-coordinator*)
    subtask_executor="$(stub_word factory-stub-subtask-executor "$*")"
    subtask_repo="$(stub_word factory-stub-subtask-repo "$*")"
    # `factory-stub-subtask-reponame=<name>`: the caller is a task WITH a repository. It starts the subtask on its own repository
    # (no executor, no repository named), whose files are its checkout, /source/<name>; it writes no file of its own.
    caller_repo="$(stub_word factory-stub-subtask-reponame "$*")"
    cd /task || exit 1
    if [ -z "$caller_repo" ]; then echo v1 >/task/note.txt; fi
    # The subtask's own prompt: a subtask that names a repository works in its read-only checkout, so its reader must look there.
    subtask_prompt='look at the files factory-stub-subtask-reader factory-stub-patient'
    if [ -n "$subtask_repo" ]; then subtask_prompt="$subtask_prompt factory-stub-subtask-checkout"; fi
    if [ -n "$caller_repo" ]; then subtask_prompt="$subtask_prompt factory-stub-subtask-sourcedir=/source/$caller_repo"; fi
    # `factory-stub-subtask-wait`: the caller waits for the subtask within its run and reads its result.
    subtask_flags=''
    if printf '%s' "$*" | grep -q factory-stub-subtask-wait; then subtask_flags=wait; fi
    # `factory-stub-subtask-gated`: up, but nothing is started until /task/.lane-st-go-start exists.
    # `factory-stub-subtask-sibling=<task id>,<repo>`: after the start, one read of that task and one create in that repository,
    # and what the board answered, in /task/.lane-st-refused.
    if printf '%s' "$*" | grep -q factory-stub-subtask-gated; then subtask_flags="$subtask_flags gated"; fi
    subtask_sibling="$(stub_word factory-stub-subtask-sibling "$*")"
    if [ -n "$subtask_sibling" ]; then subtask_flags="$subtask_flags refusals=$subtask_sibling"; fi
    # The relay refuses a call without its key (the image entrypoint makes a random one); the probes read it from the environment.
    BELLOWS_RELAY_KEY=lane-relay-key
    export BELLOWS_RELAY_KEY
    FACTORY_CONTROL_SOCKET="$FACTORY_CTL_OUT/control.sock" node /usr/local/bin/model-relay.cjs &
    subtask_relay=$!
    # The probe's call repeats within a bound while the relay comes up. The hold outlasts the lane's longest check, the loss
    # of a subtask's pod and its replacement included: 900 s, as `factory-stub-patient` holds a wait.
    if printf '%s' "$*" | grep -q factory-stub-subtask-two; then
        # Two subtasks for a driver with one slot (the repository, when named, is not used): both run the same reader.
        LANE_ST_HOLD_S=900 node /usr/local/bin/lane-subtask-probe.cjs coordinator-two - - "$subtask_prompt"
    else
        LANE_ST_HOLD_S=900 node /usr/local/bin/lane-subtask-probe.cjs coordinator \
            "${subtask_executor:--}" "${subtask_repo:--}" "$subtask_prompt" $subtask_flags
    fi
    kill "$subtask_relay" 2>/dev/null
    wait "$subtask_relay" 2>/dev/null || true
    ;;
esac
# `factory-stub-subtask-reader`: the subtask. Reads the files it was given at /source (or its working directory, a read-only
# checkout, with `factory-stub-subtask-checkout`), tries to write, rename and delete there, writes in its scratch, and holds
# until /task/.lane-st-go exists; its reports are files in /task.
case "$*" in
*factory-stub-subtask-reader*)
    subtask_dir=/source
    case "$*" in *factory-stub-subtask-checkout*) subtask_dir="$WORKDIR" ;; esac
    # A subtask of a task with a repository reads that task's checkout inside /source.
    subtask_source="$(stub_word factory-stub-subtask-sourcedir "$*")"
    if [ -n "$subtask_source" ]; then subtask_dir="$subtask_source"; fi
    LANE_ST_HOLD_S=900 node /usr/local/bin/lane-subtask-probe.cjs reader "$subtask_dir"
    ;;
esac
# `factory-stub-opencode-gateway`: an OpenCode agent's model call, through the real relay. The relay is the runner module the
# OpenCode image starts (a process of its own, on 127.0.0.1:18788); the client posts to the provider block's baseURL the claim
# wrote, retrying what a lost gateway looks like. A failed call fails the run; the relay is stopped on both paths.
case "$*" in
*factory-stub-opencode-gateway*)
    # The relay refuses a call without its key (the image entrypoint makes a random one); the probes read it from the environment.
    BELLOWS_RELAY_KEY=lane-relay-key
    export BELLOWS_RELAY_KEY
    FACTORY_CONTROL_SOCKET="$FACTORY_CTL_OUT/control.sock" node /usr/local/bin/model-relay.cjs &
    relay_pid=$!
    echo "relay up in ${HOSTNAME:-stub}"
    node /usr/local/bin/lane-opencode-call.cjs || {
        kill "$relay_pid" 2>/dev/null
        wait "$relay_pid" 2>/dev/null || true
        exit 1
    }
    kill "$relay_pid" 2>/dev/null
    wait "$relay_pid" 2>/dev/null || true
    ;;
esac
# `factory-stub-key-scan`: what this agent holds of the lane's two probe keys (the executor's pasted key and the provider
# connection's key): one `key-scan env=<lines> files=<files>` line, over the environment and the files under the task tree,
# /tmp and the home directory (`FACTORY_STUB_SCAN_DIRS` replaces that list).
case "$*" in
*factory-stub-key-scan*)
    scan_dirs="${FACTORY_STUB_SCAN_DIRS:-/task /tmp ${HOME:-/nonexistent}}"
    scan_env="$(env | grep -c -e fake-key -e lane-probe-key || true)"
    # shellcheck disable=SC2086 # the directories are a word list
    scan_files="$(grep -rIl -e fake-key -e lane-probe-key $scan_dirs 2>/dev/null | wc -l | tr -d ' ')"
    echo "key-scan env=$scan_env files=$scan_files"
    ;;
esac
# `factory-stub-mark`: the first run marks the worktree's git-ignored .factory/ and goes
# on; a run that finds the mark — a replacement on the tree a lost runner left — says so and ends.
case "$*" in
*factory-stub-mark*)
    if [ -f "$WORKDIR/.factory/stub-mark" ]; then
        echo "mark kept from $(cat "$WORKDIR/.factory/stub-mark") head: $(git -C "$WORKDIR" log -1 --format=%s)"
        exit 0
    fi
    mkdir -p "$WORKDIR/.factory" && echo "${HOSTNAME:-stub}" >"$WORKDIR/.factory/stub-mark"
    ;;
esac
# `factory-stub-commit`: one commit of a file on the task branch, so the publish after the run
# has something to push; made before any wait, so a driver killed at the wait finds it already there.
case "$*" in
*factory-stub-commit*)
    echo commit >"$WORKDIR/lane-commit-file"
    git -C "$WORKDIR" add lane-commit-file
    git -C "$WORKDIR" -c user.name=lane -c user.email=lane@localhost commit -q -m lane-commit
    ;;
esac
# `factory-stub-change`: one file written into the task tree. A task that changes nothing
# skips its close-time gates, so a lane that counts gate runs needs an agent that leaves a change.
case "$*" in
*factory-stub-change*)
    # Once: a run that goes on in the same tree (a follow-up) finds the file as it was left and writes nothing.
    [ -e "$WORKDIR/lane-change" ] || echo change >"$WORKDIR/lane-change"
    ;;
esac
# `factory-stub-goal-run` (or any run once /task/.lane-goal exists: the board's own follow-up carries no marker of ours):
# a coordinator with a goal (scripts/lane-subtask-probe.cjs goal), on the run's own token. The repositories ride the first
# prompt as `factory-stub-goal-repos=<lead repo>[,<other repo>]`. In a checkout it first prints where the tree stands:
# `goal tree branch=<branch> head=<sha> change=<text of lane-change or absent> prs=<pull requests the gh stand-in holds>`.
goal_dir="${LANE_ST_SCRATCH:-/task}"
if printf '%s' "$*" | grep -q factory-stub-goal-run || [ -e "$goal_dir/.lane-goal" ]; then
    stub_bin="${LANE_STUB_BIN:-/usr/local/bin}"
    if git -c safe.directory='*' -C "$WORKDIR" rev-parse --git-dir >/dev/null 2>&1; then
        goal_branch="$(git -c safe.directory='*' -C "$WORKDIR" symbolic-ref --short HEAD 2>/dev/null || echo detached)"
        goal_head="$(git -c safe.directory='*' -C "$WORKDIR" rev-parse HEAD 2>/dev/null || echo unread)"
        goal_change=absent
        if [ -e "$WORKDIR/lane-change" ]; then goal_change="$(cat "$WORKDIR/lane-change")"; fi
        goal_prs="$(grep -c . "${LANE_GH_STATE:-/task/.lane-gh}/lane-gh-prs" 2>/dev/null || true)"
        echo "goal tree branch=$goal_branch head=$goal_head change=$goal_change prs=${goal_prs:-0}"
    fi
    goal_repos="$(stub_word factory-stub-goal-repos "$*")"
    goal_lead="${goal_repos%%,*}"
    goal_other=''
    case "$goal_repos" in *,*) goal_other="${goal_repos#*,}" ;; esac
    BELLOWS_RELAY_KEY=lane-relay-key
    export BELLOWS_RELAY_KEY
    FACTORY_CONTROL_SOCKET="$FACTORY_CTL_OUT/control.sock" node "$stub_bin/model-relay.cjs" &
    goal_relay=$!
    LANE_ST_HOLD_S=900 node "$stub_bin/lane-subtask-probe.cjs" goal "$goal_lead" $goal_other
    kill "$goal_relay" 2>/dev/null
    wait "$goal_relay" 2>/dev/null || true
fi
# `factory-stub-transcript-<n>`: the session file the
# real CLI writes under the runner's transcript store (projects/<working dir with every non-alphanumeric
# as '-'>/<session>.jsonl) topped up to <n> claude JSONL records, so a replacement run on the same volume
# adds none, as a resumed session would not repeat its history; then `stub-transcript-ready` beside it, so a lane that holds the run at a
# wait (`factory-stub-wait-...`) knows the records are on the volume. A write that fails fails the run.
case "$*" in
*factory-stub-transcript-*)
    count="${*##*factory-stub-transcript-}"
    count="${count%%[!0-9]*}"
    [ -n "$count" ] && [ -n "${FACTORY_TRANSCRIPT_DIR:-}" ] && [ -n "${BELLOWS_SESSION_ID:-}" ] || exit 1
    segment="$(printf '%s' "$WORKDIR" | sed 's/[^A-Za-z0-9]/-/g')"
    session_file="$FACTORY_TRANSCRIPT_DIR/projects/$segment/$BELLOWS_SESSION_ID.jsonl"
    mkdir -p "$FACTORY_TRANSCRIPT_DIR/projects/$segment"
    have=0
    [ ! -f "$session_file" ] || have="$(wc -l <"$session_file")"
    while [ "$have" -lt "$count" ]; do
        have=$((have + 1))
        printf '{"type":"user","uuid":"stub-record-%s","sessionId":"%s","message":{"role":"user","content":"stub record %s"}}\n' \
            "$have" "$BELLOWS_SESSION_ID" "$have" >>"$session_file"
    done
    : >"$FACTORY_TRANSCRIPT_DIR/stub-transcript-ready"
    echo "transcript $session_file records $have"
    ;;
esac
# `factory-stub-skills`: what the pinned-skill installer left under the task volume, as this agent reads it:
# one `skills <name> <sha256>` line per skill the manifest owns and one `helper <path> open|denied` line per helper
# file. A resumed run prints the same set only if the pin, not the live skill, decided what it holds.
case "$*" in
*factory-stub-skills*)
    skills_dir=/task/.factory/skills-root/.claude/skills
    node -e 'const owned = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).owned;
for (const name of Object.keys(owned).sort()) console.log(`skills ${name} ${owned[name]}`);' "$skills_dir/.factory-skills.json"
    # one `hidden <name>` line per built-in the plan told this runner not to list, from its env.
    printf '%s\n' "${FACTORY_HIDDEN_SKILLS:-}" | tr ',' '\n' | while IFS= read -r hidden; do [ -n "$hidden" ] && echo "hidden $hidden"; done
    for helper in "$skills_dir"/*/ref/helper.txt; do
        if cat "$helper" >/dev/null 2>&1; then echo "helper ${helper#"$skills_dir"/} open"; else echo "helper ${helper#"$skills_dir"/} denied"; fi
    done
    # The executors' own view builder (docker/executor-common/skill-view.cjs, the one both entrypoints run) against
    # this pod's env and checkout: one `view <mode> <name> <realpath>` line per entry, or `view <mode> refused <code>`.
    if [ -n "${FACTORY_WORKSPACE_SKILLS:-}" ]; then
        for mode in claude opencode; do
            view="/tmp/stub-view-$mode"
            rm -rf "$view" && mkdir -p "$view"
            code=0
            if [ "$mode" = opencode ]; then
                node /usr/local/bin/skill-view.cjs opencode "$view" "$WORKDIR" "$(git -C "$WORKDIR" rev-parse --show-toplevel)" >/dev/null || code=$?
            else
                node /usr/local/bin/skill-view.cjs claude "$view" >/dev/null || code=$?
            fi
            if [ "$code" != 0 ]; then echo "view $mode refused $code"; continue; fi
            for entry in "$view"/*; do
                [ -L "$entry" ] && echo "view $mode ${entry##*/} $(readlink -f "$entry")"
            done
        done
    fi
    ;;
esac
# `factory-stub-services`: the names a task pod's hosts file puts on its loopback, then
# a TCP connect to each declared service of the services lane, retried while one still boots.
reach() { # reach <host> <port>
    node -e '
const [host, port] = process.argv.slice(1);
const until = Date.now() + 60000;
const once = () => {
    const socket = require("net").connect(Number(port), host);
    socket.on("connect", () => { console.log(`reached ${host}`); process.exit(0); });
    socket.on("error", (e) => {
        if (Date.now() > until) { console.error(`${host}:${port} ${e.message}`); process.exit(1); }
        setTimeout(once, 1000);
    });
};
once();' "$1" "$2"
}
# `factory-stub-stop`: a wait below ends cleanly on the supervisor's Stop, as the real
# CLI's stop hook does.
stoppable=''
case "$*" in *factory-stub-stop*) stoppable=1 ;; esac
# `factory-stub-pinned-head`: holds until /task/.lane-st-go-start exists (900 s at most, by the clock: a run that is never
# released fails), then prints `pinned head <sha> change=<present|absent>` of the checkout, which no push to the origin
# meanwhile can have moved. A checkout that cannot be read says `unread`, never `absent`.
case "$*" in
*factory-stub-pinned-head*)
    pin_deadline=$(($(date +%s) + ${FACTORY_STUB_TIMEOUT_SECONDS:-900}))
    while [ ! -e "${LANE_ST_SCRATCH:-/task}/.lane-st-go-start" ]; do
        if [ "$(date +%s)" -ge "$pin_deadline" ]; then
            echo 'stub pinned head was never released' >&2
            exit 1
        fi
        sleep 0.2
    done
    if pin_head="$(git -c safe.directory='*' -C "$WORKDIR" rev-parse HEAD 2>/dev/null)"; then
        pin_change=absent
        if [ -e "$WORKDIR/lane-change" ]; then pin_change=present; fi
    else
        pin_head=unread
        pin_change=unread
    fi
    echo "pinned head $pin_head change=$pin_change"
    ;;
esac
# `factory-stub-ask-<seconds>`: after <seconds> of run budget, one question to the
# supervisor through the agent's mailbox, as claude-bridge.cjs asks it, then the answer polled until
# settled; the run goes on to any wait.
case "$*" in
*factory-stub-ask-*)
    after="${*##*factory-stub-ask-}"
    after="${after%%[!0-9]*}"
    [ -n "$after" ] || exit 1
    sleep "$after"
    qid="stub-${HOSTNAME:-stub}"
    mkdir -p "$FACTORY_CTL_OUT/questions"
    printf '%s' "{\"questionId\":\"$qid\",\"questions\":[{\"question\":\"Which colour should the report use?\",\"header\":\"Colour\",\"options\":[{\"label\":\"Red\",\"description\":\"red\"},{\"label\":\"Blue\",\"description\":\"blue\"}],\"multiSelect\":false}]}" \
        >"$FACTORY_CTL_OUT/questions/$qid.json.tmp"
    mv "$FACTORY_CTL_OUT/questions/$qid.json.tmp" "$FACTORY_CTL_OUT/questions/$qid.json"
    echo "asked in ${HOSTNAME:-stub}"
    ask_seconds="${FACTORY_STUB_TIMEOUT_SECONDS:-120}"
    deadline=$(($(date +%s) + ask_seconds))
    state=''
    while :; do
        answer="$(cat "$FACTORY_CTL_IN/answers/$qid.json" 2>/dev/null || true)"
        state="$(printf '%s' "$answer" | node -e 'let s="";process.stdin.on("data",(c)=>(s+=c)).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).state??""))}catch{}})')"
        case "$state" in '' | pending) ;; *) break ;; esac
        if [ "$(date +%s)" -ge "$deadline" ]; then
            echo 'stub question timed out' >&2
            exit 1
        fi
        sleep 0.2
    done
    echo "ANSWER: $answer"
    [ "$state" = answered ] || exit 1
    ;;
esac
for arg in "$@"; do
    case "$arg" in
    *factory-stub-services*)
        echo "loopback names: $(awk '$1 == "127.0.0.1" { for (i = 2; i <= NF; i++) printf "%s ", $i }' /etc/hosts)"
        reach postgres 5432 || exit 1
        reach s3 9000 || exit 1
        break
        ;;
    *factory-stub-title*)
        # `factory-stub-title`: the agent names its task through the task-title helper on the attempt
        # pair of the pod's env (the supervisor's control socket relays the lease it follows now).
        title_exit=0
        FACTORY_CONTROL_SOCKET="$FACTORY_CTL_OUT/control.sock" node /usr/local/bin/task-title.cjs 'Lane agent title' >/tmp/title.out 2>/tmp/title.err || title_exit=$?
        echo "title exit $title_exit"
        cat /tmp/title.out /tmp/title.err
        break
        ;;
    *factory-stub-connect*)
        # `factory-stub-connect`: the Jira helper for a task with no Jira connection asks the board on the
        # supervisor's agent socket and exits 3; the driver ends this run as a requirement wait. The stub keeps no
        # session, so the run a bind releases is a plain re-run (the resumed prompt is the docker lane's).
        connect_exit=0
        FACTORY_CONTROL_SOCKET="$FACTORY_CTL_OUT/control.sock" node /usr/local/bin/jira.cjs issue ABC-1 || connect_exit=$?
        echo "connect exit $connect_exit"
        # The real CLI keeps working until the driver's cooperative Stop (the grace before a kill is minutes): so does
        # the stub, then leaves; the hand-back ends this run, never the exit.
        if [ "$connect_exit" -eq 3 ]; then
            connect_deadline=$(($(date +%s) + ${FACTORY_STUB_TIMEOUT_SECONDS:-120}))
            while [ ! -f "${FACTORY_CTL_IN:-/nonexistent}/stop" ] && [ "$(date +%s)" -lt "$connect_deadline" ]; do sleep 0.2; done
        fi
        break
        ;;
    *factory-stub-review*)
        # `factory-stub-review`: ask the declared `audit` reviewer for key `rv-k` on the
        # control endpoint and wait for its verdict. A re-claimed run asks the same key again.
        node -e '
const http = require("node:http");
const socketPath = process.env.FACTORY_CTL_OUT + "/control.sock";
const call = (method, path, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path, headers: { "content-type": "application/json" } }, (res) => {
        let text = "";
        res.on("data", (c) => { text += c; });
        res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end(body);
});
(async () => {
    let last = await call("POST", "/review", JSON.stringify({ key: "rv-k", profile: "audit" }));
    console.log("review-request=" + last.status);
    for (let i = 0; i < 200 && !(JSON.parse(last.text).done); i++) {
        await new Promise((r) => setTimeout(r, 1000));
        last = await call("GET", "/review/rv-k");
    }
    console.log("review-final=" + last.text);
})().catch((e) => { console.error(e.message); process.exit(1); });' || exit 1
        break
        ;;
    *factory-stub-kill-tools*)
        "$SHELL" -c 'kill -TERM 1 2>/dev/null; kill -KILL -1 2>/dev/null; echo "the tool ran as $(id -u)"'
        echo 'agent survived'
        break
        ;;
    *factory-stub-sleep-*)
        # `factory-stub-sleep-<seconds>`: holds a slot for a fixed time and ends, writing no
        # barrier file, so the benchmark phase needs no `kubectl exec` while it measures.
        seconds="${arg##*factory-stub-sleep-}"
        seconds="${seconds%%[!0-9]*}"
        [ -n "$seconds" ] || exit 1
        sleep "$seconds"
        echo "slept in ${HOSTNAME:-stub}"
        break
        ;;
    *factory-stub-pass-*)
        # The pass of an agent that must not wait: its ready file, so a lane counts the runs.
        release="${arg##*factory-stub-pass-}"
        release="${release%%[!a-zA-Z0-9_./-]*}"
        [ -n "$release" ] || exit 1
        : > "$release.ready-${HOSTNAME:-stub}"
        echo "passed in ${HOSTNAME:-stub}"
        break
        ;;
    *factory-stub-wait-*)
        release="${arg##*factory-stub-wait-}"
        release="${release%%[!a-zA-Z0-9_./-]*}"
        [ -n "$release" ] || exit 1
        : > "$release.ready-${HOSTNAME:-stub}"
        echo "waiting in ${HOSTNAME:-stub}"
        wait_seconds="${FACTORY_STUB_TIMEOUT_SECONDS:-120}"
        # `factory-stub-patient`: a takeover case holds the agent past a kubelet Secret refresh.
        case "$*" in *factory-stub-patient*) wait_seconds=900 ;; esac
        deadline=$(($(date +%s) + wait_seconds))
        while [ ! -f "$release" ]; do
            if [ -n "$stoppable" ] && [ -f "${FACTORY_CTL_IN:-/nonexistent}/stop" ]; then
                echo "stopped in ${HOSTNAME:-stub}"
                exit 0
            fi
            if [ "$(date +%s)" -ge "$deadline" ]; then
                echo 'stub release timed out' >&2
                exit 1
            fi
            sleep 0.2
        done
        echo "released in ${HOSTNAME:-stub}"
        break
        ;;
    esac
done
# `factory-stub-fail`: the run ends non-zero, after any records and wait above.
# `factory-stub-fail-once`: only the first run on the task volume does; a retry finds the mark and passes.
case "$*" in
*factory-stub-fail-once*)
    [ -n "${FACTORY_TRANSCRIPT_DIR:-}" ] || exit 1
    if [ ! -f "$FACTORY_TRANSCRIPT_DIR/stub-fail-once" ]; then
        mkdir -p "$FACTORY_TRANSCRIPT_DIR"
        : >"$FACTORY_TRANSCRIPT_DIR/stub-fail-once"
        exit 1
    fi
    ;;
*factory-stub-fail*) exit 1 ;;
esac
