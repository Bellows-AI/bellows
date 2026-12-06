# Shared reading of a CLI's JSON answer for trackers/<tracker>/{fetch,search}.sh — sourced, never
# run on its own; it names no tracker. A caller never feeds an answer to jq directly: jq runs its
# filter once per input document, so an answer of `null` followed by a valid result would be judged
# by the last document, and with jq 1.6 an empty answer passes `jq -e .`.
#
# `json_valid <answer>` returns 0 only when the answer is exactly one JSON document that is not
# null or false: several documents, none (empty or whitespace only), or unparsable text is 1.
# `gql_errors <document>` prints `none` (no `errors` key), `errors` (a non-empty array of objects
# with a string message) or `bad` (any other `errors` value, or a document that is not an object).

json_valid() {
    printf '%s' "$1" | jq -s -e 'length == 1 and .[0] != null and .[0] != false' >/dev/null 2>&1
}

gql_errors() {
    printf '%s' "$1" | jq -r '
        if type != "object" then "bad"
        elif has("errors") then
            (if (.errors | type) == "array" and (.errors | length) > 0
                and all(.errors[]; type == "object" and (.message | type) == "string")
            then "errors" else "bad" end)
        else "none" end' 2>/dev/null
}
