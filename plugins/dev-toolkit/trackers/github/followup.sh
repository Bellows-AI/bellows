#!/bin/sh
# File a follow-up GitHub issue in the same repository as the issue being fixed, and print the new
# issue's tokens:
#
#   sh followup.sh <#n> <title> <body-file>
#   REF=#77
#   URL=https://github.com/...
#
# Exit: 2 usage, 4 gh missing or not logged in, 5 the create was not confirmed.
set -u

usage() {
    echo 'usage: followup.sh <#n> <title> <body-file>' >&2
    exit 2
}
[ $# -eq 3 ] || usage
[ -f "$3" ] || usage
case "$1" in
    '#'[0-9]*)
        case "$1" in
            '#'*[!0-9]*) usage ;;
        esac
        ;;
    *) usage ;;
esac

command -v gh >/dev/null 2>&1 || {
    echo 'followup: gh not on PATH' >&2
    exit 4
}
gh auth status >/dev/null 2>&1 || {
    echo 'followup: gh is not logged in — run: gh auth login' >&2
    exit 4
}

answer="$(gh issue create --title "$2" --body-file "$3" 2>&1)"
rc=$?
# gh prints the new issue's URL in its summary; REF comes from that URL, never from an assumption.
url=
for word in $answer; do
    case "$word" in
        https://github.com/*/issues/*) url="$word" ;;
    esac
done
num="${url##*/}"
if [ $rc -ne 0 ] || [ -z "$url" ] || case "$num" in '' | *[!0-9]*) true ;; *) false ;; esac; then
    echo 'followup: create not confirmed:' >&2
    printf '%s\n' "$answer" | head -n 20 >&2
    exit 5
fi
echo "REF=#$num"
echo "URL=$url"
