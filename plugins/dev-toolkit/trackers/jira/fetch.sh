#!/bin/sh
# Fetch one Jira issue in the trackers contract: the same printed tokens and one normalized JSON
# shape whatever tracker owns the issue, so a caller never reads Jira's field names. The answer's
# ADF bodies — the description, every comment body, the parent's description — are converted to
# markdown-ish plain text by adf.mjs beside this script. A description that hides a
# plan-issue spec in an expand node makes the spec's code block the body, byte for byte.
#
#   sh fetch.sh <KEY-or-URL> <out-dir>
#   REF=ABC-12
#   N=abc-12
#   STATE=open|closed
#   RAW_STATE=In Progress     (Jira's own status name, for reports only)
#   TRACKER=jira
#   FILE=<out-dir>/issue-abc-12.json
#   SPEC=yes|no               (yes: the description's expand titled "Spec (plan-issue v1)" holds
#                              exactly one code block whose first line is the spec marker — the
#                              body is then that block's text, byte for byte)
#
# FILE is one JSON object: ref, title, body, state (open|closed), rawState, labels (names), parent
# ({ref,title,body}|null), children ([{ref,title,state}]), comments ([{author,createdAt,body,url}],
# oldest first; url is the comment's own link, or "" when Jira gave it no id), url, extra ({type}).
#
# Exit: 2 usage, 3 the issue does not exist or you may not see it (Jira does not tell apart), 4
# acli/jq/node missing, not logged in, or logged in to a site other than the one a URL names, 5
# unreadable or malformed answer.
set -u

case "$0" in
    */*) tdir="${0%/*}" ;;
    *) tdir=. ;;
esac
. "$tdir/../json-read.sh"

usage() {
    echo 'usage: fetch.sh <KEY-or-URL> <out-dir>' >&2
    exit 2
}
# A tracker key: letters, then letters or digits, one dash, then one or more digits — nothing
# else. The last dash separates the key from its number. The same anchored check detect.sh
# applies; it accepts single-digit numbers.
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
[ $# -eq 2 ] || usage
out="$2"
[ -d "$out" ] || {
    echo "fetch: no such directory: $out" >&2
    usage
}
# A bare ABC-n, or an atlassian.net URL whose path carries it
# (https://<site>.atlassian.net/browse/ABC-n). The key is the path segment right after /browse/ —
# under the same anchored check a bare key gets; a fragment, a query or a single trailing slash
# may follow. detect.sh applies the same rule, so every URL it routes here also fetches.
case "$1" in
    *'atlassian.net/browse/'*)
        seg="${1#*'atlassian.net/browse/'}"
        key="${seg%%[!A-Za-z0-9-]*}"
        rest="${seg#"$key"}"
        is_key "$key" || usage
        case "$rest" in
            '' | '#'* | '?'* | '/') ;;
            *) usage ;;
        esac
        # The host rides before /browse/ — under the scheme, up to the first slash. A URL names the
        # site it must be fetched from; a bare key names none.
        url_host="${1#*://}"
        url_host="${url_host%%/*}"
        ref="$(printf '%s\n' "$key" | tr '[:lower:]' '[:upper:]')"
        ;;
    *)
        url_host=
        is_key "$1" || usage
        ref="$(printf '%s\n' "$1" | tr '[:lower:]' '[:upper:]')"
        ;;
esac

for tool in acli jq node; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "fetch: $tool not on PATH" >&2
        exit 4
    }
done
auth="$(acli jira auth status 2>&1)" || {
    echo 'fetch: acli is not logged in — run: acli jira auth login' >&2
    exit 4
}
site="$(printf '%s\n' "$auth" | sed -n 's/^[[:space:]]*Site:[[:space:]]*//p' | head -n 1)"
[ -n "$site" ] || {
    echo 'fetch: acli is logged in but printed no Site line' >&2
    exit 5
}
site="${site#*://}"
site="${site%/}"

# A URL names the site its issue lives on; acli fetches from the site it is logged in to. A
# mismatch would read another site's record and report success — refuse instead, exit 4: the
# remedy is the login the message names.
if [ -n "$url_host" ]; then
    site_lc="$(printf '%s\n' "$site" | tr '[:upper:]' '[:lower:]')"
    url_lc="$(printf '%s\n' "$url_host" | tr '[:upper:]' '[:lower:]')"
    if [ "$site_lc" != "$url_lc" ]; then
        echo "fetch: logged in to $site, the issue is on $url_host: run acli jira auth login for that site" >&2
        exit 4
    fi
