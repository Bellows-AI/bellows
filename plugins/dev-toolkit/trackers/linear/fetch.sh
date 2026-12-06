#!/bin/sh
# Fetch one Linear issue in the trackers contract: the same printed tokens and one normalized JSON
# shape whatever tracker owns the issue, so a caller never reads Linear's field names. Comments and
# children are walked to the end page by page — bounded at 20 pages each; a longer answer is
# malformed, never silently truncated.
#
#   sh fetch.sh <KEY-or-URL> <out-dir>
#   REF=ENG-12
#   N=eng-12
#   STATE=open|closed
#   RAW_STATE=started         (Linear's own state type, for reports only)
#   TEAM=ENG
#   TRACKER=linear
#   FILE=<out-dir>/issue-eng-12.json
#   SPEC=yes|no               (yes: the body's first non-blank line is the plan-issue spec marker)
#
# FILE is one JSON object: ref, title, body, state (open|closed), rawState, labels (names), parent
# ({ref,title,body}|null), children ([{ref,title,state}]), comments ([{author,createdAt,body,url}],
# oldest first), url, extra ({team, branchName}).
#
# Exit: 2 usage, 3 the issue does not exist, 4 linear/jq/rm missing or not logged in, 5 unreadable or
# malformed answer (a connection whose pageInfo.hasNextPage is missing or not a boolean included).
set -u

