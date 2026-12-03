#!/usr/bin/env bash
# The verification + landing half of the github-review-fix skill.
#
#   changed  - what the fix agents actually touched (before trusting their reports)
#   check    - run the repo's OWN commands, whole log kept on disk, stop on the
#              first red one, and stamp the tree that passed
#   ship     - refuse to commit unless that stamp still matches the tree, then
#              one commit + push and record the sha for the reply step
#
# The stamp is the point: an agent that edits a file after the tests ran would
# otherwise get its work committed under a green check it never passed.
#
# Usage:
#   pr-review-gate.sh changed [<PR|URL>] [<owner/repo>]
#   pr-review-gate.sh check "<cmd>" ["<cmd>" ...]
#   pr-review-gate.sh ship -m "<commit subject/body>" [--no-push] [--allow-unverified]
#
# Commands run from the repo root through `bash -c`, so `cd sub && npm test`
# works. Logs: <run dir>/gate-NN.log (whole log, never tailed away).
# Requires: git.
set -euo pipefail

GRF_PROG="pr-review-gate"
# shellcheck source=lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

grf_need_cmd git
grf_need_cmd gh   # only to resolve the run dir (repo + PR) the rest of the run uses

cmd_changed() {
    grf_resolve "${1:-}" "${2:-}"
    cd "$(grf_repo_root)"
    echo "working tree vs HEAD:"
    git status --porcelain
    echo
    git diff HEAD --stat
}

# Snapshot of what was already dirty BEFORE the fix agents ran. Without it `ship`
# cannot tell an agent's edit from the unrelated scratch file that was sitting in
# the tree, and a review-fix commit quietly carries someone else's work into the PR.
cmd_baseline() {
    grf_resolve "${1:-}" "${2:-}"
    cd "$(grf_repo_root)"
    grf_dirty_manifest > "$GRF_RUN/baseline.tsv"
    echo "$GRF_PROG: baseline of $(wc -l < "$GRF_RUN/baseline.tsv" | tr -d ' ') already-dirty path(s) in $GRF_RUN/baseline.tsv"
}

cmd_check() {
    [ $# -gt 0 ] || grf_die 'usage: pr-review-gate.sh check "<cmd>" ["<cmd>" ...]'
    grf_resolve "" ""
    cd "$(grf_repo_root)"

    local i=0 cmd log failed=0
    for cmd in "$@"; do
        i=$((i + 1))
        log="$GRF_RUN/gate-$(printf '%02d' "$i").log"
        echo "--- [$i/$#] $cmd"
        if bash -c "$cmd" > "$log" 2>&1; then
            echo "    PASS  ($log)"
        else
            echo "    FAIL  ($log)"
            echo "    ---- last 40 lines ----"
            tail -40 "$log" | sed 's/^/    /'
            failed=1
            break
        fi
    done

    if [ "$failed" -eq 1 ]; then
        rm -f "$GRF_RUN/gate.ok"
        echo "$GRF_PROG: gate RED — fix the cause and re-run check (full log kept)" >&2
        return 1
    fi

    grf_fingerprint > "$GRF_RUN/gate.ok"
    printf '%s\n' "$@" > "$GRF_RUN/gate.cmds"
    echo "$GRF_PROG: gate GREEN on $(cat "$GRF_RUN/gate.ok")"
}

cmd_ship() {
    local msg="" push=1 allow_unverified=0
    while [ $# -gt 0 ]; do
        case "$1" in
            -m | --message) msg="${2:?-m needs a message}"; shift 2 ;;
            --no-push) push=0; shift ;;
            --allow-unverified) allow_unverified=1; shift ;;
            *) grf_die "unknown argument '$1'" ;;
        esac
    done
    [ -n "$msg" ] || grf_die 'usage: pr-review-gate.sh ship -m "<commit message>" [--no-push]'

    grf_resolve "" ""
    cd "$(grf_repo_root)"

    [ -n "$(git status --porcelain)" ] || grf_die "nothing to commit — no fix landed"

    local now
    now="$(grf_fingerprint)"
    if [ "$allow_unverified" -eq 0 ]; then
        [ -f "$GRF_RUN/gate.ok" ] ||
            grf_die "no green gate for this run — run 'pr-review-gate.sh check ...' first"
        [ "$now" = "$(cat "$GRF_RUN/gate.ok")" ] ||
            grf_die "the tree changed after the gate went green — re-run 'check' on the current code"
    fi

    # Stage only what this run changed. `git add -A` would also commit whatever
    # else happened to be dirty — scratch scripts, another ticket's work — into
    # the PR being fixed.
    [ -f "$GRF_RUN/baseline.tsv" ] ||
        grf_die "no baseline for this run — run 'pr-review-gate.sh baseline' before the fix agents"
    local changed
    changed="$(grf_dirty_manifest | grep -vxF -f "$GRF_RUN/baseline.tsv" | cut -f2- || true)"
    [ -n "$changed" ] || grf_die "nothing changed since the baseline — the agents edited nothing"

    # One path per line, read quoted: a path with a space (`docs/my guide.md`) must never be
    # word-split into two. The same list is the commit's pathspec, so the commit holds exactly
    # the post-baseline edits — anything staged before the baseline (another ticket's work)
    # stays staged and is never shipped.
    local paths=() path
    while IFS= read -r path; do
        [ -n "$path" ] || continue
        paths+=("$path")
    done <<< "$changed"
    echo "$GRF_PROG: staging"
    printf '%s\n' "${paths[@]}" | sed 's/^/  /'
    git add -- "${paths[@]}"

    git commit -m "$msg" --only -- "${paths[@]}"
    local sha
    sha="$(git rev-parse --short HEAD)"

    if [ "$push" -eq 1 ]; then
        if git rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
            git push
        else
            git push -u origin HEAD
        fi
        # Only now: a sha recorded before a failed push gets quoted to reviewers as
        # "fixed in <sha>" for a commit that is not on the PR.
        printf '%s' "$sha" > "$GRF_RUN/sha"
        echo "$GRF_PROG: pushed $sha"
    else
        printf '%s' "$sha" > "$GRF_RUN/sha"
        echo "$GRF_PROG: committed $sha (not pushed)"
    fi
}

main() {
    local sub="${1:-}"
    shift || true
    case "$sub" in
        baseline) cmd_baseline "$@" ;;
        changed) cmd_changed "$@" ;;
        check) cmd_check "$@" ;;
        ship) cmd_ship "$@" ;;
        *) grf_die "unknown subcommand '${sub:-}'. Use: baseline | changed | check | ship" ;;
    esac
}

main "$@"
