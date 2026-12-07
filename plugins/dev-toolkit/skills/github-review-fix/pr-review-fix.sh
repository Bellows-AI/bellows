#!/usr/bin/env bash
# Deterministic helpers for the github-review-fix skill.
#
# Everything mechanical in a review-fix run lives here so it is reproducible and
# never depends on the model issuing ad-hoc gh calls:
#   list        - fetch ALL line comments (paginated) + latest PR comment, emit
#                 only the UNANSWERED root threads as JSON.
#   plan        - bucket those comments by file and write one self-contained
#                 agent brief per file; emit the manifest as JSON.
#   reply       - post a threaded reply under one line comment.
#   reply-batch - post a threaded reply for every line of a resolutions file,
#                 skipping UNGROUNDED, appending the pushed sha.
#   status      - re-fetch and verify: every replied comment is now answered,
#                 report whatever is still open.
#
# ANSWERED means the LAST comment in a thread is ours (the authenticated gh
# user, or the PR author if that lookup fails) — not merely "the thread has a
# reply". pr-review-resolve.sh applies the identical rule.
#
# State for a run lives in $TMPDIR/github-review-fix/<owner>-<repo>-<pr>/ and is
# printed on stderr by every subcommand, so a run can be resumed or inspected.
#
# Usage:
#   pr-review-fix.sh list        [<PR|URL>] [<owner/repo>]
#   pr-review-fix.sh plan        [<PR|URL>] [<owner/repo>]
#   pr-review-fix.sh reply       <comment_id> <body> [<PR|URL>] [<owner/repo>]
#   pr-review-fix.sh reply-batch <resolutions_file> [--sha <sha>] [<PR|URL>] [<owner/repo>]
#   pr-review-fix.sh status      [<PR|URL>] [<owner/repo>]
#
# PR / repo are auto-detected from the current branch when omitted.
# Requires: gh (authenticated), jq.
set -euo pipefail

GRF_PROG="pr-review-fix"
# shellcheck source=lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

grf_need_cmd gh
grf_need_cmd jq