case "$0" in
    */*) tdir="${0%/*}" ;;
    *) tdir=. ;;
esac
. "$tdir/../json-read.sh"

usage() {
    echo 'usage: fetch.sh <KEY-or-URL> <out-dir>' >&2
    exit 2
}
[ $# -eq 2 ] || usage
out="$2"
[ -d "$out" ] || {
    echo "fetch: no such directory: $out" >&2
    usage
}
# A bare ENG-n, or a linear.app URL whose path carries it (https://linear.app/<ws>/issue/ENG-n/<slug>).
# The key is the path segment right after /issue/ — never a workspace slug that merely looks like
# a key — under the same anchored check a bare key gets; a fragment, a query or the slug may
# follow. detect.sh applies the same rule, so every URL it routes here also fetches.
case "$1" in
    *linear.app/*)
        ref=
        case "$1" in
            *'/issue/'*)
                seg="${1#*'/issue/'}"
                key="${seg%%/*}"
                key="${key%%'?'*}"
                key="${key%%'#'*}"
                case "$key" in
                    [A-Za-z]*)
                        printf '%s\n' "$key" | grep -qE '^[A-Za-z][A-Za-z0-9]*-[0-9]+$' &&
                            ref="$(printf '%s\n' "$key" | tr '[:lower:]' '[:upper:]')"
                        ;;
                esac
                ;;
        esac
        ;;
    *)
        ref=
        case "$1" in
            [A-Za-z]*)
                printf '%s\n' "$1" | grep -qE '^[A-Za-z][A-Za-z0-9]*-[0-9]+$' &&
                    ref="$(printf '%s\n' "$1" | tr '[:lower:]' '[:upper:]')"
                ;;
        esac
        ;;
esac
[ -n "$ref" ] || usage

for tool in linear jq rm; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "fetch: $tool not on PATH" >&2
        exit 4
    }
done
linear auth whoami --no-input >/dev/null 2>&1 || {
    echo 'fetch: linear is not logged in — run: linear auth login' >&2
    exit 4
}

query='query($id: String!) { issue(id: $id) { identifier title description url branchName state { name type } team { key name } labels { nodes { name } } parent { identifier title description } children(first: 100) { nodes { identifier title state { type } } pageInfo { hasNextPage endCursor } } comments(first: 100) { nodes { body createdAt url user { name } } pageInfo { hasNextPage endCursor } } } }'
# stderr goes to its own file in the out directory, removed on every exit. An answer that names the
# issue as missing is a verdict about the issue: only a non-zero exit with the CLI's own message on
# stderr, or a well-formed errors array in one valid document below. Everything else — a non-zero
# exit, stdout that is not exactly one document, GraphQL errors, a bare null — is unreadable:
# exit 5, never a silent empty read, whatever text the answer holds.
errf="$out/.fetch-$$-err"
trap 'rm -f "$errf"' EXIT
raw="$(linear api --no-input --variable "id=$ref" "$query" 2>"$errf")"
rc=$?

if [ $rc -ne 0 ] && grep -qiE 'not found|could not find' "$errf"; then
    echo "fetch: issue not found: $ref" >&2
    exit 3
fi
if [ $rc -ne 0 ] || ! json_valid "$raw"; then
    echo "fetch: no readable answer for $ref (exit $rc):" >&2
    head -n 20 "$errf" >&2
    printf '%s\n' "$raw" | head -n 20 >&2
    exit 5
fi
errs="$(gql_errors "$raw")"
if [ "$errs" = bad ]; then
    echo "fetch: malformed GraphQL errors in the answer for $ref:" >&2
    printf '%s\n' "$raw" | head -n 20 >&2
    exit 5
fi
if [ "$errs" = errors ]; then
    if printf '%s' "$raw" | jq -r '.errors[].message' 2>/dev/null | grep -qiE 'not found|could not find'; then
        echo "fetch: issue not found: $ref" >&2
        exit 3
    fi
    echo "fetch: GraphQL errors in the answer for $ref:" >&2
    printf '%s\n' "$raw" | head -n 20 >&2
    exit 5
fi
if [ "$(printf '%s' "$raw" | jq -r '.data | type' 2>/dev/null)" != object ]; then
    echo "fetch: answer for $ref lacks data" >&2
    exit 5
fi
if [ "$(printf '%s' "$raw" | jq -r '.data | has("issue")')" = true ]; then
    [ "$(printf '%s' "$raw" | jq -r '.data.issue | type')" = object ] || {
        # A null or otherwise non-object issue is an unconfirmed read: the tracker did not say
        # the issue is missing, so it is unreadable — never a not-found verdict.
        echo "fetch: answer for $ref has a malformed issue" >&2
        exit 5
    }
else
    echo "fetch: answer for $ref lacks the issue" >&2
    exit 5
fi
for field in labels children comments; do
    [ "$(printf '%s' "$raw" | jq -r ".data.issue.$field.nodes | type" 2>/dev/null)" = array ] || {
        echo "fetch: answer for $ref lacks $field" >&2
        exit 5
    }
done
for path in '.data.issue.state.type' '.data.issue.team.key' '.data.issue.url'; do
    [ -n "$(printf '%s' "$raw" | jq -r "$path // empty" 2>/dev/null)" ] || {
        echo "fetch: answer for $ref lacks $path" >&2
        exit 5
    }
done

# A page query for one connection: the same node shape page 1 answered.
page_query() {
    case "$1" in
        comments)
            printf '%s' 'query($id: String!, $cursor: String!) { issue(id: $id) { comments(first: 100, after: $cursor) { nodes { body createdAt url user { name } } pageInfo { hasNextPage endCursor } } } }'
            ;;
        children)
            printf '%s' 'query($id: String!, $cursor: String!) { issue(id: $id) { children(first: 100, after: $cursor) { nodes { identifier title state { type } } pageInfo { hasNextPage endCursor } } } }'
            ;;
    esac
}

# Walk one connection to its last page, merging every page's nodes into PAGES_RESULT. Args: the
# field name and page 1's nodes array. Page 1's truth comes from $raw. A page that fails to answer,
# arrives malformed, or hides its cursor is exit 5 — and so is an answer with more than 20 pages,
# which is malformed data, never a silently truncated read.
PAGES_RESULT=
# Pagination metadata is mandatory on every page: a missing or non-boolean hasNextPage cannot say
# whether the connection is complete, and a truncated read taken for a whole thread would license
# a caller's write. Args: the answer's JSON and the field name.
require_page_info() {
    [ "$(printf '%s' "$1" | jq -r ".data.issue.$2.pageInfo.hasNextPage | type" 2>/dev/null)" = boolean ] || {
        echo "fetch: answer for $ref lacks the $2 pagination metadata" >&2
        exit 5
    }
}
pages_of() {
    p_field="$1"
    p_nodes="$2"
    require_page_info "$raw" "$p_field"
    p_has_next="$(printf '%s' "$raw" | jq -r ".data.issue.$p_field.pageInfo.hasNextPage" 2>/dev/null)"
    p_cursor="$(printf '%s' "$raw" | jq -r ".data.issue.$p_field.pageInfo.endCursor // empty" 2>/dev/null)"
    p_page=0
    while [ "$p_has_next" = true ]; do
        p_page=$((p_page + 1))
        if [ "$p_page" -gt 20 ]; then
            echo "fetch: $ref has more than 20 pages of $p_field" >&2
            exit 5
        fi
        if [ -z "$p_cursor" ]; then
            echo "fetch: answer for $ref has a next $p_field page without a cursor" >&2
            exit 5
        fi
        p_answer="$(linear api --no-input --variable "id=$ref" --variable "cursor=$p_cursor" "$(page_query "$p_field")" 2>&1)"
        p_rc=$?
        if [ $p_rc -ne 0 ] || ! json_valid "$p_answer"; then
            echo "fetch: no readable answer for $ref (a $p_field page, exit $p_rc):" >&2
            printf '%s\n' "$p_answer" | head -n 20 >&2
            exit 5
        fi
        if [ "$(gql_errors "$p_answer")" != none ]; then
            # A page that arrives with GraphQL errors is a partial read at best: the nodes it
            # carries must not be merged into a successful answer. Never a not-found verdict —
            # page 1 already answered for the issue.
            echo "fetch: GraphQL errors in a $p_field page for $ref:" >&2
            printf '%s\n' "$p_answer" | head -n 20 >&2
            exit 5
        fi
        if [ "$(printf '%s' "$p_answer" | jq -r '.data.issue | type' 2>/dev/null)" != object ] ||
            [ "$(printf '%s' "$p_answer" | jq -r ".data.issue.$p_field.nodes | type" 2>/dev/null)" != array ]; then
            echo "fetch: a $p_field page for $ref is malformed" >&2
            exit 5
        fi
        require_page_info "$p_answer" "$p_field"
        p_more="$(printf '%s' "$p_answer" | jq -c ".data.issue.$p_field.nodes" 2>/dev/null)"
        p_nodes="$(printf '{"a":%s,"b":%s}' "$p_nodes" "$p_more" | jq -c '.a + .b')"
        p_has_next="$(printf '%s' "$p_answer" | jq -r ".data.issue.$p_field.pageInfo.hasNextPage")"
        p_cursor="$(printf '%s' "$p_answer" | jq -r ".data.issue.$p_field.pageInfo.endCursor // empty")"
    done
    PAGES_RESULT="$p_nodes"
}

pages_of comments "$(printf '%s' "$raw" | jq -c '.data.issue.comments.nodes')"
comments="$PAGES_RESULT"
# Every comment on every page must be an object with a string body: a comment whose text cannot be
# read would otherwise read as "says nothing", and a caller searching the thread would trust its
# absence.
[ "$(printf '%s' "$comments" | jq -r '[.[] | select(type != "object" or (.body | type) != "string")] | length' 2>/dev/null)" = 0 ] || {
    echo "fetch: answer for $ref carries a comment without a readable body" >&2
    exit 5
}
pages_of children "$(printf '%s' "$raw" | jq -c '.data.issue.children.nodes')"
children="$PAGES_RESULT"

raw_state="$(printf '%s' "$raw" | jq -r '.data.issue.state.type')"
case "$raw_state" in
    completed | canceled) state=closed ;;
    *) state=open ;;
esac

if [ -n "$(printf '%s' "$raw" | jq -r '.data.issue.parent.identifier // empty')" ]; then
    parent="$(printf '%s' "$raw" | jq -c '{ref: .data.issue.parent.identifier, title: .data.issue.parent.title, body: (.data.issue.parent.description // "")}')"
else
    parent=null
fi

file="$out/issue-$(printf '%s' "$ref" | tr '[:upper:]' '[:lower:]').json"
printf '%s' "$raw" | jq \
    --arg ref "$ref" \
    --arg state "$state" \
    --arg rawState "$raw_state" \
    --argjson labels "$(printf '%s' "$raw" | jq -c '[.data.issue.labels.nodes[].name]')" \
    --argjson parent "$parent" \
    --argjson children "$(printf '%s' "$children" | jq -c 'map({ref: .identifier, title: .title, state: (if .state.type == "completed" or .state.type == "canceled" then "closed" else "open" end)})')" \
    --argjson comments "$(printf '%s' "$comments" | jq -c 'map({author: (.user.name // ""), createdAt: .createdAt, body: .body, url: (.url // "")}) | sort_by(.createdAt)')" \
    '{
        ref: $ref,
        title: .data.issue.title,
        body: (.data.issue.description // ""),
        state: $state,
        rawState: $rawState,
        labels: $labels,
        parent: $parent,
        children: $children,
        comments: $comments,
        url: .data.issue.url,
        extra: {team: .data.issue.team.key, branchName: (.data.issue.branchName // "")}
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
echo "N=$(printf '%s' "$ref" | tr '[:upper:]' '[:lower:]')"
echo "STATE=$state"
echo "RAW_STATE=$raw_state"
echo "TEAM=$(printf '%s' "$raw" | jq -r '.data.issue.team.key')"
echo 'TRACKER=linear'
echo "FILE=$file"
echo "SPEC=$spec"
