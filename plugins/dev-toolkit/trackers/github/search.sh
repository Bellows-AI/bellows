#!/bin/sh
# Search GitHub issues in the trackers contract: one JSON array whatever tracker is searched.
#
#   sh search.sh [--state open|closed|all] [--assignee me|<login>] [--label L] [--text T] [--limit N]
#
# --assignee me is @me; --text is gh's --search; no --state means all states. --team, --project and
# --jql cannot be expressed here and are refused (exit 2), never dropped. At least one filter is
# required; --limit is 1..100, default 50. stdout is one JSON array of {ref, title, state, url}:
# ref `#<number>`, state `open` or `closed`. `[]` is printed only when gh exited 0 and answered a
# well-formed empty list. A full page (as many results as --limit) writes a note to stderr: there
# may be more.
#
# Exit: 2 usage or an unsupported filter, 4 gh/jq missing or not logged in, 5 unreadable or
# malformed answer — one malformed entry fails the whole read.
set -u

case "$0" in
    */*) dir="${0%/*}" ;;
    *) dir=. ;;
esac
. "$dir/../search-args.sh"
. "$dir/../json-read.sh"
parse_search "$@"

[ -z "$f_team" ] || refuse_filter github team
[ -z "$f_project" ] || refuse_filter github project
[ -z "$f_jql" ] || refuse_filter github jql
case "${f_state:-all}" in
    open | closed | all) ;;
    *) refuse_filter github "state (open, closed or all only; got: $f_state)" ;;
esac

for tool in gh jq; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "search: $tool not on PATH" >&2
        exit 4
    }
done
gh auth status >/dev/null 2>&1 || {
    echo 'search: gh is not logged in — run: gh auth login' >&2
    exit 4
}

set -- --state "${f_state:-all}"
if [ -n "$f_assignee" ]; then
    if [ "$f_assignee" = me ]; then set -- "$@" --assignee @me; else set -- "$@" --assignee "$f_assignee"; fi
fi
[ -z "$f_label" ] || set -- "$@" --label "$f_label"
[ -z "$f_text" ] || set -- "$@" --search "$f_text"

raw="$(gh issue list "$@" --json number,title,state,url --limit "$f_limit")" || {
    echo 'search: gh could not list the issues' >&2
    exit 5
}
json_valid "$raw" || {
    echo "search: the answer is not exactly one JSON document" >&2
    exit 5
}
rows="$(printf '%s' "$raw" | jq -e '
    if type == "array" and all(.[];
        type == "object"
        and (.number | type) == "number"
        and ((.title | type) == "string" and (.title | length) > 0)
        and ((.state | type) == "string" and (.state | length) > 0)
        and ((.url | type) == "string" and (.url | length) > 0))
    then map({ref: ("#" + (.number | tostring)), title, state: (if .state == "CLOSED" then "closed" else "open" end), url})
    else empty end' 2>/dev/null)" || {
    echo 'search: gh answered something that is not a list of issues' >&2
    exit 5
}
printf '%s\n' "$rows"
note_full "$(printf '%s' "$rows" | jq 'length')"
