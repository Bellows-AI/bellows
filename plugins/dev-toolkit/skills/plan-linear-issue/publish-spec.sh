#!/bin/sh
# Publish a linted spec to Linear, confirmed through the GraphQL answer, and print the issue's tokens.
#
#   sh publish-spec.sh create <TEAM-KEY> <title> <spec-file> [<project-name> [<parent-REF>]]
#   sh publish-spec.sh update <REF> <spec-file> [<title>]
#   REF=ABC-12
#   URL=https://linear.app/...
#
# update first preserves the old description as a comment (unless it is empty or already a spec),
# then replaces the description. Pass "" for project to set only a parent.
# Exit: 2 usage, 3 team/project/parent/issue confirmed not found by the answer's shape, 4
#       linear/jq missing or not logged in, 5 an unconfirmed read (unreadable or shapeless) or
#       an unconfirmed write.
set -u

MARKER='<!-- plan-linear-issue spec v1 -->'
usage() {
    echo 'usage: publish-spec.sh create <TEAM-KEY> <title> <spec-file> [<project-name> [<parent-REF>]]' >&2
    echo '       publish-spec.sh update <REF> <spec-file> [<title>]' >&2
    exit 2
}
spec_ok() {
    [ -f "$1" ] && [ "$(head -n 1 "$1")" = "$MARKER" ] || {
        echo "publish-spec: $1 is not a spec file (first line must be $MARKER)" >&2
        exit 2
    }
}
# Usage first: bad arguments exit 2 on any machine, before the tool and login checks.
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
    ;;
update)
    [ $# -ge 3 ] && [ $# -le 4 ] || usage
    ref="$2"
    file="$3"
    title="${4:-}"
    spec_ok "$file"
    ;;
*) usage ;;
esac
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
# api <absent-jq> <value-path> <query> [--variable …]: prints the value, or exits
#   0 — a confirmed read: linear exited 0, the output is a JSON object carrying no non-empty
#       .errors, the <absent-jq> shape does not hold, and the value path is non-empty;
#   3 — a confirmed "not found": the answer passed those checks and the <absent-jq> shape holds —
#       an explicitly null .issue, or an empty .nodes array, the shape the lookup passes. Only
#       lookups pass a shape; mutations pass false and never exit 3;
#   5 — everything else without a value: a non-zero exit, unparsable output, a GraphQL errors
#       answer, a missing or unexpected shape, an empty value. The answer is rejected before any
#       value is read: an unconfirmed answer is never a verdict.
api() {
    absent="$1"
    path="$2"
    shift 2
    out="$(linear api --no-input "$@" 2>&1)"
    code=$?
    state="$(printf '%s' "$out" | jq -r 'if type == "object" then (if ((.errors // []) | length) > 0 then "errors" else "clean" end) else "json" end' 2>/dev/null)"
    if [ "$code" -ne 0 ] || [ "$state" != clean ]; then
        echo "publish-spec: could not read $path:" >&2
        printf '%s\n' "$out" | head -n 20 >&2
        return 5
    fi
    if [ "$(printf '%s' "$out" | jq -r "$absent" 2>/dev/null)" = true ]; then
        return 3
    fi
    val="$(printf '%s' "$out" | jq -r "$path // empty" 2>/dev/null)"
    if [ -n "$val" ]; then
        printf '%s' "$val"
        return 0
    fi
    echo "publish-spec: could not read $path:" >&2
    printf '%s\n' "$out" | head -n 20 >&2
    return 5
}
print_issue() {
    printf '%s' "$1" | jq -r '"REF=\(.identifier)\nURL=\(.url)"'
}
# not_found <api-status> <thing> <looked-up>: the lookup caller's verdict — a confirmed empty
# answer is "<thing> not found", anything else could not be read.
not_found() {
    if [ "$1" -eq 3 ]; then
        echo "publish-spec: $2 not found: $3" >&2
        exit 3
    fi
    echo "publish-spec: could not read $2: $3" >&2
    exit 5
}

