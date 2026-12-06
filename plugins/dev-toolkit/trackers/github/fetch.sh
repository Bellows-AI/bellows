#!/bin/sh
# Fetch one GitHub issue in the trackers contract: the same printed tokens and one normalized JSON
# shape whatever tracker owns the issue, so a caller never reads gh's field names.
#
#   sh fetch.sh <n-or-#n-or-URL> <out-dir>
#   REF=#12
#   N=12
#   STATE=open|closed
#   RAW_STATE=OPEN            (GitHub's own state spelling, for reports only)
#   TRACKER=github
#   FILE=<out-dir>/issue-12.json
#   SPEC=yes|no               (yes: the body's first non-blank line is the plan-issue spec marker)
#
# FILE is one JSON object: ref, title, body, state (open|closed), rawState, labels (names), parent
# (always null), children (always []), comments ([{author,createdAt,body,url}], oldest first), url,
# extra (always {}).
#
# Exit: 2 usage, 3 the issue does not exist, 4 gh/jq missing or not logged in, 5 unreadable or
# malformed answer.
set -u

case "$0" in
    */*) tdir="${0%/*}" ;;
    *) tdir=. ;;
esac
. "$tdir/../json-read.sh"

usage() {
    echo 'usage: fetch.sh <n-or-#n-or-URL> <out-dir>' >&2
    exit 2
}
[ $# -eq 2 ] || usage
out="$2"
[ -d "$out" ] || {
    echo "fetch: no such directory: $out" >&2
    usage
}
case "$1" in
    *github.com/*/issues/*)
        # The number is the path segment right after /issues/; a fragment, a query or a single
        # trailing slash may follow, anything else is not an issue URL — the same rule detect.sh
        # applies, so every URL it routes here also fetches.
        seg="${1#*'/issues/'}"
        num="${seg%%[!0-9]*}"
        rest="${seg#"$num"}"
        case "$num" in
            '' | *[!0-9]*) usage ;;
        esac
        case "$rest" in
            '' | '#'*) ;;
            '?'*) ;;
            '/') ;;
            *) usage ;;
        esac
        ;;
    '#'*) num="${1#'#'}" ;;
    [0-9]*) num="$1" ;;
    *) usage ;;
esac
case "$num" in
    '' | *[!0-9]*) usage ;;
esac
ref="#$num"

for tool in gh jq; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "fetch: $tool not on PATH" >&2
        exit 4
    }
done
gh auth status >/dev/null 2>&1 || {
    echo 'fetch: gh is not logged in — run: gh auth login' >&2
    exit 4
}

raw="$(gh issue view "$1" --json number,title,body,labels,comments,state,url 2>&1)"
rc=$?

# An answer that names the issue as missing is a verdict about the issue. Every other failed or
# malformed answer is unreadable: exit 5, never a silent empty read.
# Only gh's own failure (a non-zero exit and its message) can name the issue as missing; an answer
# that exited 0 and is not exactly one document is unreadable whatever text it holds.
if [ $rc -ne 0 ] && printf '%s' "$raw" | grep -qi 'could not resolve to an issue'; then
    echo "fetch: issue not found: $ref" >&2
    exit 3
fi
if [ $rc -ne 0 ] || ! json_valid "$raw"; then
    echo "fetch: no readable answer for $ref (exit $rc):" >&2
    printf '%s\n' "$raw" | head -n 20 >&2
    exit 5
fi
for path in number title body state url; do
    [ "$(printf '%s' "$raw" | jq -r ".$path == null" 2>/dev/null)" = false ] || {
        echo "fetch: answer for $ref lacks $path" >&2
        exit 5
    }
done
for field in labels comments; do
    [ "$(printf '%s' "$raw" | jq -r ".$field | type" 2>/dev/null)" = array ] || {
        echo "fetch: answer for $ref lacks $field" >&2
        exit 5
    }
done

# Every comment must be an object with a string body: a comment whose text cannot be read would
# otherwise read as "says nothing", and a caller searching the thread would trust its absence.
[ "$(printf '%s' "$raw" | jq -r '[.comments[] | select(type != "object" or (.body | type) != "string")] | length' 2>/dev/null)" = 0 ] || {
    echo "fetch: answer for $ref carries a comment without a readable body" >&2
    exit 5
}

raw_state="$(printf '%s' "$raw" | jq -r '.state')"
case "$raw_state" in
    CLOSED) state=closed ;;
    *) state=open ;;
esac

file="$out/issue-$num.json"
printf '%s' "$raw" | jq \
    --arg ref "$ref" \
    --arg state "$state" \
    --arg rawState "$raw_state" \
    --argjson labels "$(printf '%s' "$raw" | jq -c '[.labels[].name]')" \
    --argjson comments "$(printf '%s' "$raw" | jq -c '.comments | map({author: (.author.login // ""), createdAt: .createdAt, body: .body, url: (.url // "")}) | sort_by(.createdAt)')" \
    '{
        ref: $ref,
        title: .title,
        body: .body,
        state: $state,
        rawState: $rawState,
        labels: $labels,
        parent: null,
        children: [],
        comments: $comments,
        url: .url,
        extra: {}
    }' > "$file" || {
    echo "fetch: could not write the normalized issue for $ref" >&2
    exit 5
}

body="$(jq -r '.body // ""' "$file")"
spec=no
case "$(printf '%s\n' "$body" | sed -n '/[^[:space:]]/{p;q;}')" in
    '<!-- plan-issue spec v1 -->') spec=yes ;;
esac

echo "REF=$ref"
echo "N=$num"
echo "STATE=$state"
echo "RAW_STATE=$raw_state"
echo 'TRACKER=github'
echo "FILE=$file"
echo "SPEC=$spec"
