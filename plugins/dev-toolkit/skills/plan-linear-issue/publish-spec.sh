#!/bin/sh
# Publish a linted spec to Linear, confirmed through the GraphQL answer, and print the issue's tokens.
#
#   sh publish-spec.sh create <TEAM-KEY> <title> <spec-file> [<project-name> [<parent-REF>]]
#   sh publish-spec.sh update <REF> <spec-file> [<title>]
#   REF=ENG-12
#   URL=https://linear.app/...
#
# update first preserves the old description as a comment (unless it is empty or already a spec),
# then replaces the description. Pass "" for project to set only a parent.
# Exit: 2 usage, 3 team/project/parent/issue not found, 4 linear/jq missing or not logged in,
#       5 the write was not confirmed.
set -u

MARKER='<!-- plan-linear-issue spec v1 -->'
usage() {
    echo 'usage: publish-spec.sh create <TEAM-KEY> <title> <spec-file> [<project-name> [<parent-REF>]]' >&2
    echo '       publish-spec.sh update <REF> <spec-file> [<title>]' >&2
    exit 2
}
for tool in linear jq; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "publish-spec: $tool not on PATH" >&2
        exit 4
    }
done
linear auth whoami --no-input >/dev/null 2>&1 || {
    echo 'publish-spec: linear is not logged in — run: linear auth login' >&2
    exit 4
}
spec_ok() {
    [ -f "$1" ] && [ "$(head -n 1 "$1")" = "$MARKER" ] || {
        echo "publish-spec: $1 is not a spec file (first line must be $MARKER)" >&2
        exit 2
    }
}
# api <jq-path-that-must-be-non-empty> <query> [--variable …]: prints the value or exits 5.
api() {
    path="$1"
    shift
    out="$(linear api --no-input "$@" 2>&1)"
    val="$(printf '%s' "$out" | jq -r "$path // empty" 2>/dev/null)"
    [ -n "$val" ] || {
        echo "publish-spec: unconfirmed answer for $path:" >&2
        printf '%s\n' "$out" | head -n 20 >&2
        return 5
    }
    printf '%s' "$val"
}
print_issue() {
    printf '%s' "$1" | jq -r '"REF=\(.identifier)\nURL=\(.url)"'
}

cmd="${1:-}"
case "$cmd" in
create)
    [ $# -ge 4 ] && [ $# -le 6 ] || usage
    team_key="$2"
    title="$3"
    file="$4"
    project="${5:-}"
    parent="${6:-}"
    spec_ok "$file"
    team_id="$(api '.data.teams.nodes[0].id' --variable "key=$team_key" \
        'query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id } } }')" || {
        echo "publish-spec: team not found: $team_key" >&2
        exit 3
    }
    input='teamId: $team, title: $title, description: $body'
    decl='$team: String!, $title: String!, $body: String!'
    set -- --variable "team=$team_id" --variable "title=$title" --variable "body=@$file"
    if [ -n "$project" ]; then
        project_id="$(api '.data.projects.nodes[0].id' --variable "name=$project" \
            'query($name: String!) { projects(filter: { name: { eqIgnoreCase: $name } }) { nodes { id } } }')" || {
            echo "publish-spec: project not found: $project" >&2
            exit 3
        }
        input="$input, projectId: \$project"
        decl="$decl, \$project: String!"
        set -- "$@" --variable "project=$project_id"
    fi
    if [ -n "$parent" ]; then
        parent_id="$(api '.data.issue.id' --variable "id=$parent" 'query($id: String!) { issue(id: $id) { id } }')" || {
            echo "publish-spec: parent issue not found: $parent" >&2
            exit 3
        }
        input="$input, parentId: \$parent"
        decl="$decl, \$parent: String!"
        set -- "$@" --variable "parent=$parent_id"
    fi
    issue="$(api '.data.issueCreate.issue | select(.identifier) | tojson' "$@" \
        "mutation($decl) { issueCreate(input: { $input }) { success issue { identifier url } } }")" || exit 5
    print_issue "$issue"
    ;;
update)
    [ $# -ge 3 ] && [ $# -le 4 ] || usage
    ref="$2"
    file="$3"
    title="${4:-}"
    spec_ok "$file"
    cur="$(api '.data.issue | select(.id) | tojson' --variable "id=$ref" \
        'query($id: String!) { issue(id: $id) { id description } }')" || {
        echo "publish-spec: issue not found or unreadable: $ref" >&2
        exit 3
    }
    issue_id="$(printf '%s' "$cur" | jq -r '.id')"
    old="$(printf '%s' "$cur" | jq -r '.description // ""')"
    if [ -n "$(printf '%s' "$old" | tr -d '[:space:]')" ] && [ "$(printf '%s\n' "$old" | head -n 1)" != "$MARKER" ]; then
        keep="$(mktemp)"
        {
            echo '**Description before the spec** (preserved by plan-linear-issue):'
            echo
            printf '%s\n' "$old"
        } >"$keep"
        api '.data.commentCreate.success | select(.)' --variable "issue=$issue_id" --variable "body=@$keep" \
            'mutation($issue: String!, $body: String!) { commentCreate(input: { issueId: $issue, body: $body }) { success } }' \
            >/dev/null || {
            rm -f "$keep"
            echo 'publish-spec: could not preserve the old description; description left unchanged' >&2
            exit 5
        }
        rm -f "$keep"
    fi
    if [ -n "$title" ]; then
        issue="$(api '.data.issueUpdate.issue | select(.identifier) | tojson' --variable "id=$issue_id" \
            --variable "body=@$file" --variable "title=$title" \
            'mutation($id: String!, $body: String!, $title: String!) { issueUpdate(id: $id, input: { description: $body, title: $title }) { success issue { identifier url } } }')" || exit 5
    else
        issue="$(api '.data.issueUpdate.issue | select(.identifier) | tojson' --variable "id=$issue_id" \
            --variable "body=@$file" \
            'mutation($id: String!, $body: String!) { issueUpdate(id: $id, input: { description: $body }) { success issue { identifier url } } }')" || exit 5
    fi
    print_issue "$issue"
    ;;
*) usage ;;
esac
