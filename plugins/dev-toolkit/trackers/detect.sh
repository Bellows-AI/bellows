#!/bin/sh
# Classify an issue argument: which tracker backend owns it. Pure argument classification, no
# network and no tool — the caller runs the backend's fetch.sh next, and both agree on the same
# URL shapes: every URL that detects must also fetch.
#
#   sh detect.sh <argument>
#   TRACKER=github   (a github.com/.../issues/<n> URL, #<n>, or a bare number)
#   TRACKER=linear   (a linear.app/.../issue/<KEY>-<n> URL, or a bare KEY-n such as ENG-12)
#
# Exit: 2 on anything it cannot classify. A bare key routes to Linear for now; the overlay/CLI
# rule that will also send Jira keys here arrives with the Jira backend.
set -u

usage() {
    echo 'usage: detect.sh <argument>' >&2
    exit 2
}
# A tracker key: letters, then letters or digits, one dash, then one or more digits — nothing
# else. The last dash separates the key from its number.
is_key() {
    case "$1" in
        *[!A-Za-z0-9-]*) return 1 ;;
    esac
    suffix="${1##*-}"
    prefix="${1%-*}"
    case "$suffix" in
        '' | *[!0-9]*) return 1 ;;
    esac
    case "$prefix" in
        [A-Za-z]*)
            case "$prefix" in
                '' | *[!A-Za-z0-9]*) return 1 ;;
                *) return 0 ;;
            esac
            ;;
        *) return 1 ;;
    esac
}
[ $# -eq 1 ] || usage
arg="$1"
case "$arg" in
    # An argument carrying a space is prose, never an issue reference.
    *' '*) usage ;;
esac
case "$arg" in
    *github.com/*/issues/*)
        # The number is the path segment right after /issues/; a fragment, a query or a single
        # trailing slash may follow, anything else is not an issue URL.
        seg="${arg#*'/issues/'}"
        num="${seg%%[!0-9]*}"
        rest="${seg#"$num"}"
        case "$num" in
            '' | *[!0-9]*) usage ;;
        esac
        case "$rest" in
            '' | '#'*) echo 'TRACKER=github' ;;
            '?'*) echo 'TRACKER=github' ;;
            '/') echo 'TRACKER=github' ;;
            *) usage ;;
        esac
        ;;
    *linear.app/*)
        case "$arg" in
            *'/issue/'*)
                # The key is the path segment right after /issue/ — never a workspace slug that
                # merely looks like a key — under the same check a bare key gets.
                seg="${arg#*'/issue/'}"
                key="${seg%%/*}"
                key="${key%%'?'*}"
                key="${key%%'#'*}"
                is_key "$key" && echo 'TRACKER=linear' || usage
                ;;
            *) usage ;;
        esac
        ;;
    '#'*)
        case "$arg" in
            '#' | '#'*[!0-9]*) usage ;;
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
        is_key "$arg" && echo 'TRACKER=linear' || usage
        ;;
esac
