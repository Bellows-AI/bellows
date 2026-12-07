#!/bin/sh
# File a follow-up Jira issue in the same project as the issue being fixed, relate it to the
# parent, and print the new issue's tokens:
#
#   sh followup.sh <REF> <title> <description-file>
#   REF=ABC-77
#   URL=https://<site>.atlassian.net/browse/ABC-77
#
# The follow-up is a Task in the parent's project (the key's letters before the last dash); the
# description file's bytes become its description. The relation is a convenience: the issue exists
# either way, so a failed link only warns.
#
# Exit: 2 usage, 4 acli/jq missing or not logged in, 5 the create was not confirmed or unreadable.
set -u

case "$0" in
    */*) dir="${0%/*}" ;;
    *) dir=. ;;
esac
. "$dir/../json-read.sh"

usage() {
    echo 'usage: followup.sh <REF> <title> <description-file>' >&2
    exit 2
}
[ $# -eq 3 ] || usage
[ -f "$3" ] || usage
printf '%s\n' "$1" | grep -qE '^[A-Za-z][A-Za-z0-9]*-[0-9]+$' || usage

for tool in acli jq; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "followup: $tool not on PATH" >&2
        exit 4
    }
done
auth="$(acli jira auth status 2>&1)" || {
    echo 'followup: acli is not logged in — run: acli jira auth login' >&2
    exit 4
}
site="$(printf '%s\n' "$auth" | sed -n 's/^[[:space:]]*Site:[[:space:]]*//p' | head -n 1)"
[ -n "$site" ] || {
    echo 'followup: acli is logged in but printed no Site line' >&2
    exit 5
}
site="${site%/}"

# The follow-up lands in the parent's project: the letters before the last dash of its key.
project="${1%-*}"

created="$(acli jira workitem create --project "$project" --type Task --summary "$2" --description-file "$3" --json 2>&1)"
crc=$?
if [ "$crc" -ne 0 ] || ! json_valid "$created"; then
    echo 'followup: create not confirmed:' >&2
    printf '%s\n' "$created" | head -n 20 >&2
    exit 5
fi
new_ref="$(printf '%s' "$created" | jq -r '.key // empty' 2>/dev/null)"
# The create counts only when the answer confirms it with a valid key — an empty answer, garbage
# or a junk key is an unconfirmed create, never a REF= the caller cannot use.
printf '%s\n' "$new_ref" | grep -qE '^[A-Za-z][A-Za-z0-9]*-[0-9]+$' || {
    echo 'followup: create not confirmed:' >&2
    printf '%s\n' "$created" | head -n 20 >&2
    exit 5
}
acli jira workitem link create --out "$new_ref" --in "$1" --type Relates --yes \
    >/dev/null 2>&1 || echo "followup: warning: could not relate the new issue to $1" >&2
echo "REF=$new_ref"
echo "URL=https://$site/browse/$new_ref"
