#!/bin/sh
# Post one comment on a Linear issue at most once: the same issue and text is one comment however
# often this runs. The body carries a hidden marker derived from the key (default: a hash of REF
# and the body); before posting, the thread is read and a comment holding the marker is reported,
# not posted again. After posting, the thread is read back to confirm.
#
#   sh comment.sh <REF> <body-file> [--key K]
#   URL=<the comment's url>   (a new comment's, or the existing one's)
#
# <REF> is whatever fetch.sh accepts. --key K names a different comment on purpose: the same issue
# with another key is another comment. Two runs at the same moment can both read "absent" and both
# post; there is no lock.
#
# Exit: 2 usage, 3 the issue does not exist, 4 linear/jq or cksum missing or not logged in, 5 unreadable
# or unconfirmed — the thread could not be read, the post failed, or the read-back did not show it.
# Exit 5 may have posted: rerunning is safe, it reads the thread first.
set -u

case "$0" in
    */*) dir="${0%/*}" ;;
    *) dir=. ;;
esac
. "$dir/../json-read.sh"

# Resolves the issue's id first, then posts through the GraphQL API, which reports success itself.
post_comment() {
    pc_issue="$(linear api --no-input --variable "id=$1" 'query($id: String!) { issue(id: $id) { id } }' 2>/dev/null)" || return 1
    json_valid "$pc_issue" && [ "$(gql_errors "$pc_issue")" = none ] || return 1
    pc_id="$(printf '%s' "$pc_issue" | jq -r 'if (.data.issue.id | type) == "string" then .data.issue.id else empty end' 2>/dev/null)"
    [ -n "$pc_id" ] || return 1
    pc_post="$(linear api --no-input --variable "issue=$pc_id" --variable "body=@$2" \
        'mutation($issue: String!, $body: String!) { commentCreate(input: { issueId: $issue, body: $body }) { success } }' 2>/dev/null)" || return 1
    json_valid "$pc_post" && [ "$(gql_errors "$pc_post")" = none ] || return 1
    [ "$(printf '%s' "$pc_post" | jq -r '.data.commentCreate.success' 2>/dev/null)" = true ]
}

. "$dir/../comment-core.sh"
