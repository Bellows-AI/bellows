#!/bin/sh
# Publish a linted spec to Jira, confirmed through a read-back, and print the issue's tokens.
#
#   sh publish.sh create <PROJECT-KEY> "<title>" <spec-file> [<parent-KEY>]
#   sh publish.sh update <KEY-or-URL> <spec-file> ["<title>"]
#   REF=ABC-12
#   URL=https://<site>.atlassian.net/browse/ABC-12
#
# The description is an ADF document built by adf.mjs beside this script: the marker line as a
# paragraph, the spec's Why section as paragraphs, and the whole spec file byte for byte in one
# markdown code block inside an expand node titled "Spec (plan-issue v1)" — the shape fetch.sh
# reads back as SPEC=yes. update first preserves the old description as a comment (unless it is
# empty or already a spec) and leaves the description unchanged while that comment is not
# confirmed; only then does it edit.
# Exit: 2 usage, 3 the issue is confirmed not found, 4 acli/jq/node missing, not logged in, or
#       logged in to a site other than the one a URL names, 5 an unconfirmed read or write.
set -u

MARKER='<!-- plan-issue spec v1 -->'
usage() {
    echo 'usage: publish.sh create <PROJECT-KEY> "<title>" <spec-file> [<parent-KEY>]' >&2
    echo '       publish.sh update <KEY-or-URL> <spec-file> ["<title>"]' >&2
    exit 2
}
spec_ok() {
    [ -f "$1" ] && [ "$(head -n 1 "$1")" = "$MARKER" ] || {
        echo "publish: $1 is not a spec file (first line must be $MARKER)" >&2
        exit 2
    }
}
# A tracker key: the same anchored check fetch.sh applies; it accepts single-digit numbers.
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
upper() { printf '%s\n' "$1" | tr '[:lower:]' '[:upper:]'; }

# Usage first: bad arguments exit 2 on any machine, before the tool and login checks.
cmd="${1:-}"
url_host=
case "$cmd" in
create)
    [ $# -ge 4 ] && [ $# -le 5 ] || usage
    project="$2"
    title="$3"
    file="$4"
    parent="${5:-}"
    if [ -n "$parent" ]; then
        is_key "$parent" || usage
    fi
    spec_ok "$file"
    ;;
update)
    [ $# -ge 3 ] && [ $# -le 4 ] || usage
    arg="$2"
    [ -n "$arg" ] || usage
    file="$3"
    title="${4:-}"
    spec_ok "$file"
    # The same argument rules fetch.sh applies: a bare key, or an atlassian.net URL whose path
    # carries the key after /browse/ — a fragment, a query or a single trailing slash may follow.
    # The host rides before /browse/ and names the site the issue lives on.
    case "$arg" in
        *'atlassian.net/browse/'*)
            seg="${arg#*'atlassian.net/browse/'}"
            key="${seg%%[!A-Za-z0-9-]*}"
            rest="${seg#"$key"}"
            is_key "$key" || usage
            case "$rest" in
                '' | '#'* | '?'* | '/') ;;
                *) usage ;;
            esac
            url_host="${arg#*://}"
            url_host="${url_host%%/*}"
            ref="$(upper "$key")"
            ;;
        *)
            is_key "$arg" || usage
            ref="$(upper "$arg")"
            ;;
    esac
    ;;
*) usage ;;
esac

for tool in acli jq node; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "publish: $tool not on PATH" >&2
        exit 4
    }
done
auth="$(acli jira auth status 2>&1)" || {
    echo 'publish: acli is not logged in — run: acli jira auth login' >&2
    exit 4
}
site="$(printf '%s\n' "$auth" | sed -n 's/^[[:space:]]*Site:[[:space:]]*//p' | head -n 1)"
[ -n "$site" ] || {
    echo 'publish: acli is logged in but printed no Site line' >&2
    exit 5
}
site="${site#*://}"
site="${site%/}"

