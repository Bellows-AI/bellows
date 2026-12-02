#!/bin/sh
# File a follow-up Linear issue in the same team as the issue being fixed, related to it, and print
# the new issue's tokens:
#
#   sh file-followup.sh <REF> <title> <description-file>
#   REF=ENG-m
#   URL=https://linear.app/...
#
# Exit: 2 usage, 4 linear/jq missing, 5 the create was not confirmed.
set -u

[ $# -eq 3 ] && [ -f "$3" ] || {
    echo 'usage: file-followup.sh <REF> <title> <description-file>' >&2
    exit 2
}
for tool in linear jq; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "file-followup: $tool not on PATH" >&2
        exit 4
    }
done

team="$(linear api --no-input --variable "id=$1" 'query($id: String!) { issue(id: $id) { id team { id } } }' 2>&1)"
team_id="$(printf '%s' "$team" | jq -r '.data.issue.team.id // empty' 2>/dev/null)"
issue_id="$(printf '%s' "$team" | jq -r '.data.issue.id // empty' 2>/dev/null)"
[ -n "$team_id" ] && [ -n "$issue_id" ] || {
    echo "file-followup: could not read the team of $1:" >&2
    printf '%s\n' "$team" | head -n 20 >&2
    exit 5
}

created="$(linear api --no-input --variable "team=$team_id" --variable "title=$2" --variable "body=@$3" \
    'mutation($team: String!, $title: String!, $body: String!) {
      issueCreate(input: { teamId: $team, title: $title, description: $body }) { success issue { id identifier url } }
    }' 2>&1)"
new_id="$(printf '%s' "$created" | jq -r 'select(.data.issueCreate.success) | .data.issueCreate.issue.id // empty' 2>/dev/null)"
[ -n "$new_id" ] || {
    echo 'file-followup: create not confirmed:' >&2
    printf '%s\n' "$created" | head -n 20 >&2
    exit 5
}
# The relation is a convenience; the issue exists either way, so a failure here only warns.
linear api --no-input --variable "a=$new_id" --variable "b=$issue_id" \
    'mutation($a: String!, $b: String!) { issueRelationCreate(input: { issueId: $a, relatedIssueId: $b, type: related }) { success } }' \
    >/dev/null 2>&1 || echo "file-followup: warning: could not relate the new issue to $1" >&2
printf '%s' "$created" | jq -r '.data.issueCreate.issue | "REF=\(.identifier)\nURL=\(.url)"'
