#!/usr/bin/env bash
# Shared helpers for the github-review-fix skill scripts. Source it, do not run it.
#
# Every script in this skill resolves the same triple — repo, PR, "who we are" —
# and keeps its state in the same per-PR run directory, so a run is resumable and
# two scripts never disagree about which PR they are working on.
# shellcheck shell=bash

GRF_PROG="${GRF_PROG:-github-review-fix}"

grf_die() { echo "$GRF_PROG: $*" >&2; exit 1; }

grf_need_cmd() { command -v "$1" >/dev/null 2>&1 || grf_die "$1 CLI not found"; }

# A PR number out of a number, "#123", or any github PR URL (with /files,
# #discussion_r… and friends attached). Empty input stays empty: the caller
# falls back to branch detection.
grf_pr_number() {
    local raw="${1:-}"
    [ -n "$raw" ] || { printf ''; return 0; }
    raw="${raw##*/pull/}"
    raw="${raw##*/pulls/}"
    raw="${raw#\#}"
    raw="${raw%%[!0-9]*}"
    printf '%s' "$raw"
}

# owner/repo out of a PR URL or an owner/repo string; empty for a bare number.
grf_repo_from_arg() {
    local raw="${1:-}" rest owner name
    case "$raw" in
        *github.com/*)
            rest="${raw#*github.com/}"
            owner="${rest%%/*}"
            rest="${rest#*/}"
            name="${rest%%/*}"
            [ -n "$owner" ] && [ -n "$name" ] && printf '%s/%s' "$owner" "$name"
            ;;
        */*) printf '%s' "$raw" ;;
        *) printf '' ;;
    esac
}

grf_detect_repo() {
    gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null ||
        grf_die "could not detect the repo (pass <owner/repo> or a PR URL)"
}

grf_detect_pr() {
    gh pr view --json number -q .number 2>/dev/null ||
        grf_die "could not detect a PR for the current branch (pass <PR>)"
}

# Who "we" are, for deciding whether a thread's last word is ours. The
# authenticated gh user is the account these scripts reply as; if that call
# fails (token without user scope, offline), fall back to the PR author.
grf_detect_me() {
    local me
    me="$(gh api user -q .login 2>/dev/null || true)"
    if [ -z "$me" ] || [ "$me" = "null" ]; then
        me="$(gh pr view "$GRF_PR" --repo "$GRF_REPO" --json author -q .author.login 2>/dev/null || true)"
    fi
    [ -n "$me" ] && [ "$me" != "null" ] ||
        grf_die "could not determine the authenticated gh user (gh api user failed and the PR author is unknown)"
    GRF_ME="$me"
}

# Sets GRF_REPO, GRF_PR, GRF_RUN. Accepts (pr_or_url, repo) in either order of
# omission; a URL carries both.
grf_resolve() {
    local raw_pr="${1:-}" raw_repo="${2:-}"
    [ -n "$raw_repo" ] || raw_repo="$(grf_repo_from_arg "$raw_pr")"
    GRF_PR="$(grf_pr_number "$raw_pr")"
    GRF_REPO="$raw_repo"
    [ -n "$GRF_REPO" ] || GRF_REPO="$(grf_detect_repo)"
    [ -n "$GRF_PR" ] || GRF_PR="$(grf_detect_pr)"
    GRF_RUN="${GRF_RUN_ROOT:-${TMPDIR:-/tmp}/github-review-fix}/${GRF_REPO//\//-}-$GRF_PR"
    mkdir -p "$GRF_RUN"
}

grf_repo_root() {
    git rev-parse --show-toplevel 2>/dev/null || grf_die "not inside a git work tree"
}

# One "<sha>\t<path>" line per dirty or untracked file. `ship` diffs this against
# the baseline taken before the agents ran, so it stages only what THIS run
# touched — `git add -A` would sweep in whatever else the working tree had.
#
# Both listings are read NUL-delimited: git's text output C-quotes a path with
# non-ASCII, tab or newline bytes (core.quotepath), and a quoted spelling
# matches no file — `[ -f ]` would record it ABSENT and `ship` would stage a
# name that does not exist. The two listings are disjoint (tracked changes vs
# untracked files), so there is nothing to dedupe.
grf_dirty_manifest() {
    {
        git diff HEAD --name-only -z
        git ls-files --others --exclude-standard -z
    } 2>/dev/null | while IFS= read -r -d '' f; do
        [ -n "$f" ] || continue
        if [ -f "$f" ]; then
            printf '%s\t%s\n' "$(shasum "$f" | awk '{print $1}')" "$f"
        else
            printf 'ABSENT\t%s\n' "$f"
        fi
    done
}

# Content hash of everything not yet committed — tracked edits plus the contents
# of untracked files. The gate stores it so `ship` can prove the checks ran on
# exactly the code being committed, not on an earlier version of it.
grf_fingerprint() {
    {
        git diff HEAD
        git ls-files --others --exclude-standard -z |
            while IFS= read -r -d '' f; do
                printf '=== %s\n' "$f"
                # `|| true`: an entry `cat` cannot read (an untracked directory, a
                # lost file) must contribute its name and no content — under the
                # callers' `set -e` a bare failure would kill this loop mid-list,
                # and the direct-call stamp would then hash a truncated stream
                # that the $()-call live check never reproduces.
                cat "$f" 2>/dev/null || true
            done
    } 2>/dev/null | shasum | awk '{print $1}'
}
