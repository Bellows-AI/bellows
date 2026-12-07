#!/bin/sh
# Publish a linted spec to a GitHub issue, confirmed through gh's answers, and print the tokens.
#
#   sh publish.sh create "<title>" <spec-file> [<label>...]
#   sh publish.sh update <#n|n|URL> <spec-file> ["<title>"]
#   REF=#12
#   URL=https://github.com/...
#
# update first preserves the old description as a comment (unless it is empty or already a spec),
# then replaces the body. The issue argument is handed to gh verbatim — a URL stays a URL in every
# call, never rebuilt from the number.
# Exit: 2 usage, 3 issue confirmed not found by gh's answer, 4 gh/jq missing or not logged in, 5
#       an unconfirmed read (unreadable or shapeless) or an unconfirmed write.
set -u

case "$0" in
    */*) dir="${0%/*}" ;;
    *) dir=. ;;
esac
. "$dir/../json-read.sh"

MARKER='<!-- plan-issue spec v1 -->'
usage() {
    echo 'usage: publish.sh create "<title>" <spec-file> [<label>...]' >&2
    echo '       publish.sh update <#n|n|URL> <spec-file> ["<title>"]' >&2
    exit 2
}
spec_ok() {
    [ -f "$1" ] && [ "$(head -n 1 "$1")" = "$MARKER" ] || {
        echo "publish: $1 is not a spec file (first line must be $MARKER)" >&2
        exit 2
    }
}
# Usage first: bad arguments exit 2 on any machine, before the tool and login checks.
cmd="${1:-}"
case "$cmd" in
create)
    [ $# -ge 3 ] || usage
    title="$2"
    file="$3"
    spec_ok "$file"
    shift 3
    ;;
update)
    [ $# -ge 3 ] && [ $# -le 4 ] || usage
    arg="$2"
    [ -n "$arg" ] || usage
    file="$3"
    title="${4:-}"
    spec_ok "$file"
    ;;
*) usage ;;
esac
for tool in gh jq; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "publish: $tool not on PATH" >&2
        exit 4
    }
done
gh auth status >/dev/null 2>&1 || {
    echo 'publish: gh is not logged in — run: gh auth login' >&2
    exit 4
}
# read_issue <argument> <fields>: prints gh's answer for the issue, or exits
#   3 — gh confirmed the issue does not exist ("Could not resolve to an issue");
#   5 — every other failure: a non-zero exit without that text, an answer that is not exactly one JSON document. The answer is
#       rejected before any value is read: an unconfirmed answer is never a verdict.
read_issue() {
    out="$(gh issue view "$1" --json "$2" 2>&1)"
    code=$?
    if [ "$code" -ne 0 ]; then
        if printf '%s' "$out" | grep -qi 'could not resolve to an issue'; then
            echo "publish: issue not found: $1" >&2
            exit 3
        fi
        echo "publish: could not read issue $1 (exit $code):" >&2
        printf '%s\n' "$out" | head -n 20 >&2
        exit 5
    fi
    if ! json_valid "$out"; then
        echo "publish: could not read issue $1: not one JSON document:" >&2
        printf '%s\n' "$out" | head -n 20 >&2
        exit 5
    fi
    printf '%s' "$out"
}
# issue_shape <json> <what>: the answer carries a numeric .number, a non-empty .url string and a
# .body that is a string or null — anything else is unreadable, exit 5.
issue_shape() {
    if [ "$(printf '%s' "$1" | jq -r '.number | type == "number"' 2>/dev/null)" != true ] ||
        [ "$(printf '%s' "$1" | jq -r '.url | type == "string" and length > 0' 2>/dev/null)" != true ] ||
        [ "$(printf '%s' "$1" | jq -r 'has("body") and ((.body | type) == "string" or .body == null)' 2>/dev/null)" != true ]; then
        echo "publish: could not read $2" >&2
        exit 5
    fi
}
# body_is_spec <json> <file>: the answer's .body equals the spec file byte for byte.
body_is_spec() {
    [ "$(printf '%s' "$1" | jq -r --rawfile spec "$2" '.body == $spec' 2>/dev/null)" = true ] || {
        echo 'publish: the issue body does not match the spec' >&2
        exit 5
    }
}
print_issue() {
    printf 'REF=#%s\nURL=%s\n' "$(printf '%s' "$1" | jq -r '.number')" "$(printf '%s' "$1" | jq -r '.url')"
}

case "$cmd" in
create)
    # Re-append every label as a pair, keeping words with spaces as single arguments.
    n=$#
    for label in "$@"; do set -- "$@" --label "$label"; done
    shift "$n"
    out="$(gh issue create --title "$title" --body-file "$file" "$@" 2>&1)"
    code=$?
    url="$(printf '%s\n' "$out" | grep -o 'https://github.com/[^[:space:]]*/issues/[0-9][0-9]*' | head -n 1)"
    if [ "$code" -ne 0 ] || [ -z "$url" ]; then
        echo "publish: could not create the issue (exit $code):" >&2
        printf '%s\n' "$out" | head -n 20 >&2
        exit 5
    fi
    issue="$(read_issue "$url" 'number,body,url')" || exit "$?"
    issue_shape "$issue" 'the created issue'
    body_is_spec "$issue" "$file"
    print_issue "$issue"
    ;;
update)
    cur="$(read_issue "$arg" 'number,body,url')" || exit "$?"
    issue_shape "$cur" "issue $arg"
    old="$(printf '%s' "$cur" | jq -r '.body // ""')"
    if [ -n "$(printf '%s' "$old" | tr -d '[:space:]')" ] && [ "$(printf '%s\n' "$old" | head -n 1)" != "$MARKER" ]; then
        keep="$(mktemp)"
        {
            echo '**Description before the spec** (preserved by plan-issue):'
            echo
            printf '%s\n' "$old"
        } >"$keep"
        gh issue comment "$arg" --body-file "$keep" >/dev/null 2>&1 || {
            rm -f "$keep"
            echo 'publish: could not preserve the old description; description left unchanged' >&2
            exit 5
        }
        seen="$(read_issue "$arg" 'comments')" || exit "$?"
        [ "$(printf '%s' "$seen" | jq -r --rawfile want "$keep" 'any(.comments[]?; .body == $want)' 2>/dev/null)" = true ] || {
            rm -f "$keep"
            echo 'publish: could not preserve the old description; description left unchanged' >&2
            exit 5
        }
        rm -f "$keep"
    fi
    if [ -n "$title" ]; then
        gh issue edit "$arg" --title "$title" --body-file "$file" >/dev/null 2>&1 || {
            echo 'publish: could not update the issue' >&2
            exit 5
        }
        final="$(read_issue "$arg" 'number,body,url,title')" || exit "$?"
    else
        gh issue edit "$arg" --body-file "$file" >/dev/null 2>&1 || {
            echo 'publish: could not update the issue' >&2
            exit 5
        }
        final="$(read_issue "$arg" 'number,body,url')" || exit "$?"
    fi
    issue_shape "$final" 'the updated issue'
    body_is_spec "$final" "$file"
    if [ -n "$title" ] && [ "$(printf '%s' "$final" | jq -r '.title')" != "$title" ]; then
        echo 'publish: the updated title does not match the requested one' >&2
        exit 5
    fi
    print_issue "$final"
    ;;
esac
