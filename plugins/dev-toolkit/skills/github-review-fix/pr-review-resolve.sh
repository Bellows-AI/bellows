#!/usr/bin/env bash
# Resolve ANSWERED review threads on a pull request.
#
# A thread counts as answered when it is not already resolved and the LAST
# comment in it is ours (the authenticated gh user, or the PR author if that
# lookup fails; --replied-by swaps that login for another).
# "Carries at least one reply" is NOT the rule: a thread where we
# replied "fixed in abc123" and the reviewer came back with "no, still wrong at
# line 40" has replies but a live objection, and resolving it would hide that
# objection from humans as well as from the skill. That is the same "answered"
# rule pr-review-fix.sh uses to decide what to skip, so the two stay in step:
# pr-review-fix.sh list  -> what still needs work
# pr-review-resolve.sh   -> collapse what has already been dealt with
#
# Resolving is done over GraphQL (resolveReviewThread); the REST API cannot do
# it. Threads can be unresolved again from the UI, but this is still visible to
# everyone on the PR, so it DRY-RUNS by default and only writes with --apply.
#
# Usage:
#   pr-review-resolve.sh [--apply] [--author LOGIN] [--replied-by LOGIN]
#                        [--include-outdated] [<PR>] [<owner/repo>]
#
#   --apply              actually resolve (default: print what would be resolved)
#   --author LOGIN       only threads whose ROOT comment is by LOGIN
#   --replied-by LOGIN   treat LOGIN instead of us as "answered by": only
#                        threads whose LAST comment is by LOGIN
#   --include-outdated   also resolve threads marked outdated (default: yes,
#                        outdated threads are included; use --skip-outdated to drop them)
#   --skip-outdated      leave outdated threads alone
#
# PR / repo are auto-detected from the current branch when omitted.
# Requires: gh (authenticated with repo scope), jq.
set -euo pipefail

die() { echo "pr-review-resolve: $*" >&2; exit 1; }

command -v gh >/dev/null 2>&1 || die "gh CLI not found"
command -v jq >/dev/null 2>&1 || die "jq not found"

APPLY=0
AUTHOR=""
REPLIED_BY=""
SKIP_OUTDATED=0
ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --apply)            APPLY=1; shift ;;
    --author)           AUTHOR="${2:?--author needs a login}"; shift 2 ;;
    --replied-by)       REPLIED_BY="${2:?--replied-by needs a login}"; shift 2 ;;
    --include-outdated) SKIP_OUTDATED=0; shift ;;
    --skip-outdated)    SKIP_OUTDATED=1; shift ;;
    -h|--help)          awk 'NR>1 { if (/^#/) print; else exit }' "$0"; exit 0 ;;
    --*)                die "unknown flag '$1'" ;;
    *)                  ARGS+=("$1"); shift ;;
  esac
done

PR="${ARGS[0]:-}"
REPO="${ARGS[1]:-}"

[ -n "$REPO" ] || REPO="$(gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null)" \
  || die "could not detect repo (pass <owner/repo>)"
[ -n "$PR" ] || PR="$(gh pr view --json number -q .number 2>/dev/null)" \
  || die "could not detect PR for current branch (pass <PR>)"

OWNER="${REPO%%/*}"
NAME="${REPO##*/}"

# Who "we" are, for deciding whether a thread's last word is ours. Same lookup
# and same fallback as pr-review-fix.sh, so both scripts agree on "answered".
ME="$(gh api user -q .login 2>/dev/null || true)"
if [ -z "$ME" ] || [ "$ME" = "null" ]; then
  ME="$(gh pr view "$PR" --repo "$REPO" --json author -q .author.login 2>/dev/null || true)"
fi
[ -n "$ME" ] && [ "$ME" != "null" ] \
  || die "could not determine the authenticated gh user (gh api user failed and PR author is unknown)"

read -r -d '' QUERY <<'GRAPHQL' || true
query($owner: String!, $name: String!, $pr: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviewThreads(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          comments(first: 100) {
            totalCount
            nodes { author { login } }
          }
        }
      }
    }
  }
}
GRAPHQL

# --paginate walks reviewThreads via $endCursor; each page arrives as its own
# JSON object, so slurp them into one array of threads.
#
# An unconfirmed read never becomes "nothing to do": gh answering successfully
# but printing nothing, a null page or a page without an array of
# reviewThreads.nodes is inconclusive and fails here, naming the read. Only
# pages whose nodes array is present — empty included — pass.
threads="$(gh api graphql --paginate \
  -f query="$QUERY" -F owner="$OWNER" -F name="$NAME" -F pr="$PR" \
  | jq -s -e '
      # --paginate always emits at least one page, so an empty stream is a broken read.
      if length == 0 then error("threads fetch: no pages came back")
      else
          map(
              if (getpath(["data", "repository", "pullRequest", "reviewThreads", "nodes"]) | type) == "array"
              then .data.repository.pullRequest.reviewThreads.nodes
              else error("threads fetch: a page carries no reviewThreads.nodes array")
              end
          )
          | add // []
      end')"

# Pass the payload on stdin, never as an argv string: a busy PR's thread list
# blows past ARG_MAX and jq dies with "Argument list too long".
selected="$(printf '%s' "$threads" | jq -c \
  --arg author "$AUTHOR" \
  --arg repliedBy "$REPLIED_BY" \
  --arg me "$ME" \
  --argjson skipOutdated "$SKIP_OUTDATED" \
  '
  map(
    select(.isResolved | not)
    | select($skipOutdated == 0 or (.isOutdated | not))
    | . + {
        rootAuthor: (.comments.nodes[0].author.login // "?"),
        lastAuthor: (.comments.nodes[-1].author.login // "?")
      }
    # answered: the last word is ours, or the --replied-by login when given
    | select(.lastAuthor == (if $repliedBy == "" then $me else $repliedBy end))
    | select($author == "" or .rootAuthor == $author)
  )
  | .[]')"

total="$(printf '%s' "$threads" | jq 'length')"
unresolved="$(printf '%s' "$threads" | jq '[.[] | select(.isResolved | not)] | length')"
count="$(printf '%s' "$selected" | grep -c . || true)"

echo "PR #$PR ($REPO): $total threads, $unresolved unresolved, $count answered and resolvable"
[ "$count" -eq 0 ] && { echo "nothing to do"; exit 0; }

printf '%s\n' "$selected" | jq -r '"  \(.path)  root=\(.rootAuthor)  last=\(.lastAuthor)  replies=\(.comments.totalCount - 1)\(if .isOutdated then "  [outdated]" else "" end)"'

if [ "$APPLY" -eq 0 ]; then
  echo
  echo "dry run — re-run with --apply to resolve these $count threads"
  exit 0
fi

echo
ok=0
failed=0
while IFS= read -r thread; do
  [ -n "$thread" ] || continue
  tid="$(printf '%s' "$thread" | jq -r '.id')"
  if gh api graphql \
      -f query='mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { isResolved } } }' \
      -F id="$tid" >/dev/null 2>&1; then
    ok=$((ok + 1))
  else
    failed=$((failed + 1))
    echo "  FAILED $tid" >&2
  fi
  sleep 0.3
done <<< "$selected"

echo "resolved $ok thread(s), $failed failed"
[ "$failed" -eq 0 ]