case "$cmd" in
create)
    team_id="$(api '.data.teams.nodes | type == "array" and length == 0' '.data.teams.nodes[0].id' \
        --variable "key=$team_key" \
        'query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id } } }')" \
        || not_found "$?" team "$team_key"
    input='teamId: $team, title: $title, description: $body'
    decl='$team: String!, $title: String!, $body: String!'
    set -- --variable "team=$team_id" --variable "title=$title" --variable "body=@$file"
    if [ -n "$project" ]; then
        project_id="$(api '.data.projects.nodes | type == "array" and length == 0' '.data.projects.nodes[0].id' \
            --variable "name=$project" \
            'query($name: String!) { projects(filter: { name: { eqIgnoreCase: $name } }) { nodes { id } } }')" \
            || not_found "$?" project "$project"
        input="$input, projectId: \$project"
        decl="$decl, \$project: String!"
        set -- "$@" --variable "project=$project_id"
    fi
    if [ -n "$parent" ]; then
        parent_id="$(api '(.data | has("issue")) and .data.issue == null' '.data.issue.id' \
            --variable "id=$parent" 'query($id: String!) { issue(id: $id) { id } }')" \
            || not_found "$?" "parent issue" "$parent"
        input="$input, parentId: \$parent"
        decl="$decl, \$parent: String!"
        set -- "$@" --variable "parent=$parent_id"
    fi
    issue="$(api 'false' '.data.issueCreate | select(.success == true) | .issue | select(.identifier) | tojson' "$@" \
        "mutation($decl) { issueCreate(input: { $input }) { success issue { identifier url } } }")" || exit 5
    print_issue "$issue"
    ;;
update)
    cur="$(api '(.data | has("issue")) and .data.issue == null' \
        '.data.issue | select(.id) | select(has("description")) |
         select((.description | type) == "string" or (.description | type) == "null") | tojson' \
        --variable "id=$ref" \
        'query($id: String!) { issue(id: $id) { id description } }')" || not_found "$?" issue "$ref"
    issue_id="$(printf '%s' "$cur" | jq -r '.id')"
    old="$(printf '%s' "$cur" | jq -r '.description // ""')"
    if [ -n "$(printf '%s' "$old" | tr -d '[:space:]')" ] && [ "$(printf '%s\n' "$old" | head -n 1)" != "$MARKER" ]; then
        keep="$(mktemp)"
        {
            echo '**Description before the spec** (preserved by plan-linear-issue):'
            echo
            printf '%s\n' "$old"
        } >"$keep"
        api 'false' '.data.commentCreate.success | select(. == true)' --variable "issue=$issue_id" --variable "body=@$keep" \
            'mutation($issue: String!, $body: String!) { commentCreate(input: { issueId: $issue, body: $body }) { success } }' \
            >/dev/null || {
            rm -f "$keep"
            echo 'publish-spec: could not preserve the old description; description left unchanged' >&2
            exit 5
        }
        rm -f "$keep"
    fi
    if [ -n "$title" ]; then
        issue="$(api 'false' '.data.issueUpdate | select(.success == true) | .issue | select(.identifier) | tojson' \
            --variable "id=$issue_id" \
            --variable "body=@$file" --variable "title=$title" \
            'mutation($id: String!, $body: String!, $title: String!) { issueUpdate(id: $id, input: { description: $body, title: $title }) { success issue { identifier url } } }')" || exit 5
    else
        issue="$(api 'false' '.data.issueUpdate | select(.success == true) | .issue | select(.identifier) | tojson' \
            --variable "id=$issue_id" \
            --variable "body=@$file" \
            'mutation($id: String!, $body: String!) { issueUpdate(id: $id, input: { description: $body }) { success issue { identifier url } } }')" || exit 5
    fi
    print_issue "$issue"
    ;;
esac
