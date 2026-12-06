# Shared core of trackers/<tracker>/comment.sh — sourced, never run on its own. It holds every step
# of "post a comment at most once": the usage check, the marker, the thread read before the post,
# the post, and the read-back that confirms it. It names no tracker CLI. The caller sets `dir` (its
# own directory, holding the tracker's fetch.sh) and defines `post_comment <ref> <body-file>`, which
# returns 0 when the CLI accepted the post; the user's original argument is in $ARG and a scratch
# directory in $work. The caller runs under `set -u`, and its arguments are this script's.
#
# The thread is read with the tracker's own fetch.sh, so its validation, paging and refusal of a
# truncated answer apply here: a read that fails, times out or arrives malformed is never "the
# marker is not there". The marker is `<!-- dt-comment:<crc>-<len> -->`, the cksum of REF plus the
# body (or of REF plus `key:<K>` under --key), appended to the posted body as its last line.

comment_usage() {
    echo 'usage: comment.sh <REF> <body-file> [--key K]' >&2
    exit 2
}
[ $# -ge 2 ] || comment_usage
ARG="$1"
BODY="$2"
shift 2
[ -n "$ARG" ] || comment_usage
[ -f "$BODY" ] && [ -s "$BODY" ] || {
    echo "comment: the body file is missing or empty: $BODY" >&2
    comment_usage
}
KEY=
HAS_KEY=
while [ $# -gt 0 ]; do
    case "$1" in
        --key)
            [ -z "$HAS_KEY" ] && [ $# -ge 2 ] && [ -n "$2" ] || comment_usage
            KEY="$2"
            HAS_KEY=yes
            shift 2
            ;;
        *) comment_usage ;;
    esac
done

for tool in cksum mktemp jq sed head cat rm; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "comment: $tool not on PATH" >&2
        exit 4
    }
done

work="$(mktemp -d)" || {
    echo 'comment: could not create a scratch directory' >&2
    exit 5
}
trap 'rm -rf "$work"' EXIT

UNCONFIRMED='comment: the post was not confirmed — rerunning is safe, it reads the thread first'

# Reads the thread through fetch.sh into READ_REF and READ_FILE. Fetch's exit 2, 3 and 4 pass
# through when $1 is `first`; every other failure — and any failure of the read-back — is exit 5.
read_thread() {
    rt_dir="$(mktemp -d "$work/read.XXXXXX")" || exit 5
    rt_out="$(sh "$dir/fetch.sh" "$ARG" "$rt_dir" 2>"$work/fetch.err")"
    rt_rc=$?
    if [ "$rt_rc" -ne 0 ]; then
        head -n 20 "$work/fetch.err" >&2
        if [ "$1" = first ]; then
            case "$rt_rc" in
                2 | 3 | 4) exit "$rt_rc" ;;
            esac
        else
            echo "$UNCONFIRMED" >&2
        fi
        exit 5
    fi
    READ_REF="$(printf '%s\n' "$rt_out" | sed -n 's/^REF=//p' | head -n 1)"
    READ_FILE="$(printf '%s\n' "$rt_out" | sed -n 's/^FILE=//p' | head -n 1)"
    if [ -z "$READ_REF" ] || [ -z "$READ_FILE" ] || [ ! -f "$READ_FILE" ]; then
        echo 'comment: fetch.sh printed no REF or FILE' >&2
        [ "$1" = first ] || echo "$UNCONFIRMED" >&2
        exit 5
    fi
}

# Prints the url of the first comment of FILE $1 whose body holds the marker, or `none`. A matched
# comment without a url, or a file jq cannot read, is exit 5.
find_marker() {
    # Every comment must carry a string body, or "no comment holds the marker" would be a guess.
    [ "$(jq -r '(.comments | type) == "array" and ([.comments[] | select(type != "object" or (.body | type) != "string")] | length) == 0' "$1" 2>/dev/null)" = true ] || {
        echo 'comment: the thread has a comment without a readable body' >&2
        return 1
    }
    fm_url="$(jq -r --arg m "$MARKER" '
        [.comments[] | select((.body | type) == "string" and (.body | contains($m)))]
        | if length == 0 then "none" else (.[0].url // "" | if type == "string" then . else "" end) end' "$1" 2>/dev/null)" || {
        echo 'comment: the thread could not be searched' >&2
        return 1
    }
    [ -n "$fm_url" ] || {
        echo 'comment: the matching comment has no url' >&2
        return 1
    }
    FOUND_URL="$fm_url"
}

read_thread first
REF="$READ_REF"
if [ -n "$HAS_KEY" ]; then
    sum="$({
        printf '%s\n' "$REF"
        printf 'key:%s' "$KEY"
    } | cksum)"
else
    sum="$({
        printf '%s\n' "$REF"
        cat "$BODY"
    } | cksum)"
fi
crc="${sum%% *}"
rest="${sum#* }"
len="${rest%% *}"
case "$crc$len" in
    '' | *[!0-9]*)
        echo "comment: cksum printed an unexpected answer: $sum" >&2
        exit 5
        ;;
esac
MARKER="<!-- dt-comment:$crc-$len -->"

find_marker "$READ_FILE" || exit 5
if [ "$FOUND_URL" != none ]; then
    printf 'URL=%s\n' "$FOUND_URL"
    exit 0
fi

post_file="$work/post.md"
printf '%s\n\n%s\n' "$(cat "$BODY")" "$MARKER" > "$post_file" || exit 5
if ! post_comment "$REF" "$post_file" >/dev/null 2>"$work/post.err"; then
    head -n 20 "$work/post.err" >&2
    echo "$UNCONFIRMED" >&2
    exit 5
fi

# A fresh read: the first answer predates the post and is never reused.
read_thread second
if ! find_marker "$READ_FILE" || [ "$FOUND_URL" = none ]; then
    echo "$UNCONFIRMED" >&2
    exit 5
fi
printf 'URL=%s\n' "$FOUND_URL"
