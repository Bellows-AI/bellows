#!/bin/sh
# Classify an issue argument: which tracker backend owns it. Pure argument classification, no
# network and no tool — the caller runs the backend's fetch.sh next.
#
#   sh detect.sh <argument>
#   TRACKER=github   (a github.com/.../issues/<n> URL, #<n>, or a bare number)
#   TRACKER=linear   (a linear.app URL, or a bare KEY-n such as ENG-12)
#
# Exit: 2 on anything it cannot classify. A bare key routes to Linear for now; the overlay/CLI
# rule that will also send Jira keys here arrives with the Jira backend.
set -u

usage() {
    echo 'usage: detect.sh <argument>' >&2
    exit 2
}
[ $# -eq 1 ] || usage
arg="$1"
case "$arg" in
    # An argument carrying a space is prose, never an issue reference.
    *' '*) usage ;;
esac
case "$arg" in
    *github.com/*/issues/*) echo 'TRACKER=github' ;;
    *linear.app/*) echo 'TRACKER=linear' ;;
    '#'*)
        case "$arg" in
            '#'|'#'*[!0-9]*) usage ;;
            *) echo 'TRACKER=github' ;;
        esac
        ;;
    [0-9]*)
        case "$arg" in
            *[!0-9]*) usage ;;
            *) echo 'TRACKER=github' ;;
        esac
        ;;
    *)
        # A tracker key: letters, then letters or digits, a dash, then one or more digits —
        # and nothing else. The last dash separates the key from its number.
        case "$arg" in
            *[!A-Za-z0-9-]*) usage ;;
        esac
        suffix="${arg##*-}"
        prefix="${arg%-*}"
        case "$suffix" in
            ''|*[!0-9]*) usage ;;
        esac
        case "$prefix" in
            [A-Za-z]*)
                case "$prefix" in
                    ''|*[!A-Za-z0-9]*) usage ;;
                    *) echo 'TRACKER=linear' ;;
                esac
                ;;
            *) usage ;;
        esac
        ;;
esac
