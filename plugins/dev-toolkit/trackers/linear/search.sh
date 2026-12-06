#!/bin/sh
# Search Linear issues in the trackers contract: one JSON array whatever tracker is searched. The
# filter is the runner's IssueFilter: every given flag is one clause, ANDed.
#
#   sh search.sh [--team KEY] [--state NAME] [--assignee me|<email>] [--label L] [--project P]
#                [--text T] [--limit N]
#
# --state, --label and --project match by name, case-insensitively; --team by key; --text is a
# contains match on the issue's content. --assignee me is the logged-in user, an address (it holds
# an @) matches by email; any other assignee is refused. --jql cannot be expressed here and is
# refused (exit 2), as is a value starting with @ (linear reads that as a file). Values travel as
# JSON strings (built by jq), so `--text 123` stays text. At least one filter is required; --limit is 1..100,
# default 50. stdout is one JSON array of {ref, title, state, url}: state `open`, or `closed` for a
# completed or canceled issue. `[]` is printed only when linear exited 0 and answered well-formed
# empty nodes. A full page writes a note to stderr: there may be more.
#
# Exit: 2 usage or an unsupported filter, 4 linear/jq missing or not logged in, 5 unreadable or
# malformed answer (an errors list included) — one malformed node fails the whole read.
set -u

case "$0" in
    */*) dir="${0%/*}" ;;
    *) dir=. ;;
esac
. "$dir/../search-args.sh"
. "$dir/../json-read.sh"
parse_search "$@"

[ -z "$f_jql" ] || refuse_filter linear jql
for value in "$f_state" "$f_assignee" "$f_label" "$f_text" "$f_team" "$f_project"; do
    case "$value" in
        @*) refuse_filter linear "<value> (a value starting with @ is read as a file: $value)" ;;
    esac
done
case "$f_assignee" in
    '' | me) ;;
    *@*) ;;
    *) refuse_filter linear "assignee (me or an email only; got: $f_assignee)" ;;
esac

for tool in linear jq; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "search: $tool not on PATH" >&2
        exit 4
    }
done
linear auth whoami --no-input >/dev/null 2>&1 || {
    echo 'search: linear is not logged in — run: linear auth login' >&2
    exit 4
}

decl=
filter=
vars='{}'
add() { # <variable> <clause> <value>
    decl="${decl:+$decl, }\$$1: String!"
    filter="${filter:+$filter, }$2"
    vars="$(printf '%s' "$vars" | jq -c --arg k "$1" --arg v "$3" '. + {($k): $v}')" || exit 5
}
[ -z "$f_team" ] || add team 'team: { key: { eq: $team } }' "$f_team"
[ -z "$f_state" ] || add state 'state: { name: { eqIgnoreCase: $state } }' "$f_state"
case "$f_assignee" in
    '') ;;
    me) filter="${filter:+$filter, }assignee: { isMe: { eq: true } }" ;;
    *) add assignee 'assignee: { email: { eq: $assignee } }' "$f_assignee" ;;
esac
[ -z "$f_label" ] || add label 'labels: { name: { eqIgnoreCase: $label } }' "$f_label"
[ -z "$f_project" ] || add project 'project: { name: { eqIgnoreCase: $project } }' "$f_project"
[ -z "$f_text" ] || add text 'searchableContent: { contains: $text }' "$f_text"

query="query${decl:+($decl)} { issues(first: $f_limit, filter: { $filter }) { nodes { identifier title url state { type } } } }"

raw="$(linear api --no-input --variables-json "$vars" "$query")" || {
    echo 'search: linear could not run the search' >&2
    exit 5
}
json_valid "$raw" || {
    echo "search: the answer is not exactly one JSON document" >&2
    exit 5
}
[ "$(gql_errors "$raw")" = none ] || {
    echo 'search: linear answered with errors or a malformed errors value' >&2
    exit 5
}
rows="$(printf '%s' "$raw" | jq -e '
    def text: type == "string" and length > 0;
    if type == "object" and (has("errors") | not)
        and (.data.issues.nodes | type) == "array"
        and all(.data.issues.nodes[];
            type == "object" and (.identifier | text) and (.title | text) and (.url | text)
            and (.state.type | text))
    then .data.issues.nodes
        | map({ref: .identifier, title, state: (if .state.type == "completed" or .state.type == "canceled" then "closed" else "open" end), url})
    else empty end' 2>/dev/null)" || {
    echo 'search: linear answered something that is not a list of issues' >&2
    exit 5
}
printf '%s\n' "$rows"
note_full "$(printf '%s' "$rows" | jq 'length')"
