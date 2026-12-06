# Shared argument parsing of trackers/<tracker>/search.sh — sourced, never run on its own. The
# caller runs under `set -u` and calls `parse_search "$@"`; this file names no tracker.
#
#   --state S --assignee A --label L --text T --team K --project P --jql Q --limit N
#
# Each flag at most once, each with a non-empty value; an unknown flag or a positional argument is
# a refusal; at least one filter is required (--limit is not one); --limit is digits in 1..100,
# default 50. The values land in f_state f_assignee f_label f_text f_team f_project f_jql and
# f_limit (empty means not given). Every refusal is exit 2 with a usage line, before any tool check.
# `refuse_filter <tracker> <flag>` is the caller's exit 2 for a filter its backend cannot express;
# `note_full <count>` writes the limit-reached note to stderr.

SEARCH_LIMIT_DEFAULT=50
SEARCH_LIMIT_MAX=100

search_usage() {
    echo 'usage: search.sh [--state S] [--assignee A] [--label L] [--text T] [--team K] [--project P] [--jql Q] [--limit N]' >&2
    [ $# -eq 0 ] || echo "search: $1" >&2
    exit 2
}

parse_search() {
    f_state= f_assignee= f_label= f_text= f_team= f_project= f_jql= f_limit=
    while [ $# -gt 0 ]; do
        flag="$1"
        case "$flag" in
            --state | --assignee | --label | --text | --team | --project | --jql | --limit) ;;
            *) search_usage "unknown argument: $flag" ;;
        esac
        [ $# -ge 2 ] || search_usage "$flag needs a value"
        [ -n "$2" ] || search_usage "$flag needs a non-empty value"
        case "$flag" in
            --state) [ -z "$f_state" ] && f_state="$2" || search_usage "$flag given twice" ;;
            --assignee) [ -z "$f_assignee" ] && f_assignee="$2" || search_usage "$flag given twice" ;;
            --label) [ -z "$f_label" ] && f_label="$2" || search_usage "$flag given twice" ;;
            --text) [ -z "$f_text" ] && f_text="$2" || search_usage "$flag given twice" ;;
            --team) [ -z "$f_team" ] && f_team="$2" || search_usage "$flag given twice" ;;
            --project) [ -z "$f_project" ] && f_project="$2" || search_usage "$flag given twice" ;;
            --jql) [ -z "$f_jql" ] && f_jql="$2" || search_usage "$flag given twice" ;;
            --limit) [ -z "$f_limit" ] && f_limit="$2" || search_usage "$flag given twice" ;;
        esac
        shift 2
    done
    [ -n "$f_state$f_assignee$f_label$f_text$f_team$f_project$f_jql" ] || search_usage 'give at least one filter'
    : "${f_limit:=$SEARCH_LIMIT_DEFAULT}"
    case "$f_limit" in
        *[!0-9]*) search_usage "--limit is a number from 1 to $SEARCH_LIMIT_MAX" ;;
    esac
    [ "$f_limit" -ge 1 ] && [ "$f_limit" -le "$SEARCH_LIMIT_MAX" ] ||
        search_usage "--limit is a number from 1 to $SEARCH_LIMIT_MAX"
}

refuse_filter() {
    echo "$1 search cannot filter by --$2" >&2
    exit 2
}

note_full() {
    [ "$1" -ne "$f_limit" ] ||
        echo "search: $1 results — the limit; there may be more: narrow the filter or raise --limit" >&2
}
