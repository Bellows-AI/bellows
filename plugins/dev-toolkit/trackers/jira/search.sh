#!/bin/sh
# Search Jira issues in the trackers contract: one JSON array whatever tracker is searched.
#
#   sh search.sh [--project P] [--state S] [--assignee me|<name>] [--label L] [--text T] [--limit N]
#   sh search.sh --jql <JQL> [--limit N]
#
# The flags become one JQL, clauses in a fixed order (project, status, assignee, labels, text)
# joined with AND, then ORDER BY updated DESC; values are quoted and escaped. --assignee me is
# currentUser(). --jql is passed verbatim and cannot be combined with another filter (exit 2).
# --team cannot be expressed and is refused (exit 2), never dropped. At least one filter is
# required; --limit is 1..100, default 50. stdout is one JSON array of {ref, title, state, url}:
# ref the key uppercased, state `closed` for a status in the done category, else `open`, url the
# scheme and host of the issue's own `self` plus /browse/<key>. `[]` is printed only when acli
# exited 0 and answered a well-formed empty list. A full page writes a note to stderr: there may
# be more.
#
# Exit: 2 usage or an unsupported filter, 4 acli/jq missing or not logged in, 5 unreadable or
# malformed answer — one malformed entry fails the whole read.
set -u

case "$0" in
    */*) dir="${0%/*}" ;;
    *) dir=. ;;
esac
. "$dir/../search-args.sh"
. "$dir/../json-read.sh"
parse_search "$@"

[ -z "$f_team" ] || refuse_filter jira team
if [ -n "$f_jql" ] && [ -n "$f_state$f_assignee$f_label$f_text$f_project" ]; then
    echo 'search: --jql cannot be combined with another filter' >&2
    exit 2
fi

for tool in acli jq; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "search: $tool not on PATH" >&2
        exit 4
    }
done
acli jira auth status >/dev/null 2>&1 || {
    echo 'search: acli is not logged in — run: acli jira auth login' >&2
    exit 4
}

# quote <value>: a JQL string literal, with \ and " escaped.
quote() {
    printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"
}
if [ -n "$f_jql" ]; then
    jql="$f_jql"
else
    jql=
    clause() { jql="${jql:+$jql AND }$1"; }
    [ -z "$f_project" ] || clause "project = $(quote "$f_project")"
    [ -z "$f_state" ] || clause "status = $(quote "$f_state")"
    case "$f_assignee" in
        '') ;;
        me) clause 'assignee = currentUser()' ;;
        *) clause "assignee = $(quote "$f_assignee")" ;;
    esac
    [ -z "$f_label" ] || clause "labels = $(quote "$f_label")"
    [ -z "$f_text" ] || clause "text ~ $(quote "$f_text")"
    jql="$jql ORDER BY updated DESC"
fi

raw="$(acli jira workitem search --jql "$jql" --fields summary,status --limit "$f_limit" --json)" || {
    echo 'search: acli could not run the search' >&2
    exit 5
}
json_valid "$raw" || {
    echo "search: the answer is not exactly one JSON document" >&2
    exit 5
}
rows="$(printf '%s' "$raw" | jq -e '
    def text: type == "string" and length > 0;
    if type == "array" and all(.[];
        type == "object" and (.key | text)
        and ((.self | text) and (.self | test("^https?://[^/]+")))
        and (.fields.summary | text)
        and (.fields.status.statusCategory.key | text))
    then map({
        ref: (.key | ascii_upcase),
        title: .fields.summary,
        state: (if .fields.status.statusCategory.key == "done" then "closed" else "open" end),
        url: ((.self | capture("^(?<origin>https?://[^/]+)").origin) + "/browse/" + .key)})
    else empty end' 2>/dev/null)" || {
    echo 'search: acli answered something that is not a list of work items' >&2
    exit 5
}
printf '%s\n' "$rows"
note_full "$(printf '%s' "$rows" | jq 'length')"
