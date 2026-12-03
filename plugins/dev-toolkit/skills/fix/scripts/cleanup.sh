#!/bin/sh
# Tear down what a fix run left running for one issue: kind clusters, compose projects, containers,
# volumes and networks named fix<N> or fix<N>-<what>, host processes still running in or naming one
# of its worktrees (<repo>-fix-<N> or <repo>-fix-<N>-<suffix>), and test-leaked orphans. The
# worktrees and branches stay — they hold the PR. Prints each removal; exits 1 if any failed.
#
#   sh cleanup.sh <issue-tag>     # run from the repository's main checkout
set -u

n="${1:-}"
case "$n" in *'
'*) n='' ;; esac
echo "$n" | grep -qE '^([0-9]+|[a-z][a-z0-9]*-[0-9]+)$' || {
    echo 'usage: cleanup.sh <issue-tag>' >&2
    exit 2
}
tag="fix$n"
named() { grep -E "^$tag(-|\$)"; }
root="$(pwd)"
failed=0
run() {
    echo "cleanup: $*"
    "$@" >/dev/null 2>&1 || {
        echo "cleanup: FAILED $*" >&2
        failed=1
    }
}

# The repository's own extra teardown — a kind-cluster helper, the progress filters its own test
# runs leak — lives in a hook beside its instructions, so it follows the repo without forking this
# script. It runs FIRST, before the generic kind and docker teardown below, so repo-specific
# removal (scripts/kind-cluster.sh also removes the shared registry with the last cluster) wins
# and the generic loops only catch leftovers. It gets the raw issue tag ($n, not the fix<n>
# prefix); its output passes through, and a failure folds into the exit status.
if [ -f "$root/.claude/dev-toolkit-cleanup.sh" ]; then
    echo "cleanup: sh $root/.claude/dev-toolkit-cleanup.sh $n"
    sh "$root/.claude/dev-toolkit-cleanup.sh" "$n" || {
        echo "cleanup: FAILED sh $root/.claude/dev-toolkit-cleanup.sh $n" >&2
        failed=1
    }
fi

if command -v kind >/dev/null 2>&1; then
    for c in $(kind get clusters 2>/dev/null | named); do
        run kind delete cluster --name "$c"
    done
fi

if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    for p in $(docker ps -a --format '{{.Label "com.docker.compose.project"}}' | sort -u | named); do
        run docker compose -p "$p" down --volumes --remove-orphans
    done
    for c in $(docker ps -a --format '{{.Names}}' | named); do run docker rm -f -v "$c"; done
    for v in $(docker volume ls -q | named); do run docker volume rm "$v"; done
    for w in $(docker network ls --format '{{.Name}}' | named); do run docker network rm "$w"; done
fi

# Never this script's own ancestry: the session running it may sit in the worktree.
self=''
p=$$
while [ -n "$p" ] && [ "$p" -gt 1 ]; do
    self="$self $p "
    p="$(ps -o ppid= -p "$p" | tr -d ' ')"
done
mine() { case "$self" in *" $1 "*) return 0 ;; *) return 1 ;; esac; }

# One snapshot, taken before any awk below runs: a matcher would otherwise match its own argv.
procs="$(ps -wwAo pid=,ppid=,command=)"
pids=''
for wt in $(git -C "$root" worktree list --porcelain | sed -n 's/^worktree //p' | grep -E -- "-fix-$n(-[^/]*)?\$"); do
    # lsof reports resolved paths (/var is /private/var on macOS); a command line carries either.
    real="$(cd "$wt" 2>/dev/null && pwd -P)" || real="$wt"
    for path in "$wt" "$real"; do
        # The path must end where it appears: <repo>-fix-82 must not match <repo>-fix-821.
        pids="$pids $(echo "$procs" | awk -v wt="$path" '{
            s = $0
            while ((i = index(s, wt)) > 0) {
                c = substr(s, i + length(wt), 1)
                if (c == "" || c == "/" || c == " ") { print $1; next }
                s = substr(s, i + 1)
            }
        }')"
    done
    if command -v lsof >/dev/null 2>&1; then
        pids="$pids $(lsof -d cwd -Fpn 2>/dev/null | awk -v wt="$real" '/^p/ {pid = substr($0, 2)} /^n/ {d = substr($0, 2); if (d == wt || index(d, wt "/") == 1) print pid}')"
    elif [ -d /proc/self ]; then
        # No lsof (a slim Linux image): the kernel names each process's working directory.
        for d in /proc/[0-9]*; do
            c="$(readlink "$d/cwd" 2>/dev/null)" || continue
            case "$c" in "$real" | "$real"/*) pids="$pids ${d#/proc/}" ;; esac
        done
    fi
done

victims=''
for pid in $(echo "$pids" | tr ' ' '\n' | grep -E '^[0-9]+$' | sort -un); do
    mine "$pid" || victims="$victims $pid"
done
if [ -n "$victims" ]; then
    echo "cleanup: kill -TERM$victims"
    # shellcheck disable=SC2086
    kill -TERM $victims 2>/dev/null
    # Grace: 5 s of elapsed time, ending as soon as every victim is gone. A victim counts as gone only when
    # kill -0 fails with ESRCH ("No such process"); sh cannot read errno, so the message is matched under
    # LC_ALL=C. Any other failure (EPERM) or success is not gone, so it falls through to the KILL below.
    # The deadline is a background `sleep 5`, not a poll count: sh has no clock finer than `date +%s`, and
    # the per-victim probes would stretch a count on a loaded host.
    gone() {
        err="$(LC_ALL=C kill -0 "$1" 2>&1)" && return 1
        case "$err" in *'No such process'*) return 0 ;; esac
        return 1
    }
    sleep 5 &
    deadline=$!
    stop_deadline() {
        kill "$deadline" 2>/dev/null
        wait "$deadline" 2>/dev/null
    }
    trap 'stop_deadline' EXIT
    trap 'stop_deadline; exit 130' INT TERM HUP
    while kill -0 "$deadline" 2>/dev/null; do
        alive=''
        for pid in $victims; do gone "$pid" || alive="$alive $pid"; done
        [ -z "$alive" ] && break
        sleep 0.1
    done
    stop_deadline
    trap - EXIT INT TERM HUP
    for pid in $victims; do
        kill -0 "$pid" 2>/dev/null && run kill -KILL "$pid"
    done
fi

[ "$failed" -eq 0 ] && echo "cleanup: $tag clean"
exit "$failed"
