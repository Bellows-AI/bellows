#!/bin/sh
# Classify an issue argument: which tracker backend owns it. For URLs, #numbers and bare numbers
# this is pure argument classification, no network and no tool. A bare KEY-n needs one bit the
# argument cannot carry — which tracker owns that key spelling — and the repository answers it:
# the overlay line `Issue tracker: jira` or `Issue tracker: linear` in .claude/dev-toolkit.md
# decides; without that line, the one tracker CLI that is installed and logged in does; with none
# or with both, the key is ambiguous and only the user can say.
#
#   sh detect.sh <argument>
#   TRACKER=github   (a github.com/.../issues/<n> URL, #<n>, or a bare number)
#   TRACKER=linear   (a linear.app/.../issue/<KEY>-<n> URL, or a bare KEY-n)
#   TRACKER=jira     (a <site>.atlassian.net/browse/<KEY>-<n> URL, or a bare KEY-n)
#
#   sh detect.sh --target
#   TRACKER=github|linear|jira  (which tracker a free-text request should publish to)
#
# --target answers for a free-text request, where the argument carries no tracker shape: the
# overlay line decides (`github` counts here); without it, the one tracker CLI of the three that is
# installed and logged in does; with none or with more than one, the target is ambiguous and only
# the user can say.
#
# Exit: 2 on anything it cannot classify, 5 when the overlay exists but cannot be read, 6 when a
# bare key or a target is ambiguous. The caller runs the chosen backend's fetch.sh next, and both
# agree on the same URL shapes: every URL that detects must also fetch.
set -u

usage() {
    echo 'usage: detect.sh [--target] <argument>' >&2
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
# The repository overlay answers which tracker owns an argument, without touching any CLI: echoes
# github, linear or jira; returns 1 when there is no overlay or no Issue tracker line; exits 5 when
# an overlay exists but cannot be read and 2 when its line names something else — a decision
# against every backend.
overlay_tracker() {
    top="$(git rev-parse --show-toplevel 2>/dev/null)" || top=
    [ -n "$top" ] && [ -e "$top/.claude/dev-toolkit.md" ] || return 1
    overlay="$top/.claude/dev-toolkit.md"
    # A present overlay that cannot be read is not the same as no overlay: stop.
    if [ ! -r "$overlay" ]; then
        echo "detect: the repository overlay $overlay is not readable" >&2
        exit 5
    fi
    grep -q '^Issue tracker:' "$overlay" || return 1
    case "$(grep '^Issue tracker:' "$overlay" | head -n 1)" in
        'Issue tracker: jira') echo jira ;;
        'Issue tracker: linear') echo linear ;;
        'Issue tracker: github') echo github ;;
        *) usage ;;
    esac
}
[ $# -eq 1 ] || usage
arg="$1"
case "$arg" in
    # A free-text request carries no tracker shape: the overlay or the logged-in CLI of three
    # answers which tracker it should publish to.
    '--target')
        decision="$(overlay_tracker)"
        case "$?" in
            5) exit 5 ;;
            2) exit 2 ;;
            0)
                echo "TRACKER=$decision"
                exit 0
                ;;
        esac
        # Probe only what is installed: a CLI that is not on PATH cannot be logged in.
        gh_ok=no
        command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1 && gh_ok=yes
        linear_ok=no
        command -v linear >/dev/null 2>&1 && linear auth whoami --no-input >/dev/null 2>&1 && linear_ok=yes
        acli_ok=no
        command -v acli >/dev/null 2>&1 && acli jira auth status >/dev/null 2>&1 && acli_ok=yes
        if [ "$gh_ok" = yes ] && [ "$linear_ok" = no ] && [ "$acli_ok" = no ]; then
            echo 'TRACKER=github'
            exit 0
        elif [ "$linear_ok" = yes ] && [ "$gh_ok" = no ] && [ "$acli_ok" = no ]; then
            echo 'TRACKER=linear'
            exit 0
        elif [ "$acli_ok" = yes ] && [ "$gh_ok" = no ] && [ "$linear_ok" = no ]; then
            echo 'TRACKER=jira'
            exit 0
        else
            echo 'detect: ambiguous target: name the tracker — add `Issue tracker: github`, `Issue tracker: linear` or `Issue tracker: jira` to .claude/dev-toolkit.md' >&2
            exit 6
        fi
        ;;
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
    *'atlassian.net/browse/'*)
        # The key is the path segment right after /browse/ under the same check a bare key gets;
        # a fragment, a query or a single trailing slash may follow, anything else is not an
        # issue URL.
        seg="${arg#*'atlassian.net/browse/'}"
        key="${seg%%[!A-Za-z0-9-]*}"
        rest="${seg#"$key"}"
        is_key "$key" || usage
        case "$rest" in
            '' | '#'*) echo 'TRACKER=jira' ;;
            '?'*) echo 'TRACKER=jira' ;;
            '/') echo 'TRACKER=jira' ;;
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
        is_key "$arg" || usage
        # The repository overlay answers first, without touching any CLI.
        decision="$(overlay_tracker)"
        case "$?" in
            5) exit 5 ;;
            2) exit 2 ;;
            0)
                case "$decision" in
                    # GitHub has no keys: an overlay naming it decides against both key trackers.
                    github) usage ;;
                    *) echo "TRACKER=$decision" ;;
                esac
                exit 0
                ;;
        esac
        # No overlay decision: the logged-in CLI does.
        linear_ok=no
        command -v linear >/dev/null 2>&1 && linear auth whoami --no-input >/dev/null 2>&1 && linear_ok=yes
        acli_ok=no
        command -v acli >/dev/null 2>&1 && acli jira auth status >/dev/null 2>&1 && acli_ok=yes
        if [ "$linear_ok" = yes ] && [ "$acli_ok" = no ]; then
            echo 'TRACKER=linear'
        elif [ "$acli_ok" = yes ] && [ "$linear_ok" = no ]; then
            echo 'TRACKER=jira'
        else
            echo 'detect: ambiguous key: name the tracker — add `Issue tracker: jira` or `Issue tracker: linear` to .claude/dev-toolkit.md' >&2
            exit 6
        fi
        ;;
esac
