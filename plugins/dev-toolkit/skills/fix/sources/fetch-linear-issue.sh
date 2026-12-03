#!/bin/sh
# Fetch one Linear issue — description, state, team, labels, parent, children, every comment — in one
# GraphQL call through the linear CLI, and write it as JSON. Prints the tokens the fix skill uses:
#
#   sh fetch-issue.sh <KEY-or-URL> <out-dir>
#   REF=ENG-n
#   N=eng-n
#   STATE=started          (Linear state type: triage|backlog|unstarted|started|completed|canceled)
#   TEAM=ENG
#   FILE=<out-dir>/issue-eng-n.json
#   SPEC=yes|no            (yes: the description is a plan-linear-issue spec)
#
# Exit: 2 usage, 3 issue not found, 4 linear/jq missing or not logged in, 5 malformed answer.
set -u

usage() {
    echo 'usage: fetch-issue.sh <KEY-or-URL> <out-dir>' >&2
    exit 2
}
[ $# -eq 2 ] || usage
out="$2"
[ -d "$out" ] || {
    echo "fetch-issue: no such directory: $out" >&2
    exit 2
}
# ENG-n, or a URL whose path carries it (https://linear.app/<ws>/issue/ENG-n/<slug>).
ref="$(printf '%s\n' "$1" | grep -oE '[A-Za-z][A-Za-z0-9]*-[0-9]+' | head -n 1 | tr '[:lower:]' '[:upper:]')"
[ -n "$ref" ] || usage

for tool in linear jq; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "fetch-issue: $tool not on PATH" >&2
        exit 4
    }
done
linear auth whoami --no-input >/dev/null 2>&1 || {
    echo 'fetch-issue: linear is not logged in — run: linear auth login' >&2
    exit 4
}

query='query($id: String!) {
  issue(id: $id) {
    identifier title description url branchName
    state { name type }
    team { key name }
    labels { nodes { name } }
    parent { identifier title description state { name type } }
    children(first: 100) { nodes { identifier title state { name type } } }
    comments(first: 250) { nodes { id body createdAt user { name } parent { id } } }
  }
}'
raw="$(linear api --no-input --variable "id=$ref" "$query" 2>&1)"
rc=$?
if [ $rc -ne 0 ] || ! printf '%s' "$raw" | jq -e '.data.issue' >/dev/null 2>&1; then
    # An answer that names the issue as missing is a verdict; anything else is not.
    if printf '%s' "$raw" | grep -qiE 'not found|entity not found|could not find'; then
        echo "fetch-issue: issue not found: $ref" >&2
        exit 3
    fi
    echo "fetch-issue: no readable answer for $ref (exit $rc):" >&2
    printf '%s\n' "$raw" | head -n 20 >&2
    exit 5
fi

n="$(printf '%s' "$ref" | tr '[:upper:]' '[:lower:]')"
file="$out/issue-$n.json"
printf '%s' "$raw" | jq '.data.issue
    | .labels = [.labels.nodes[].name]
    | .children = .children.nodes
    | .comments = (.comments.nodes | sort_by(.createdAt))' >"$file" || exit 5

state="$(jq -r '.state.type' "$file")"
team="$(jq -r '.team.key' "$file")"
[ -n "$state" ] && [ "$state" != null ] && [ -n "$team" ] && [ "$team" != null ] || {
    echo "fetch-issue: answer for $ref lacks state or team" >&2
    exit 5
}
spec=no
[ "$(jq -r '.description // ""' "$file" | sed -n '/[^[:space:]]/{p;q;}')" = '<!-- plan-linear-issue spec v1 -->' ] && spec=yes
printf 'REF=%s\nN=%s\nSTATE=%s\nTEAM=%s\nFILE=%s\nSPEC=%s\n' "$ref" "$n" "$state" "$team" "$file" "$spec"