fi

# The converter sits beside this script, reached through the path the caller used.
case "$0" in
    */*) adf="${0%/*}/adf.mjs" ;;
    *) adf='adf.mjs' ;;
esac

# Scratch for the body text and the comment list, removed on every exit — the out directory keeps
# only the normalized issue.
tmp="$out/.fetch-$$"
body_file="$tmp-body"
comments_file="$tmp-comments"
view_err="$tmp-err"
trap 'rm -f "$body_file" "$comments_file" "$view_err"' EXIT

# stderr goes to its own file: only a non-zero exit with acli's own message names the issue as
# missing, and stdout is judged only as a document.
view() {
    acli jira workitem view "$1" --fields 'summary,description,status,labels,parent,comment,issuetype,subtasks' --json 2>"$view_err"
}
die() {
    echo "fetch: answer for $ref: $1" >&2
    exit 5
}

raw="$(view "$ref")"
rc=$?
# An answer that names the issue as missing is a verdict about the issue, passed through: Jira
# does not tell absence from no permission. Every other failed or malformed answer — a non-zero
# exit, unparsable output, a bare null — is unreadable: exit 5, never a silent empty read.
if [ "$rc" -ne 0 ]; then
    if grep -qF 'Issue does not exist or you do not have permission to see it.' "$view_err"; then
        echo "fetch: $ref: Issue does not exist or you do not have permission to see it." >&2
        exit 3
    fi
    echo "fetch: no readable answer for $ref (exit $rc):" >&2
    head -n 20 "$view_err" >&2
    printf '%s\n' "$raw" | head -n 20 >&2
    exit 5
fi
if ! json_valid "$raw"; then
    echo "fetch: no readable answer for $ref (not JSON):" >&2
    printf '%s\n' "$raw" | head -n 20 >&2
    exit 5
fi

# Every required field is checked before anything is written: a missing, null or malformed field
# is an unreadable answer — exit 5, never an empty stand-in.
[ "$(printf '%s' "$raw" | jq -r '.key // empty' 2>/dev/null | tr '[:lower:]' '[:upper:]')" = "$ref" ] ||
    die 'carries no key for this issue'
[ "$(printf '%s' "$raw" | jq -r '.fields | type' 2>/dev/null)" = object ] || die 'carries no fields object'
[ "$(printf '%s' "$raw" | jq -r '.fields.summary | type' 2>/dev/null)" = string ] || die 'carries no summary'
# A missing description key is an inconclusive read, never an empty description: Jira returns
# null for "no description", so only null — or a doc the converter can read — may stand for one.
# Anything else, an absent key included, is exit 5.
[ "$(printf '%s' "$raw" | jq -r '.fields | has("description")' 2>/dev/null)" = true ] ||
    die 'carries no description field'
desc_type="$(printf '%s' "$raw" | jq -r '.fields.description | type' 2>/dev/null)"
if [ "$desc_type" = object ]; then
    [ "$(printf '%s' "$raw" | jq -r '.fields.description.type' 2>/dev/null)" = doc ] &&
        [ "$(printf '%s' "$raw" | jq -r '.fields.description.content | type' 2>/dev/null)" = array ] ||
        die 'carries a malformed description'
else
    [ "$desc_type" = null ] || die 'carries a malformed description'
fi
[ "$(printf '%s' "$raw" | jq -r '.fields.status.name | type' 2>/dev/null)" = string ] || die 'carries no status name'
[ "$(printf '%s' "$raw" | jq -r '.fields.status.statusCategory.key | type' 2>/dev/null)" = string ] ||
    die 'carries no status category'
[ "$(printf '%s' "$raw" | jq -r '.fields.labels | type' 2>/dev/null)" = array ] || die 'carries no labels array'
[ "$(printf '%s' "$raw" | jq '[.fields.labels[] | select(type != "string")] | length' 2>/dev/null)" = 0 ] ||
    die 'carries a non-string label'
[ "$(printf '%s' "$raw" | jq -r '.fields.issuetype.name | type' 2>/dev/null)" = string ] ||
    die 'carries no issue type'
[ "$(printf '%s' "$raw" | jq -r '.fields.comment | type' 2>/dev/null)" = object ] ||
    die 'carries no comment connection'
[ "$(printf '%s' "$raw" | jq -r '.fields.comment.comments | type' 2>/dev/null)" = array ] ||
    die 'carries no comments array'
[ "$(printf '%s' "$raw" | jq -r '.fields.comment.total | type' 2>/dev/null)" = number ] ||
    die 'carries no comment total'
[ "$(printf '%s' "$raw" | jq -r '.fields.comment.total == (.fields.comment.comments | length)' 2>/dev/null)" = true ] ||
    die 'counts more comments than it returns — acli cannot page, so the read would be truncated'
[ "$(printf '%s' "$raw" | jq '[.fields.comment.comments[] | select((.author.displayName | type) != "string" or
    (.author.displayName | length) == 0 or (.created | type) != "string" or (.created | length) == 0 or
    (.body | type) != "object" or .body.type != "doc" or (.body.content | type) != "array")] | length' 2>/dev/null)" = 0 ] ||
    die 'carries a malformed comment — a body that is not an ADF document cannot be searched'
[ "$(printf '%s' "$raw" | jq -r '.fields.subtasks | type' 2>/dev/null)" = array ] || die 'carries no subtasks array'
[ "$(printf '%s' "$raw" | jq '[.fields.subtasks[] | select((.key | type) != "string" or (.key | length) == 0 or
    (.fields.summary | type) != "string" or (.fields.summary | length) == 0 or
    (.fields.status.statusCategory.key | type) != "string" or
    (.fields.status.statusCategory.key | length) == 0)] | length' 2>/dev/null)" = 0 ] ||
    die 'carries a malformed subtask'

title="$(printf '%s' "$raw" | jq -r '.fields.summary')"
desc_json="$(printf '%s' "$raw" | jq -c '.fields.description')"
raw_state="$(printf '%s' "$raw" | jq -r '.fields.status.name')"
case "$(printf '%s' "$raw" | jq -r '.fields.status.statusCategory.key')" in
    done) state=closed ;;
    *) state=open ;;
esac

# The spec check comes first: the expand titled "Spec (plan-issue v1)" holding exactly one code
# block whose first line is the marker makes the block's text the body, byte for byte. Otherwise
# the converted description is. A converter failure is an unreadable answer, never an empty body.
spec=no
if [ "$desc_type" = null ]; then
    : > "$body_file"
else
    spec_err="$(printf '%s' "$desc_json" | node "$adf" spec 2>&1 > "$body_file")"
    spec_rc=$?
    if [ "$spec_rc" -eq 0 ]; then
        spec=yes
    elif [ "$spec_rc" -eq 1 ] && [ -z "$spec_err" ]; then
        printf '%s' "$desc_json" | node "$adf" text > "$body_file" ||
            die 'the description could not be converted'
    else
        echo "fetch: the spec check failed on the description of $ref (exit $spec_rc):" >&2
        printf '%s\n' "$spec_err" | head -n 20 >&2
        exit 5
    fi
fi

# The parent rides one view of its own key: its description becomes parent.body.
parent_json=null
parent_type="$(printf '%s' "$raw" | jq -r '.fields.parent | type' 2>/dev/null)"
if [ "$parent_type" = object ]; then
    parent_key="$(printf '%s' "$raw" | jq -r '.fields.parent.key // empty' 2>/dev/null | tr '[:lower:]' '[:upper:]')"
    [ -n "$parent_key" ] || die 'carries a parent without a key'
    parent_title="$(printf '%s' "$raw" | jq -r '.fields.parent.fields.summary // empty' 2>/dev/null)"
    [ -n "$parent_title" ] || die 'carries a parent without a title'
    praw="$(view "$parent_key")"
    prc=$?
    if [ "$prc" -ne 0 ] || ! json_valid "$praw"; then
        echo "fetch: no readable answer for the parent $parent_key (exit $prc):" >&2
        printf '%s\n' "$praw" | head -n 20 >&2
        exit 5
    fi
    [ "$(printf '%s' "$praw" | jq -r '.key // empty' 2>/dev/null | tr '[:lower:]' '[:upper:]')" = "$parent_key" ] ||
        die "the parent answer is for another key than $parent_key"
    [ "$(printf '%s' "$praw" | jq -r '.fields | type' 2>/dev/null)" = object ] ||
        die 'the parent answer carries no fields object'
    [ "$(printf '%s' "$praw" | jq -r '.fields.summary | type' 2>/dev/null)" = string ] ||
        die 'the parent answer carries no summary'
    # The same description rule as the issue itself: the key must be there, and its value must
    # be null or a doc — an absent key or a non-doc object is an inconclusive read, exit 5.
    [ "$(printf '%s' "$praw" | jq -r '.fields | has("description")' 2>/dev/null)" = true ] ||
        die 'the parent answer carries no description field'
    ptype="$(printf '%s' "$praw" | jq -r '.fields.description | type' 2>/dev/null)"
    if [ "$ptype" = object ]; then
        [ "$(printf '%s' "$praw" | jq -r '.fields.description.type' 2>/dev/null)" = doc ] &&
            [ "$(printf '%s' "$praw" | jq -r '.fields.description.content | type' 2>/dev/null)" = array ] ||
            die 'the parent answer carries a malformed description'
    else
        [ "$ptype" = null ] || die 'the parent answer carries a malformed description'
    fi
    if [ "$ptype" = null ]; then
        parent_body=''
    else
        parent_body="$(printf '%s' "$praw" | jq -c '.fields.description' | node "$adf" text)" ||
            die 'the parent description could not be converted'
    fi
    parent_json="$(jq -cn --arg ref "$parent_key" --arg title "$parent_title" --arg body "$parent_body" \
        '{ref: $ref, title: $title, body: $body}')"
elif [ "$parent_type" != null ]; then
    die 'carries a malformed parent'
fi

# One comment body per converter call; the oldest first sort happens at assembly. The comments
# walk a temp file because a piped while would lose the accumulator to a subshell.
printf '%s' "$raw" | jq -c '.fields.comment.comments[]' > "$comments_file"
comments_json='['
sep=
while IFS= read -r comment; do
    author="$(printf '%s' "$comment" | jq -r '.author.displayName')"
    created="$(printf '%s' "$comment" | jq -r '.created')"
    cid="$(printf '%s' "$comment" | jq -r 'if (.id | type) == "string" then .id else "" end')"
    if [ -n "$cid" ]; then comment_url="https://$site/browse/$ref?focusedCommentId=$cid"; else comment_url=; fi
    body="$(printf '%s' "$comment" | jq -c '.body' | node "$adf" text)" ||
        die 'a comment body could not be converted'
    comments_json="$comments_json$sep$(jq -cn \
        --arg author "$author" --arg createdAt "$created" --arg body "$body" --arg url "$comment_url" \
        '{author: $author, createdAt: $createdAt, body: $body, url: $url}')"
    sep=,
done < "$comments_file"
comments_json="$comments_json]"

children_json="$(printf '%s' "$raw" | jq -c '[.fields.subtasks[] |
    {ref: .key, title: .fields.summary, state: (if .fields.status.statusCategory.key == "done" then "closed" else "open" end)}]')"
labels_json="$(printf '%s' "$raw" | jq -c '[.fields.labels[]]')"
extra_json="$(printf '%s' "$raw" | jq -c '{type: .fields.issuetype.name}')"

file="$out/issue-$(printf '%s\n' "$ref" | tr '[:upper:]' '[:lower:]').json"
jq -n \
    --arg ref "$ref" \
    --arg title "$title" \
    --arg state "$state" \
    --arg rawState "$raw_state" \
    --arg url "https://$site/browse/$ref" \
    --argjson labels "$labels_json" \
    --argjson parent "$parent_json" \
    --argjson children "$children_json" \
    --argjson comments "$comments_json" \
    --argjson extra "$extra_json" \
    --rawfile body "$body_file" \
    '{
        ref: $ref,
        title: $title,
        body: $body,
        state: $state,
        rawState: $rawState,
        labels: $labels,
        parent: $parent,
        children: $children,
        comments: ($comments | sort_by(.createdAt)),
        url: $url,
        extra: $extra
    }' > "$file" || {
    echo "fetch: could not write the normalized issue for $ref" >&2
    exit 5
}

echo "REF=$ref"
echo "N=$(printf '%s\n' "$ref" | tr '[:upper:]' '[:lower:]')"
echo "STATE=$state"
echo "RAW_STATE=$raw_state"
echo 'TRACKER=jira'
echo "FILE=$file"
echo "SPEC=$spec"