# Fetch every line comment + the latest PR-level comment, and emit the payload
# of unanswered threads. Raw pages are kept in the run dir.
fetch_payload() {
    # All line-level review comments, every page. --slurp merges pages into one
    # array of arrays; `add` flattens to a single array.
    #
    # An unconfirmed read never becomes "no work": gh answering successfully but
    # printing nothing, a null, a null page or a non-array page is inconclusive
    # and fails right here, naming the read. The outer -s requires exactly one
    # document — bare `jq -e` misses an empty stdin, which jq 1.6 exits 0 on —
    # and only a confirmed empty page (`[[]]`) passes as zero comments.
    gh api "repos/$GRF_REPO/pulls/$GRF_PR/comments" --paginate --slurp |
        jq -s -e '
            if length != 1 then
                error("comments fetch: expected one slurped page array, got \(length) documents")
            else
                .[0] as $pages
                | if ($pages | type) != "array" then
                    error("comments fetch: expected an array of pages, got \($pages | type)")
                elif any($pages[]; type != "array") then
                    error("comments fetch: a page is not an array")
                else
                    ($pages | add // [])
                end
            end
        ' > "$GRF_RUN/comments.json"

    # Latest PR-level (issue) comment, for context. Empty object if none — the
    # response confirmed there is no comment, which is different from nothing
    # having come back: gh --jq prints exactly one value, and an unconfirmed
    # read (empty output) fails here instead of reading as "no context".
    gh pr view "$GRF_PR" --repo "$GRF_REPO" --json comments \
        --jq '(.comments // []) | last | if . == null then {} else {author: (.author.login // "?"), body: (.body // "")} end' |
        jq -s -e '
            if length != 1 then
                error("latest comment read: expected one object, got \(length) documents")
            elif (.[0] | type) != "object" then
                error("latest comment read: expected an object, got \(.[0] | type)")
            else
                .[0]
            end
        ' > "$GRF_RUN/latest.json"

    # A root comment has in_reply_to_id == null; GitHub points every reply's
    # in_reply_to_id at the thread root, so a thread is the root plus its replies
    # in chronological order.
    #
    # A thread is ANSWERED only when the LAST comment in it is ours ($me). "Has
    # at least one reply" is NOT enough: reviewer opens -> we reply "fixed in
    # abc123" -> reviewer replies "no, still wrong at line 40" is a thread with
    # replies whose live objection is still unaddressed. Under the reply-count
    # rule that root was dropped and the skill reported "no open review
    # comments". Everything whose last word is not ours is emitted as unanswered,
    # with the thread's replies attached: the follow-up objection is the actual
    # work, and the brief must show it, not just the root comment.
    jq -n \
        --slurpfile comments_in "$GRF_RUN/comments.json" \
        --slurpfile latest_in "$GRF_RUN/latest.json" \
        --arg pr "$GRF_PR" \
        --arg repo "$GRF_REPO" \
        --arg me "$GRF_ME" \
        --arg run "$GRF_RUN" \
        '
        ($comments_in[0] // []) as $comments
        | ($latest_in[0] // {}) as $latest
        | ($comments | map(select(.in_reply_to_id != null))) as $replies
        | {
            pr: ($pr | tonumber),
            repo: $repo,
            run_dir: $run,
            latest_pr_comment: $latest,
            unanswered: (
              $comments
              | map(select(.in_reply_to_id == null))
              | map(
                  . as $root
                  | ([$root] + ($replies | map(select(.in_reply_to_id == $root.id)))) as $thread
                  | (($thread | sort_by(.created_at, .id) | last | .user.login) // "?") as $last_author
                  | select($last_author != $me)
                  | {
                      id: .id,
                      path: .path,
                      line: (.line // .original_line),
                      body: (.body // ""),
                      diff_hunk: (.diff_hunk // ""),
                      author: (.user.login // "?"),
                      html_url: (.html_url // ""),
                      replies: (
                        $thread
                        | sort_by(.created_at, .id)
                        | .[1:]
                        | map({author: (.user.login // "?"), body: (.body // "")})
                      )
                    }
                )
            )
          }'
}

cmd_list() {
    grf_resolve "${1:-}" "${2:-}"
    grf_detect_me
    fetch_payload > "$GRF_RUN/unanswered.json"
    cat "$GRF_RUN/unanswered.json"
    echo "$GRF_PROG: run dir $GRF_RUN ($(jq '.unanswered | length' "$GRF_RUN/unanswered.json") unanswered)" >&2
}

# One brief per file: everything a fix agent needs, assembled from the comment
# payload + the discovered repo contract + the static rules file. The agent is
# handed a path, not a prompt the model rewrote by hand.
cmd_plan() {
    grf_resolve "${1:-}" "${2:-}"
    [ -f "$GRF_RUN/unanswered.json" ] ||
        grf_die "no $GRF_RUN/unanswered.json — run 'pr-review-fix.sh list' first"

    local root briefs contract n=0
    root="$(grf_repo_root)"
    briefs="$GRF_RUN/briefs"
    rm -rf "$briefs"
    mkdir -p "$briefs"
    : > "$GRF_RUN/plan.tsv"

    contract="$GRF_RUN/contract.md"

    local path slug brief ids
    while IFS= read -r path; do
        [ -n "$path" ] || continue
        n=$((n + 1))
        slug="$(printf '%s' "$path" | tr -c 'A-Za-z0-9' '-' | sed 's/--*/-/g; s/^-//; s/-$//')"
        brief="$briefs/$(printf '%02d' "$n")-$slug.md"

        {
            printf '# Review-fix brief — `%s`\n\n' "$path"
            printf 'Repo: `%s`  PR: #%s\n' "$GRF_REPO" "$GRF_PR"
            printf 'Repo root: `%s`\n\n' "$root"
            printf 'You own exactly ONE file: `%s`. Other agents own the other files in this run —\n' "$path"
            printf 'do not edit theirs. You may add or edit the tests that cover your file.\n\n'

            printf '## Repo contract\n\n'
            if [ -f "$contract" ]; then
                cat "$contract"
            else
                printf 'Not discovered. Read the repo'"'"'s CLAUDE.md / AGENTS.md / README and its\n'
                printf 'package.json / Makefile yourself before running anything.\n'
            fi
            printf '\n'

            printf '## Comments to address\n\n'
            jq -r --arg p "$path" '
                .unanswered[] | select(.path == $p) |
                "### comment \(.id) — \(.path):\(.line) (by \(.author))\n\n\(.body)\n\nDiff hunk:\n\n```diff\n\(.diff_hunk)\n```\n" +
                ([.replies[]? | "\n**Reply by \(.author):**\n\n\(.body)\n"] | join(""))
            ' "$GRF_RUN/unanswered.json"

            printf '## PR-level context (latest PR comment)\n\n'
            jq -r 'if (.latest_pr_comment | length) == 0 then "_none_" else "**\(.latest_pr_comment.author)**: \(.latest_pr_comment.body)" end' \
                "$GRF_RUN/unanswered.json"
            printf '\n\n'

            cat "$SKILL_DIR/brief-rules.md"

            printf '\n## Return format (exact)\n\n'
            printf 'One line per comment id, nothing else:\n\n```\n'
            jq -r --arg p "$path" '.unanswered[] | select(.path == $p) | "\(.id): <what changed and why, one line>"' \
                "$GRF_RUN/unanswered.json"
            printf '```\n\nUse `<id>: UNGROUNDED — <reason>` for any comment you could not ground.\n'
        } > "$brief"

        ids="$(jq -r --arg p "$path" '[.unanswered[] | select(.path == $p) | .id | tostring] | join(",")' "$GRF_RUN/unanswered.json")"
        printf '%s\t%s\t%s\n' "$path" "$brief" "$ids" >> "$GRF_RUN/plan.tsv"
    done < <(jq -r '[.unanswered[].path] | unique | .[]' "$GRF_RUN/unanswered.json")

    [ "$n" -gt 0 ] || grf_die "nothing to plan — .unanswered is empty"

    jq -R -s -c 'split("\n") | map(select(length > 0)) | map(split("\t")) |
        map({file: .[0], brief: .[1], comment_ids: (.[2] | split(",") | map(tonumber))})' \
        "$GRF_RUN/plan.tsv"
    echo "$GRF_PROG: $n brief(s) in $briefs" >&2
}

cmd_reply() {
    local comment_id="${1:?usage: pr-review-fix.sh reply <comment_id> <body> [<PR>] [<owner/repo>]}"
    local body="${2:?reply body required}"
    grf_resolve "${3:-}" "${4:-}"

    gh api --method POST \
        "repos/$GRF_REPO/pulls/$GRF_PR/comments/$comment_id/replies" \
        -f body="$body" \
        --jq '"replied: " + (.html_url // "ok")'
}

# Resolutions file: one line per comment, "<id>: <resolution>" (a tab also
# works). Blank lines and #-comments ignored. UNGROUNDED lines are skipped, so
# an agent's raw return block can be pasted in verbatim.
cmd_reply_batch() {
    local file="${1:?usage: pr-review-fix.sh reply-batch <resolutions_file> [--sha <sha>] [<PR>] [<owner/repo>]}"
    shift
    local sha="" args=()
    while [ $# -gt 0 ]; do
        case "$1" in
            --sha) sha="${2:?--sha needs a value}"; shift 2 ;;
            --*) grf_die "unknown flag '$1'" ;;
            *) args+=("$1"); shift ;;
        esac
    done
    [ -f "$file" ] || grf_die "resolutions file not found: $file"
    grf_resolve "${args[0]:-}" "${args[1]:-}"
    if [ -z "$sha" ] && [ -f "$GRF_RUN/sha" ]; then
        sha="$(cat "$GRF_RUN/sha")"
    fi

    local known=""
    if [ -f "$GRF_RUN/unanswered.json" ]; then
        known="$(jq -r '[.unanswered[].id | tostring] | join(" ")' "$GRF_RUN/unanswered.json")"
    fi

    local line id text ok=0 skipped=0 failed=0 url
    local re='^[[:space:]]*([0-9]+)[[:space:]]*[:[:space:]-]+(.+)$'
    while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in '' | '#'*) continue ;; esac
        if [[ ! "$line" =~ $re ]]; then
            echo "  SKIP (unparsable, expected '<id>: <text>'): $line" >&2
            skipped=$((skipped + 1))
            continue
        fi
        id="${BASH_REMATCH[1]}"
        text="${BASH_REMATCH[2]}"

        if printf '%s' "$text" | grep -qi '^ungrounded'; then
            echo "  skip $id — UNGROUNDED"
            skipped=$((skipped + 1))
            continue
        fi
        if [ -n "$known" ] && ! printf ' %s ' "$known" | grep -q " $id "; then
            echo "  SKIP $id — not in this run's unanswered list (stale id?)" >&2
            skipped=$((skipped + 1))
            continue
        fi
        if [ -n "$sha" ] && ! printf '%s' "$text" | grep -q "$sha"; then
            text="$text ($sha)"
        fi

        if url="$(gh api --method POST \
            "repos/$GRF_REPO/pulls/$GRF_PR/comments/$id/replies" \
            -f body="$text" --jq '.html_url // "ok"' 2>"$GRF_RUN/reply-$id.err")"; then
            printf '%s\t%s\n' "$id" "$text" >> "$GRF_RUN/replied.tsv"
            echo "  replied $id — $url"
            rm -f "$GRF_RUN/reply-$id.err"
            ok=$((ok + 1))
        else
            echo "  FAILED $id — see $GRF_RUN/reply-$id.err" >&2
            failed=$((failed + 1))
        fi
        sleep 0.3
    done < "$file"

    echo "$GRF_PROG: $ok replied, $skipped skipped, $failed failed"
    # Nothing posted is not success: every line was UNGROUNDED, stale or malformed,
    # and the run would otherwise read as "all comments answered".
    [ "$failed" -eq 0 ] || return 1
    [ "$ok" -gt 0 ] || [ "$skipped" -eq 0 ] ||
        grf_die "posted nothing ($skipped skipped) — the resolutions file did not match this run"
}

# Did the run actually land? Re-fetches and checks that nothing we replied to is
# still unanswered (a failed or PR-level reply leaves the thread open).
cmd_status() {
    grf_resolve "${1:-}" "${2:-}"
    grf_detect_me
    fetch_payload > "$GRF_RUN/status.json"

    local open replied stuck
    open="$(jq -r '[.unanswered[].id | tostring] | join(" ")' "$GRF_RUN/status.json")"
    replied=""
    [ -f "$GRF_RUN/replied.tsv" ] && replied="$(cut -f1 "$GRF_RUN/replied.tsv" | sort -u | tr '\n' ' ')"

    echo "PR #$GRF_PR ($GRF_REPO): $(jq '.unanswered | length' "$GRF_RUN/status.json") thread(s) still unanswered"
    jq -r '.unanswered[] | "  \(.id)  \(.path):\(.line)  by \(.author)"' "$GRF_RUN/status.json"

    stuck=""
    local id
    for id in $replied; do
        printf ' %s ' "$open" | grep -q " $id " && stuck="$stuck $id"
    done
    if [ -n "$stuck" ]; then
        echo "$GRF_PROG: replied but still unanswered —$stuck" >&2
        return 1
    fi
    # A run that replied to nothing while threads are still open is not a pass:
    # "no ids to check" would otherwise be indistinguishable from "all confirmed".
    if [ -z "$replied" ] && [ -n "$open" ]; then
        echo "$GRF_PROG: this run posted no replies, yet threads are still unanswered" >&2
        return 1
    fi
    [ -n "$replied" ] && echo "all $(printf '%s' "$replied" | wc -w | tr -d ' ') replied thread(s) confirmed answered"
    return 0
}

main() {
    local sub="${1:-}"
    shift || true
    case "$sub" in
        list) cmd_list "$@" ;;
        plan) cmd_plan "$@" ;;
        reply) cmd_reply "$@" ;;
        reply-batch) cmd_reply_batch "$@" ;;
        status) cmd_status "$@" ;;
        *) grf_die "unknown subcommand '${sub:-}'. Use: list | plan | reply | reply-batch | status" ;;
    esac
}

main "$@"
