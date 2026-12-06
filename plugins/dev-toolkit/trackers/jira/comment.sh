#!/bin/sh
# Post one comment on a Jira issue at most once: the same issue and text is one comment however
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
# Exit: 2 usage, 3 the issue does not exist, 4 acli/jq/node or cksum missing or not logged in, 5 unreadable
# or unconfirmed — the thread could not be read, the post failed, or the read-back did not show it.
# Exit 5 may have posted: rerunning is safe, it reads the thread first.
set -u

case "$0" in
    */*) dir="${0%/*}" ;;
    *) dir=. ;;
esac

# The plain-text body becomes an ADF document; a URL argument was already checked against the
# logged-in site by the thread read, so the bare key posts to the right site.
post_comment() {
    node "$dir/adf.mjs" comment "$2" > "$work/comment.json" || return 1
    acli jira workitem comment create --key "$1" --body-file "$work/comment.json" --json
}

. "$dir/../comment-core.sh"