# A URL names the site its issue lives on; acli writes to the site it is logged in to. A mismatch
# would rewrite another site's issue and report success — refuse instead, exit 4: the remedy is
# the login the message names.
if [ -n "$url_host" ]; then
    site_lc="$(printf '%s\n' "$site" | tr '[:upper:]' '[:lower:]')"
    url_lc="$(printf '%s\n' "$url_host" | tr '[:upper:]' '[:lower:]')"
    if [ "$site_lc" != "$url_lc" ]; then
        echo "publish: logged in to $site, the issue is on $url_host: run acli jira auth login for that site" >&2
        exit 4
    fi
fi

# The converter and the fetch backend sit beside this script, reached through the path the caller
# used.
case "$0" in
    */*) dir="${0%/*}" ;;
    *) dir='.' ;;
esac
adf="$dir/adf.mjs"
fetch="$dir/fetch.sh"

# Scratch for the built ADF, the fetch output and the preserved description, removed on every exit.
work="$(mktemp -d)" || {
    echo 'publish: could not create a temp directory' >&2
    exit 5
}
trap 'rm -rf "$work"' EXIT
adf_file="$work/description.json"
node "$adf" build "$file" > "$adf_file" || {
    echo 'publish: could not build the ADF description' >&2
    exit 5
}

# fetch_tokens <argument> <stderr-file>: prints fetch.sh's tokens, or returns non-zero.
fetch_tokens() {
    sh "$fetch" "$1" "$work" 2>"$2"
}

# confirm_written <KEY>: the write counts only when a fresh fetch reads the key back as SPEC=yes
# with a body byte-equal to the spec file.
confirm_written() {
    toks="$(fetch_tokens "$1" "$work/confirm.err")"
    frc=$?
    if [ "$frc" -ne 0 ]; then
        echo "publish: could not confirm the write by reading $1 back (exit $frc):" >&2
        head -n 20 "$work/confirm.err" >&2
        exit 5
    fi
    spec="$(printf '%s\n' "$toks" | sed -n 's/^SPEC=//p')"
    file_tok="$(printf '%s\n' "$toks" | sed -n 's/^FILE=//p')"
    if [ "$spec" != yes ] || [ -z "$file_tok" ] || [ ! -f "$file_tok" ]; then
        echo "publish: the description of $1 does not read back as the spec" >&2
        exit 5
    fi
    jq -j '.body' "$file_tok" > "$work/read-back.txt" 2>/dev/null || {
        echo "publish: the description of $1 does not read back as the spec" >&2
        exit 5
    }
    cmp -s "$work/read-back.txt" "$file" || {
        echo "publish: the description of $1 does not read back as the spec" >&2
        exit 5
    }
}

case "$cmd" in
create)
    run_create() {
        if [ -n "$parent" ]; then
            acli jira workitem create --project "$project" --type Task --summary "$title" \
                --description-file "$adf_file" --parent "$parent" --json 2>&1
        else
            acli jira workitem create --project "$project" --type Task --summary "$title" \
                --description-file "$adf_file" --json 2>&1
        fi
    }
    created="$(run_create)"
    crc=$?
    if [ "$crc" -ne 0 ] || ! printf '%s' "$created" | jq -e . >/dev/null 2>&1; then
        echo 'publish: create not confirmed:' >&2
        printf '%s\n' "$created" | head -n 20 >&2
        exit 5
    fi
    # The create counts only when the answer confirms it with a valid key — an empty answer,
    # garbage or a junk key is an unconfirmed create, never a REF= the caller cannot use.
    new_ref="$(printf '%s' "$created" | jq -r '.key // empty' 2>/dev/null)"
    if [ -z "$new_ref" ] || ! is_key "$new_ref"; then
        echo 'publish: create not confirmed:' >&2
        printf '%s\n' "$created" | head -n 20 >&2
        exit 5
    fi
    ref="$(upper "$new_ref")"
    confirm_written "$ref"
    echo "REF=$ref"
    echo "URL=https://$site/browse/$ref"
    ;;
update)
    # Read the current issue through the same fetch the callers read: its SPEC verdict and body
    # decide whether the description needs preserving, and its FILE carries the normalized issue.
    toks="$(fetch_tokens "$arg" "$work/read.err")"
    frc=$?
    if [ "$frc" -ne 0 ]; then
        if [ "$frc" -eq 3 ]; then
            echo "publish: issue not found: $arg" >&2
            exit 3
        fi
        echo "publish: could not read issue $arg (exit $frc):" >&2
        head -n 20 "$work/read.err" >&2
        exit 5
    fi
    spec_flag="$(printf '%s\n' "$toks" | sed -n 's/^SPEC=//p')"
    file_tok="$(printf '%s\n' "$toks" | sed -n 's/^FILE=//p')"
    [ -n "$spec_flag" ] && [ -n "$file_tok" ] && [ -f "$file_tok" ] || {
        echo "publish: could not read issue $arg (no tokens)" >&2
        exit 5
    }
    [ "$(jq -r '.body | type' "$file_tok" 2>/dev/null)" = string ] &&
        [ "$(jq -r '.comments | type' "$file_tok" 2>/dev/null)" = array ] || {
        echo "publish: could not read issue $arg" >&2
        exit 5
    }
    old_body="$(jq -r '.body' "$file_tok")"
    old_count="$(jq '.comments | length' "$file_tok")"
    if [ "$spec_flag" != yes ] && [ -n "$(printf '%s' "$old_body" | tr -d '[:space:]')" ]; then
        # Preserve: the raw ADF from a second read — exactly what Jira holds — as a comment, and
        # the comment counts only when a fresh fetch shows one more comment than before, the
        # newest carrying the old description's text. Until then the description stays untouched.
        old_raw="$(acli jira workitem view "$ref" --fields description --json 2>&1)"
        # The preservation comment needs the raw ADF Jira holds: the description key must be
        # there and hold a doc. An absent key, a null or a non-doc object is an unconfirmed
        # read — the old text is not knowable, so nothing is written.
        if [ "$?" -ne 0 ] || ! printf '%s' "$old_raw" | jq -e . >/dev/null 2>&1 ||
            [ "$(printf '%s' "$old_raw" | jq -r '.fields | has("description")' 2>/dev/null)" != true ] ||
            [ "$(printf '%s' "$old_raw" | jq -r '.fields.description.type' 2>/dev/null)" != doc ] ||
            [ "$(printf '%s' "$old_raw" | jq -r '.fields.description.content | type' 2>/dev/null)" != array ]; then
            echo 'publish: could not preserve the old description; description left unchanged' >&2
            exit 5
        fi
        comment_file="$work/old-description.json"
        printf '%s' "$old_raw" | jq -c '.fields.description' > "$comment_file" || {
            echo 'publish: could not preserve the old description; description left unchanged' >&2
            exit 5
        }
        acli jira workitem comment create --key "$ref" --body-file "$comment_file" --json >/dev/null 2>&1 || {
            echo 'publish: could not preserve the old description; description left unchanged' >&2
            exit 5
        }
        kept="$(fetch_tokens "$ref" "$work/confirm.err")" || {
            echo 'publish: could not preserve the old description; description left unchanged' >&2
            exit 5
        }
        kept_file="$(printf '%s\n' "$kept" | sed -n 's/^FILE=//p')"
        if [ -z "$kept_file" ] || [ ! -f "$kept_file" ] ||
            [ "$(jq --arg body "$old_body" --argjson count "$old_count" \
                '.comments | length == ($count + 1) and .[-1].body == $body' "$kept_file" 2>/dev/null)" != true ]; then
            echo 'publish: could not preserve the old description; description left unchanged' >&2
            exit 5
        fi
    fi
    if [ -n "$title" ]; then
        acli jira workitem edit --key "$ref" --description-file "$adf_file" --summary "$title" --yes --json >/dev/null 2>&1 || {
            echo 'publish: could not update the issue' >&2
            exit 5
        }
    else
        acli jira workitem edit --key "$ref" --description-file "$adf_file" --yes --json >/dev/null 2>&1 || {
            echo 'publish: could not update the issue' >&2
            exit 5
        }
    fi
    confirm_written "$ref"
    echo "REF=$ref"
    echo "URL=https://$site/browse/$ref"
    ;;
esac
