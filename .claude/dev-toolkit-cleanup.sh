#!/bin/sh
# This repository's extra teardown for a fix run, called by the fix skill's cleanup script with
# the raw issue tag (`4242`, `eng-12`) as its only argument — never the `fix<n>` resource prefix.
# It runs before the generic kind and docker teardown, so repo-specific removal wins: the
# kind-cluster helper below also removes the shared registry with the last cluster. Anything
# repo-specific that the generic cleanup does not know about goes here, not in a fork of that
# script.
set -u

tag="${1:-}"
case "$tag" in [0-9]* | [a-z]*-[0-9]*) ;; *) exit 0 ;; esac

failed=0
run() {
    echo "cleanup: $*"
    "$@" >/dev/null 2>&1 || {
        echo "cleanup: FAILED $*" >&2
        failed=1
    }
}

# The kind clusters this repo's lanes create: scripts/kind-cluster.sh also removes the shared
# registry with the last cluster, so prefer it over a bare delete.
if command -v kind >/dev/null 2>&1; then
    for c in $(kind get clusters 2>/dev/null | grep -E "^fix$tag(-|\$)"); do
        if [ -f "$(pwd)/scripts/kind-cluster.sh" ]; then
            run sh "$(pwd)/scripts/kind-cluster.sh" delete "$c"
        else
            run kind delete cluster --name "$c"
        fi
    done
fi

# Progress filters this repo's own test runs leak: they outlive their parent and never exit.
if [ -d /proc/self ]; then
    root="$(git rev-parse --show-toplevel 2>/dev/null)" && [ -n "$root" ] || root="$(pwd)"
    under="$(cd "$(dirname "$root")" && pwd -P)/"
    for pid in $(ps -wwAo pid=,ppid=,command= | awk -v under="$under" '
        $2 == 1 && index($0, under) && /claude-progress\.cjs/ {print $1}'); do
        run kill -KILL "$pid"
    done
fi

exit "$failed"
