#!/bin/sh
# File a follow-up Linear issue in the same team as the issue being fixed, related to it, and print
# the new issue's tokens:
#
#   sh followup.sh <REF> <title> <description-file>
#   REF=ENG-77
#   URL=https://linear.app/...
#
# Exit: 2 usage, 4 linear/jq missing or not logged in, 5 the create was not confirmed.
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

for tool in linear jq; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "followup: $tool not on PATH" >&2
        exit 4
    }
done
linear auth whoami --no-input >/dev/null 2>&1 || {
    echo 'followup: linear is not logged in — run: linear auth login' >&2
    exit 4
}

team="$(linear api --no-input --variable "id=$1" 'query($id: String!) { issue(id: $id) { id team { id } } }' 2>&1)"
team_id=''
issue_id=''
if json_valid "$team" && [ "$(gql_errors "$team")" = none ]; then
    team_id="$(printf '%s' "$team" | jq -r '.data.issue.team.id // empty' 2>/dev/null)"
    issue_id="$(printf '%s' "$team" | jq -r '.data.issue.id // empty' 2>/dev/null)"
fi
[ -n "$team_id" ] && [ -n "$issue_id" ] || {
    echo "followup: could not read the team of $1:" >&2
    printf '%s\n' "$team" | head -n 20 >&2
    exit 5
}

created="$(linear api --no-input --variable "team=$team_id" --variable "title=$2" --variable "body=@$3" 'mutation($team: String!, $title: String!, $body: String!) { issueCreate(input: { teamId: $team, title: $title, description: $body }) { success issue { id identifier url } } }' 2>&1)"
# The create counts only when the answer says success is exactly true — an object or an absent
# field is an unconfirmed create, never a success.
json_valid "$created" && [ "$(gql_errors "$created")" = none ] &&
    [ "$(printf '%s' "$created" | jq -r '.data.issueCreate.success == true' 2>/dev/null)" = true ] || {
    echo 'followup: create not confirmed:' >&2
    printf '%s\n' "$created" | head -n 20 >&2
    exit 5
}
new_ref="$(printf '%s' "$created" | jq -r '.data.issueCreate.issue.identifier // empty' 2>/dev/null)"
new_url="$(printf '%s' "$created" | jq -r '.data.issueCreate.issue.url // empty' 2>/dev/null)"
new_id="$(printf '%s' "$created" | jq -r '.data.issueCreate.issue.id // empty' 2>/dev/null)"
# The create is confirmed, but its identity is a read: a success answer that carries no
# identifier or URL is unreadable, never a REF= the caller cannot use.
[ -n "$new_ref" ] && [ -n "$new_url" ] || {
    echo 'followup: the confirmed create carried no readable issue identity:' >&2
    printf '%s\n' "$created" | head -n 20 >&2
    exit 5
}
# The relation is a convenience; the issue exists either way, so a failure here only warns — and an
# answer that carries no issue id skips it rather than failing a confirmed create.
if [ -n "$new_id" ]; then
    linear api --no-input --variable "a=$new_id" --variable "b=$issue_id" 'mutation($a: String!, $b: String!) { issueRelationCreate(input: { issueId: $a, relatedIssueId: $b, type: related }) { success } }' \
        >/dev/null 2>&1 || echo "followup: warning: could not relate the new issue to $1" >&2
else
    echo 'followup: warning: the create answer carried no issue id, so no relation was filed' >&2
fi
echo "REF=$new_ref"
echo "URL=$new_url"
