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
# Exit: 2 on anything it cannot classify, 5 when the overlay exists but cannot be read, 6 when a
# bare key is ambiguous. The caller runs the chosen backend's fetch.sh next, and both agree on the
# same URL shapes: every URL that detects must also fetch.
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
        top="$(git rev-parse --show-toplevel 2>/dev/null)" || top=
        if [ -n "$top" ] && [ -e "$top/.claude/dev-toolkit.md" ]; then
            overlay="$top/.claude/dev-toolkit.md"
            # A present overlay that cannot be read is not the same as no overlay: stop.
            if [ ! -r "$overlay" ]; then
                echo "detect: the repository overlay $overlay is not readable" >&2
                exit 5
            fi
            if grep -q '^Issue tracker:' "$overlay"; then
                case "$(grep '^Issue tracker:' "$overlay" | head -n 1)" in
                    'Issue tracker: jira') echo 'TRACKER=jira' ;;
                    'Issue tracker: linear') echo 'TRACKER=linear' ;;
                    # A line naming something else is a decision against both backends.
                    *) usage ;;
                esac
                exit 0
            fi
            # No Issue tracker line: the overlay does not decide, the logged-in CLI does.
        fi
        # Probe only what is installed: a CLI that is not on PATH cannot be logged in.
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
