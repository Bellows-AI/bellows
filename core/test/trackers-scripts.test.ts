import { spawnSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * The dt tracker backends (plugins/dev-toolkit/trackers): one detect.sh that routes an
 * issue argument — and, in its --target mode, a free-text target — to a backend, per-backend
 * fetch.sh / followup.sh pairs and publish.sh writers answering one contract — the same tokens and
 * one normalized shape whatever tracker owns the issue. Run against fake `gh` / `linear` / `acli`
 * binaries on a temp PATH that log their argv; jq is real, the host's logins are never reached, and
 * every scratch directory goes away in afterEach. The exit codes are the contract: 2 usage, 3
 * confirmed not found, 4 tool missing or not logged in, 5 unreadable or malformed — a failed read
 * never becomes "not found", an empty answer or a written file.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TRACKERS = fileURLToPath(new URL('../../plugins/dev-toolkit/trackers/', import.meta.url));
const DETECT = join(TRACKERS, 'detect.sh');
const FIX = readFileSync(new URL('../../plugins/dev-toolkit/skills/fix/SKILL.md', import.meta.url), 'utf8');
const SPEC_FIX = readFileSync(new URL('../../plugins/dev-toolkit/skills/spec-fix/SKILL.md', import.meta.url), 'utf8');
// Read lazily: the skill lands with its rename, and the pins below fail per case until it does.
const PLAN = () =>
    readFileSync(new URL('../../plugins/dev-toolkit/skills/plan-issue/SKILL.md', import.meta.url), 'utf8');
const MARKER = '<!-- plan-issue spec v1 -->';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), 'trackers-'));
    dirs.push(dir);
    return dir;
};

/** The host's jq, wherever the environment put it (the gate installs it into node_modules/.bin). */
let jq: string | undefined;
const requireJq = (): string => {
    if (jq === undefined) {
        const onPath = spawnSync('sh', ['-c', 'command -v jq'], { encoding: 'utf8' }).stdout.trim();
        const local = join(ROOT, 'node_modules', '.bin', 'jq');
        jq = onPath || (existsSync(local) ? local : '');
        if (!jq) throw new Error('no jq on PATH or node_modules/.bin — the tracker scripts need one');
    }
    return jq;
};

/** A bin directory holding symlinks to exactly the named host tools — nothing else is reachable. */
const bin = (names: string[]): string => {
    const dir = join(scratch(), 'bin');
    mkdirSync(dir);
    for (const name of names) {
        // jq may live only in node_modules/.bin (the gate installs it there): resolve it centrally.
        const found =
            name === 'jq'
                ? requireJq()
                : spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
        expect(found, `no ${name} on the host to run the trackers`).toBeTruthy();
        symlinkSync(found, join(dir, name));
    }
    return dir;
};

// The PATH is the bin dir ALONE: the host has a real gh (and everything else), so a bin dir that
// omits a tool must make that tool genuinely absent, and a fake must genuinely shadow the host.
const env = (path: string, vars: Record<string, string> = {}) => ({
    ...process.env,
    PATH: path,
    ...vars,
});
const run = (script: string, args: string[], vars: NodeJS.ProcessEnv, cwd?: string) =>
    spawnSync('sh', [script, ...args], { env: vars, encoding: 'utf8', cwd });

/** Installs the fake `linear` CLI: `auth whoami` answers TK_LINEAR_WHOAMI (default 0), `api` prints
 * TK_LINEAR_API — or TK_LINEAR_CURSOR once the call carries a cursor variable, or TK_LINEAR_MUTATE
 * for a mutation call — exits TK_LINEAR_API_EXIT, and logs every call to TK_LINEAR_LOG. */
const linearFake = (path: string) => {
    writeFileSync(
        join(path, 'linear'),
        [
            '#!/bin/sh',
            '[ "$1" = auth ] && [ "$2" = whoami ] && exit ${TK_LINEAR_WHOAMI:-0}',
            'if [ "$1" = api ]; then',
            '    echo "$*" >> "$TK_LINEAR_LOG"',
            '[ -z "${TK_LINEAR_ERR:-}" ] || printf \'%s\\n\' "$TK_LINEAR_ERR" >&2',
            '    case "$*" in',
            "    *'--variable cursor='*) printf '%s' \"$TK_LINEAR_CURSOR\" ;;",
            "    *'mutation('*) printf '%s' \"$TK_LINEAR_MUTATE\" ;;",
            '    *) printf \'%s\' "$TK_LINEAR_API" ;;',
            '    esac',
            '    exit ${TK_LINEAR_API_EXIT:-0}',
            'fi',
            'echo "fake linear: unexpected call: $*" >&2',
            'exit 99',
            '',
        ].join('\n'),
        { mode: 0o755 }
    );
};

/** Installs the fake `gh`: `auth status` answers TK_GH_AUTH (default 0), `issue view` prints
 * TK_GH_VIEW and exits TK_GH_VIEW_EXIT, `issue create` prints TK_GH_CREATE and exits
 * TK_GH_CREATE_EXIT, and every call is logged to TK_GH_LOG. */
const ghFake = (path: string) => {
    writeFileSync(
        join(path, 'gh'),
        [
            '#!/bin/sh',
            'echo "$*" >> "$TK_GH_LOG"',
            '[ -z "${TK_GH_ERR:-}" ] || printf \'%s\\n\' "$TK_GH_ERR" >&2',
            'if [ "$1 $2" = "auth status" ]; then',
            '    exit ${TK_GH_AUTH:-0}',
            'fi',
            'if [ "$1 $2" = "issue view" ]; then',
            '    printf \'%s\' "$TK_GH_VIEW"',
            '    exit ${TK_GH_VIEW_EXIT:-0}',
            'fi',
            'if [ "$1 $2" = "issue create" ]; then',
            '    printf \'%s\' "$TK_GH_CREATE"',
            '    exit ${TK_GH_CREATE_EXIT:-0}',
            'fi',
            'if [ "$1 $2" = "issue list" ]; then',
            '    printf \'%s\' "$TK_GH_LIST"',
            '    exit ${TK_GH_LIST_EXIT:-0}',
            'fi',
            'echo "fake gh: unexpected call: $*" >&2',
            'exit 99',
            '',
        ].join('\n'),
        { mode: 0o755 }
    );
};

/** Installs the fake `acli`: `jira auth status` prints `  Site: TK_ACLI_SITE` (indented, as acli does; when set)
 * and exits TK_ACLI_AUTH (default 0); `jira workitem view <KEY>` prints the TK_ACLI_VIEW_<KEY with - as _>
 * answer and exits TK_ACLI_VIEW_EXIT — except the key named by TK_ACLI_FAIL_KEY, which prints
 * TK_ACLI_FAIL_OUT and exits TK_ACLI_FAIL_EXIT (default 1); `jira workitem create` prints
 * TK_ACLI_CREATE and exits TK_ACLI_CREATE_EXIT; `jira workitem link create` exits TK_ACLI_LINK_EXIT.
 * Every call is logged to TK_ACLI_LOG. */
const acliFake = (path: string) => {
    writeFileSync(
        join(path, 'acli'),
        [
            '#!/bin/sh',
            'printf \'%s\\n\' "$*" >> "$TK_ACLI_LOG"',
            '[ -z "${TK_ACLI_ERR:-}" ] || printf \'%s\\n\' "$TK_ACLI_ERR" >&2',
            'if [ "$1 $2 $3" = "jira auth status" ]; then',
            '    [ -n "$TK_ACLI_SITE" ] && echo "  Site: $TK_ACLI_SITE"',
            '    exit ${TK_ACLI_AUTH:-0}',
            'fi',
            'if [ "$1 $2 $3" = "jira workitem view" ]; then',
            '    if [ "$4" = "$TK_ACLI_FAIL_KEY" ]; then',
            '        printf \'%s\' "$TK_ACLI_FAIL_OUT"',
            '        exit ${TK_ACLI_FAIL_EXIT:-1}',
            '    fi',
            "    key=\"$(printf '%s' \"$4\" | tr '[:lower:]-' '[:upper:]_')\"",
            '    eval "printf \'%s\' \\"\\$TK_ACLI_VIEW_$key\\""',
            '    exit ${TK_ACLI_VIEW_EXIT:-0}',
            'fi',
            'if [ "$1 $2 $3" = "jira workitem create" ]; then',
            '    printf \'%s\' "$TK_ACLI_CREATE"',
            '    exit ${TK_ACLI_CREATE_EXIT:-0}',
            'fi',
            'if [ "$1 $2 $3 $4" = "jira workitem link create" ]; then',
            '    exit ${TK_ACLI_LINK_EXIT:-0}',
            'fi',
            'if [ "$1 $2 $3" = "jira workitem search" ]; then',
            '    printf \'%s\' "$TK_ACLI_SEARCH"',
            '    exit ${TK_ACLI_SEARCH_EXIT:-0}',
            'fi',
            'echo "fake acli: unexpected call: $*" >&2',
            'exit 99',
            '',
        ].join('\n'),
        { mode: 0o755 }
    );
};

/** A stateful fake `acli`: the store at TK_ACLI_STATE holds `{"next":N,"issues":{KEY:issue}}`.
 * `jira auth status` prints `  Site: TK_ACLI_SITE` (indented, as acli does) and exits TK_ACLI_AUTH;
 * `jira workitem view` prints the stored issue, or TK_ACLI_FAIL_OUT/TK_ACLI_FAIL_EXIT for TK_ACLI_FAIL_KEY, and exits
 * TK_ACLI_VIEW_EXIT; `jira workitem create` records `ABC-<next>` from --project/--summary/
 * --description-file/--parent and prints its key — unless TK_ACLI_CREATE_OUT (printed verbatim)
 * or TK_ACLI_CREATE_EXIT say otherwise; `jira workitem edit` records --description-file (and the
 * title when --summary is given; TK_ACLI_EDIT_BARE records a description without the spec,
 * TK_ACLI_EDIT_DELTA appends to the spec code text) and exits TK_ACLI_EDIT_EXIT; `jira workitem
 * comment create` appends --body-file as a comment unless TK_ACLI_COMMENT_EXIT is non-zero or
 * TK_ACLI_COMMENT_SILENT is set. A `view` whose `--fields` value is `description` answers with
 * the stored issue's description replaced by TK_ACLI_RAW_DESC, after a TK_ACLI_RAW_PREFIX line
 * when that is set (`absent` deletes the key, any other value replaces it as JSON); every other
 * `view` answers with the description replaced by TK_ACLI_VIEW_DESC the same way. Every call is
 * logged to TK_ACLI_LOG. */
const acliStateFake = (path: string) => {
    writeFileSync(
        join(path, 'acli'),
        [
            '#!/bin/sh',
            'echo "$*" >> "$TK_ACLI_LOG"',
            '[ -z "${TK_ACLI_ERR:-}" ] || printf \'%s\\n\' "$TK_ACLI_ERR" >&2',
            'if [ "$1 $2 $3" = "jira auth status" ]; then',
            '    [ -n "$TK_ACLI_SITE" ] && echo "  Site: $TK_ACLI_SITE"',
            '    exit ${TK_ACLI_AUTH:-0}',
            'fi',
            'prev=',
            'key=',
            'project=',
            'parent=',
            'summary=',
            'dfile=',
            'bfile=',
            'fields=',
            'for a in "$@"; do',
            '    case "$prev" in',
            '        --key) key=$a ;;',
            '        --project) project=$a ;;',
            '        --parent) parent=$a ;;',
            '        --summary) summary=$a ;;',
            '        --description-file) dfile=$a ;;',
            '        --body-file) bfile=$a ;;',
            '        --fields) fields=$a ;;',
            '    esac',
            '    prev=$a',
            'done',
            'if [ "$1 $2 $3" = "jira workitem view" ]; then',
            '    if [ "$4" = "$TK_ACLI_FAIL_KEY" ]; then',
            '        printf \'%s\' "$TK_ACLI_FAIL_OUT"',
            '        exit ${TK_ACLI_FAIL_EXIT:-1}',
            '    fi',
            '    ans="$(jq -c --arg k "$4" \'.issues[$k] // empty\' "$TK_ACLI_STATE")"',
            '    if [ "$fields" = description ] && [ -n "${TK_ACLI_RAW_DESC+Y}" ]; then',
            '        over="$TK_ACLI_RAW_DESC"',
            '    elif [ "$fields" != description ] && [ -n "${TK_ACLI_VIEW_DESC+Y}" ]; then',
            '        over="$TK_ACLI_VIEW_DESC"',
            '    else',
            '        over=',
            '    fi',
            '    if [ -n "$over" ] && [ -n "$ans" ]; then',
            '        if [ "$over" = absent ]; then',
            '            ans="$(printf \'%s\' "$ans" | jq -c \'.fields |= del(.description)\')"',
            '        else',
            '            ans="$(printf \'%s\' "$ans" | jq -c --argjson d "$over" \'.fields.description = $d\')"',
            '        fi',
            '    fi',
            '    [ "$fields" != description ] || [ -z "${TK_ACLI_RAW_PREFIX+Y}" ] || printf \'%s\\n\' "$TK_ACLI_RAW_PREFIX"',
            '    printf \'%s\' "$ans"',
            '    exit ${TK_ACLI_VIEW_EXIT:-0}',
            'fi',
            'if [ "$1 $2 $3" = "jira workitem create" ]; then',
            '    if [ "${TK_ACLI_CREATE_EXIT:-0}" -eq 0 ] && [ -n "$dfile" ] && [ -z "${TK_ACLI_CREATE_OUT+Y}" ]; then',
            '        tmp="$(mktemp)"',
            '        jq --arg project "$project" --arg summary "$summary" --arg parent "$parent" --rawfile desc "$dfile" \'',
            '            . as $root | .next as $n | .next = ($n + 1)',
            '            | .issues["ABC-\\($n)"] = {',
            '                key: "ABC-\\($n)",',
            '                fields: {',
            '                    summary: $summary,',
            '                    description: ($desc | fromjson),',
            '                    status: { name: "In Progress", statusCategory: { key: "new" } },',
            '                    labels: [],',
            '                    parent: (if $parent == "" then null else',
            '                        { key: $parent, fields: { summary: ($root.issues[$parent].fields.summary // "") } } end),',
            '                    subtasks: [],',
            '                    issuetype: { name: "Task" },',
            '                    comment: { comments: [], total: 0, maxResults: 0, startAt: 0 }',
            '                }',
            '            }\' "$TK_ACLI_STATE" > "$tmp" && mv "$tmp" "$TK_ACLI_STATE"',
            '        rm -f "$tmp"',
            '        printf \'{"key":"ABC-%s"}\\n\' "$(jq -r \'.next - 1\' "$TK_ACLI_STATE")"',
            '    else',
            '        printf \'%s\' "${TK_ACLI_CREATE_OUT:-}"',
            '    fi',
            '    exit ${TK_ACLI_CREATE_EXIT:-0}',
            'fi',
            'if [ "$1 $2 $3" = "jira workitem edit" ]; then',
            '    if [ "${TK_ACLI_EDIT_EXIT:-0}" -eq 0 ] && [ -n "$dfile" ] && [ -n "$key" ]; then',
            '        tmp="$(mktemp)"',
            '        if [ -n "${TK_ACLI_EDIT_BARE:-}" ]; then',
            '            jq --arg k "$key" --arg summary "$summary" \'',
            '                .issues[$k].fields.description = { type: "doc", version: 1, content: [',
            '                    { type: "paragraph", content: [{ type: "text", text: "replaced, but no spec" }] }] }',
            '                | (if $summary == "" then . else .issues[$k].fields.summary = $summary end)\' "$TK_ACLI_STATE" > "$tmp"',
            '        else',
            '            jq --arg k "$key" --arg summary "$summary" --arg delta "${TK_ACLI_EDIT_DELTA:-}" --rawfile desc "$dfile" \'',
            '                .issues[$k].fields.description = ($desc | fromjson)',
            '                | (if $delta == "" then . else',
            '                    .issues[$k].fields.description.content[-1].content[0].content[0].text += $delta end)',
            '                | (if $summary == "" then . else .issues[$k].fields.summary = $summary end)\' "$TK_ACLI_STATE" > "$tmp"',
            '        fi',
            '        mv "$tmp" "$TK_ACLI_STATE"',
            '        rm -f "$tmp"',
            '    fi',
            '    exit ${TK_ACLI_EDIT_EXIT:-0}',
            'fi',
            'if [ "$1 $2 $3 $4" = "jira workitem comment create" ]; then',
            '    if [ "${TK_ACLI_COMMENT_EXIT:-0}" -eq 0 ] && [ -n "$bfile" ] && [ -z "${TK_ACLI_COMMENT_SILENT:-}" ]; then',
            '        tmp="$(mktemp)"',
            '        jq --arg k "$key" --rawfile body "$bfile" \'',
            '            .issues[$k].fields.comment.comments += [{',
            '                id: ((.issues[$k].fields.comment.comments | length) + 1 | tostring),',
            '                author: { displayName: "preserver" },',
            '                created: "2026-03-01T00:00:00.000+0000",',
            '                body: ($body | fromjson) }]',
            '            | .issues[$k].fields.comment.total = (.issues[$k].fields.comment.comments | length)\' "$TK_ACLI_STATE" > "$tmp"',
            '        mv "$tmp" "$TK_ACLI_STATE"',
            '        rm -f "$tmp"',
            '    fi',
            '    exit ${TK_ACLI_COMMENT_EXIT:-0}',
            'fi',
            'echo "fake acli: unexpected call: $*" >&2',
            'exit 99',
            '',
        ].join('\n'),
        { mode: 0o755 }
    );
};

/** A stateful fake `linear`: the state file at TK_LINEAR_STATE is a full Linear answer. `auth whoami`
 * exits TK_LINEAR_WHOAMI; an `api` call carrying `commentCreate` appends its `--variable body=@<file>`
 * as a comment (skipped when TK_LINEAR_COMMENT_EXIT is non-zero or TK_LINEAR_COMMENT_SILENT is set),
 * prints TK_LINEAR_MUTATE and exits TK_LINEAR_COMMENT_EXIT; every other `api` call prints the state,
 * or TK_LINEAR_API verbatim when set (TK_LINEAR_CURSOR once the call carries a cursor variable), and
 * exits TK_LINEAR_API_EXIT. Every api call is logged to TK_LINEAR_LOG. */
const linearStateFake = (path: string) => {
    writeFileSync(
        join(path, 'linear'),
        [
            '#!/bin/sh',
            '[ "$1" = auth ] && [ "$2" = whoami ] && exit ${TK_LINEAR_WHOAMI:-0}',
            'if [ "$1" = api ]; then',
            '    echo "$*" >> "$TK_LINEAR_LOG"',
            '[ -z "${TK_LINEAR_ERR:-}" ] || printf \'%s\\n\' "$TK_LINEAR_ERR" >&2',
            '    case "$*" in',
            '    *commentCreate*)',
            '        file=',
            '        for a in "$@"; do',
            '            case "$a" in body=@*) file="${a#body=@}" ;; esac',
            '        done',
            '        if [ "${TK_LINEAR_COMMENT_EXIT:-0}" -eq 0 ] && [ -z "${TK_LINEAR_COMMENT_SILENT:-}" ] && [ -n "$file" ]; then',
            '            tmp="$(mktemp)"',
            '            jq --rawfile b "$file" \'.data.issue.comments.nodes += [{body: $b, createdAt: "2026-04-01T00:00:00.000Z", user: {name: "poster"}, url: "https://linear.app/example/issue/ABC-1#comment-\\((.data.issue.comments.nodes | length) + 1)"}]\' "$TK_LINEAR_STATE" > "$tmp" && mv "$tmp" "$TK_LINEAR_STATE"',
            '            rm -f "$tmp"',
            '        fi',
            '        m="${TK_LINEAR_MUTATE:-}"',
            '        [ -n "$m" ] || m=\'{"data":{"commentCreate":{"success":true}}}\'',
            '        printf \'%s\' "$m"',
            '        exit ${TK_LINEAR_COMMENT_EXIT:-0}',
            '        ;;',
            "    *'issue(id: $id) { id } }'*)",
            '        if [ -n "${TK_LINEAR_LOOKUP+Y}" ]; then printf \'%s\' "$TK_LINEAR_LOOKUP"; else jq -c . "$TK_LINEAR_STATE"; fi',
            '        ;;',
            '    *"cursor="*)',
            '        if [ -n "${TK_LINEAR_CURSOR+Y}" ]; then printf \'%s\' "$TK_LINEAR_CURSOR"; else jq -c . "$TK_LINEAR_STATE"; fi',
            '        ;;',
            '    *)',
            '        if [ -n "${TK_LINEAR_API+Y}" ]; then printf \'%s\' "$TK_LINEAR_API"; else jq -c . "$TK_LINEAR_STATE"; fi',
            '        ;;',
            '    esac',
            '    exit ${TK_LINEAR_API_EXIT:-0}',
            'fi',
            'echo "fake linear: unexpected call: $*" >&2',
            'exit 99',
            '',
        ].join('\n'),
        { mode: 0o755 }
    );
};

/** A stateful fake `gh`: auth status exits TK_GH_AUTH; issue view prints the JSON state at
 * TK_GH_STATE — or TK_GH_VIEW_RAW verbatim, and after a TK_GH_VIEW_PREFIX line when that is set;
 * issue create / comment / edit record their --title and --body-file into the state, each skipped
 * when its TK_GH_*_EXIT is non-zero, TK_GH_COMMENT_SILENT drops the comment instead of recording
 * it, and TK_GH_EDIT_DELTA appends to the body the edit records. Every issue call is logged to
 * TK_GH_LOG (the auth check is not an issue call; it is never interesting). */
const ghStateFake = (path: string) => {
    writeFileSync(
        join(path, 'gh'),
        [
            '#!/bin/sh',
            'if [ "$1 $2" = "auth status" ]; then',
            '    exit ${TK_GH_AUTH:-0}',
            'fi',
            'echo "$*" >> "$TK_GH_LOG"',
            '[ -z "${TK_GH_ERR:-}" ] || printf \'%s\\n\' "$TK_GH_ERR" >&2',
            'if [ "$1 $2" = "issue view" ]; then',
            '    if [ "${TK_GH_VIEW_RAW+Y}" = Y ]; then',
            '        printf \'%s\' "$TK_GH_VIEW_RAW"',
            '        exit ${TK_GH_VIEW_EXIT:-0}',
            '    fi',
            '    [ -z "${TK_GH_VIEW_PREFIX+Y}" ] || printf \'%s\\n\' "$TK_GH_VIEW_PREFIX"',
            '    jq -c \'.\' "$TK_GH_STATE"',
            '    exit ${TK_GH_VIEW_EXIT:-0}',
            'fi',
            'prev=',
            'title=',
            'file=',
            'for a in "$@"; do',
            '    [ "$prev" = "--title" ] && title=$a',
            '    [ "$prev" = "--body-file" ] && file=$a',
            '    prev=$a',
            'done',
            'if [ "$1 $2" = "issue create" ]; then',
            '    if [ "${TK_GH_CREATE_EXIT:-0}" -eq 0 ] && [ -n "$file" ]; then',
            '        tmp="$(mktemp)"',
            '        jq --arg t "$title" --rawfile b "$file" \'.title = $t | .body = $b | .number = (.number // 7) | .url = (.url // "https://github.com/example/repo/issues/7")\' "$TK_GH_STATE" >"$tmp" && mv "$tmp" "$TK_GH_STATE"',
            '        rm -f "$tmp"',
            '    fi',
            '    printf \'%s\\n\' "${TK_GH_CREATE_OUT:-https://github.com/example/repo/issues/7}"',
            '    exit ${TK_GH_CREATE_EXIT:-0}',
            'fi',
            'if [ "$1 $2" = "issue comment" ]; then',
            '    if [ "${TK_GH_COMMENT_EXIT:-0}" -eq 0 ] && [ -z "${TK_GH_COMMENT_SILENT:-}" ] && [ -n "$file" ]; then',
            '        tmp="$(mktemp)"',
            '        jq --rawfile b "$file" \'.comments = ((.comments // []) + [{author: {login: "preserver"}, createdAt: "2026-01-01T00:00:00.000Z", body: $b, url: "\\(.url)#issuecomment-\\((.comments // []) | length + 1)"}])\' "$TK_GH_STATE" >"$tmp" && mv "$tmp" "$TK_GH_STATE"',
            '        rm -f "$tmp"',
            '    fi',
            '    exit ${TK_GH_COMMENT_EXIT:-0}',
            'fi',
            'if [ "$1 $2" = "issue edit" ]; then',
            '    if [ "${TK_GH_EDIT_EXIT:-0}" -eq 0 ] && [ -n "$file" ]; then',
            '        tmp="$(mktemp)"',
            '        jq --arg t "$title" --rawfile b "$file" --arg d "${TK_GH_EDIT_DELTA:-}" \'.body = ($b + $d) | .title = (if $t == "" then .title else $t end)\' "$TK_GH_STATE" >"$tmp" && mv "$tmp" "$TK_GH_STATE"',
            '        rm -f "$tmp"',
            '    fi',
            '    exit ${TK_GH_EDIT_EXIT:-0}',
            'fi',
            'echo "fake gh: unexpected call: $*" >&2',
            'exit 99',
            '',
        ].join('\n'),
        { mode: 0o755 }
    );
};

/** Whether the tests run as root: chmod-based unreadability checks do not bite for root. */
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
/** A temp git repo, optionally carrying the repository overlay with its tracker line. */
const gitRepo = (overlay?: string) => {
    const dir = scratch();
    const init = spawnSync('git', ['init', '-q', dir], { encoding: 'utf8' });
    expect(init.status, init.stderr).toBe(0);
    if (overlay !== undefined) {
        mkdirSync(join(dir, '.claude'));
        writeFileSync(join(dir, '.claude', 'dev-toolkit.md'), overlay);
    }
    return dir;
};

/** A one-command fake CLI: it logs its argv to TK_PROBE_LOG and exits its own variable's value. */
const probeFake = (path: string, name: string, exitVar: string) => {
    writeFileSync(
        join(path, name),
        ['#!/bin/sh', 'echo "$0 $*" >> "$TK_PROBE_LOG"', `exit "\${${exitVar}:-0}"`, ''].join('\n'),
        { mode: 0o755 }
    );
};

/** A Linear `api` answer for the happy path: parent, two children in mixed states, labels, and two
 * comments arriving out of order (the fetch must sort them oldest first). */
const LINEAR_ISSUE = JSON.stringify({
    data: {
        issue: {
            identifier: 'ENG-12',
            title: 'Notes list returns 500 when a note has no title',
            description: '## Why\n\nThe list endpoint crashes on an empty note title.',
            url: 'https://linear.app/example/issue/eng-12/notes-list-returns-500',
            branchName: 'eng-12-notes-list-returns-500',
            state: { name: 'In Progress', type: 'started' },
            team: { key: 'ENG', name: 'Engineering' },
            labels: { nodes: [{ name: 'bug' }, { name: 'web' }] },
            parent: {
                identifier: 'ENG-9',
                title: 'Notes reliability',
                description: 'Make the notes area dependable.',
            },
            children: {
                nodes: [
                    { identifier: 'ENG-13', title: 'Add a regression test', state: { type: 'backlog' } },
                    { identifier: 'ENG-10', title: 'Ship the fix', state: { type: 'completed' } },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
            },
            comments: {
                nodes: [
                    { body: 'second', createdAt: '2026-02-02T10:00:00.000Z', user: { name: 'Second' } },
                    { body: 'first', createdAt: '2026-02-01T10:00:00.000Z', user: { name: 'First' } },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
            },
        },
    },
});

/** The same issue with one more comments page behind an endCursor, for the paging tests. */
const LINEAR_MORE_PAGES = JSON.stringify({
    data: {
        issue: {
            identifier: 'ENG-12',
            title: 'Notes list returns 500 when a note has no title',
            description: '## Why\n\nThe list endpoint crashes on an empty note title.',
            url: 'https://linear.app/example/issue/eng-12/notes-list-returns-500',
            branchName: 'eng-12-notes-list-returns-500',
            state: { name: 'In Progress', type: 'started' },
            team: { key: 'ENG', name: 'Engineering' },
            labels: { nodes: [] },
            parent: null,
            children: {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
            },
            comments: {
                nodes: [{ body: 'page 1', createdAt: '2026-02-01T10:00:00.000Z', user: { name: 'First' } }],
                pageInfo: { hasNextPage: true, endCursor: 'c1' },
            },
        },
    },
});

const LINEAR_COMMENT_PAGE_2 = JSON.stringify({
    data: {
        issue: {
            comments: {
                nodes: [
                    { body: 'page 2a', createdAt: '2026-02-03T10:00:00.000Z', user: { name: 'Third' } },
                    { body: 'page 2b', createdAt: '2026-02-02T10:00:00.000Z', user: { name: 'Second' } },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
            },
        },
    },
});

const LINEAR_ENDLESS_PAGE = JSON.stringify({
    data: {
        issue: {
            comments: {
                nodes: [{ body: 'more', createdAt: '2026-03-01T10:00:00.000Z', user: { name: 'Nth' } }],
                pageInfo: { hasNextPage: true, endCursor: 'c1' },
            },
        },
    },
});

/** Page 2 answers that ride GraphQL errors beside their nodes: a partial page is never a read. */
const LINEAR_PARTIAL_COMMENT_PAGE = JSON.stringify({
    data: {
        issue: {
            comments: {
                nodes: [{ body: 'page 2', createdAt: '2026-02-02T10:00:00.000Z', user: { name: 'Second' } }],
                pageInfo: { hasNextPage: false, endCursor: null },
            },
        },
    },
    errors: [{ message: 'late' }],
});

/** An issue whose children have a second page, for the children-paging tests. */
const LINEAR_CHILDREN_PAGES = JSON.stringify({
    data: {
        issue: {
            identifier: 'ENG-12',
            title: 'Notes list returns 500 when a note has no title',
            description: '## Why\n\nThe list endpoint crashes on an empty note title.',
            url: 'https://linear.app/example/issue/eng-12/notes-list-returns-500',
            branchName: 'eng-12-notes-list-returns-500',
            state: { name: 'In Progress', type: 'started' },
            team: { key: 'ENG', name: 'Engineering' },
            labels: { nodes: [] },
            parent: null,
            children: {
                nodes: [{ identifier: 'ENG-13', title: 'Add a regression test', state: { type: 'backlog' } }],
                pageInfo: { hasNextPage: true, endCursor: 'c1' },
            },
            comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        },
    },
});

const LINEAR_PARTIAL_CHILD_PAGE = JSON.stringify({
    data: {
        issue: {
            children: {
                nodes: [{ identifier: 'ENG-14', title: 'Ship the fix', state: { type: 'completed' } }],
                pageInfo: { hasNextPage: false, endCursor: null },
            },
        },
    },
    errors: [{ message: 'late' }],
});

/** A `gh issue view --json` answer: gh returns labels and comment authors as objects. */
const ghIssue = (state: string, body = 'Steps:\n\n1. open the list') =>
    JSON.stringify({
        number: 12,
        title: 'Notes list returns 500 when a note has no title',
        body,
        state,
        url: 'https://github.com/example/repo/issues/12',
        labels: [{ name: 'bug' }, { name: 'web' }],
        comments: [
            { author: { login: 'second' }, createdAt: '2026-02-02T10:00:00.000Z', body: 'second' },
            { author: { login: 'first' }, createdAt: '2026-02-01T10:00:00.000Z', body: 'first' },
        ],
    });

/** The smallest ADF nodes the Jira converter answers for. Synthetic fixtures only. */
const adfText = (text: string, marks: Array<Record<string, unknown>> = []) => ({
    type: 'text',
    text,
    ...(marks.length > 0 ? { marks } : {}),
});
const adfParagraph = (...content: Array<Record<string, unknown>>) => ({ type: 'paragraph', content });
const adfDoc = (...content: Array<Record<string, unknown>>) => ({ type: 'doc', version: 1, content });

/** A `acli jira workitem view --json` answer for the happy path: parent, two subtasks in mixed
 * states, labels, two comments arriving out of order (the fetch must sort them oldest first), and
 * an ADF description. Field overrides land on `fields`. */
const jiraComment = (author: string, created: string, body: string) => ({
    author: { displayName: author },
    created,
    body: adfDoc(adfParagraph(adfText(body))),
});
const jiraIssue = (fields: Record<string, unknown> = {}) =>
    JSON.stringify({
        key: 'ABC-12',
        fields: {
            summary: 'Notes list returns 500 when a note has no title',
            description: adfDoc(adfParagraph(adfText('The list endpoint crashes on an empty note title.'))),
            status: { name: 'In Progress', statusCategory: { key: 'new' } },
            labels: ['bug', 'web'],
            parent: { key: 'ABC-9', fields: { summary: 'Notes reliability' } },
            subtasks: [
                {
                    key: 'ABC-13',
                    fields: { summary: 'Add a regression test', status: { statusCategory: { key: 'new' } } },
                },
                {
                    key: 'ABC-10',
                    fields: { summary: 'Ship the fix', status: { statusCategory: { key: 'done' } } },
                },
            ],
            issuetype: { name: 'Bug' },
            comment: {
                comments: [
                    jiraComment('Bob', '2026-02-02T10:00:00.000+0000', 'second'),
                    jiraComment('Ada', '2026-02-01T10:00:00.000+0000', 'first'),
                ],
                total: 2,
                maxResults: 2,
                startAt: 0,
            },
            ...fields,
        },
    });

/** The parent's own `view` answer: fetch reads its description for parent.body. */
const JIRA_PARENT = JSON.stringify({
    key: 'ABC-9',
    fields: {
        summary: 'Notes reliability',
        description: adfDoc(adfParagraph(adfText('Make the notes area dependable.'))),
        status: { name: 'Open', statusCategory: { key: 'new' } },
        labels: [],
        issuetype: { name: 'Task' },
        comment: { comments: [], total: 0, maxResults: 0, startAt: 0 },
    },
});

describe('detect.sh', () => {
    it.each([
        ['https://github.com/example/repo/issues/12', 'github'],
        ['#12', 'github'],
        ['12', 'github'],
        ['https://linear.app/example/issue/eng-12/notes-list-returns-500', 'linear'],
        ['https://linear.app/team-1/issue/ENG-12/title', 'linear'],
        ['https://linear.app/ws/issue/eng-12/slug?x=1', 'linear'],
        ['https://github.com/example/repo/issues/12#issuecomment-123', 'github'],
        ['https://github.com/example/repo/issues/12?x=1', 'github'],
        ['https://github.com/example/repo/issues/12/', 'github'],
        ['https://example.atlassian.net/browse/ABC-12', 'jira'],
        ['https://example.atlassian.net/browse/abc-12?x=1', 'jira'],
        ['https://example.atlassian.net/browse/ABC-12#y', 'jira'],
        ['https://example.atlassian.net/browse/ABC-12/', 'jira'],
    ])('routes %s to %s', (argument, tracker) => {
        const out = run(DETECT, [argument], env(bin(['sh', 'grep', 'head', 'tr'])));
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe(`TRACKER=${tracker}\n`);
    });

    it.each([
        ['empty', ''],
        ['spaces only', '   '],
        ['prose with spaces', 'the notes list is broken'],
        ['another host', 'https://gitlab.com/example/repo/-/issues/3'],
        ['a bare word', 'justwords'],
        ['a number with a tail', '12abc'],
        ['a key with a second dash', 'A-x-1'],
        ['a dash with no key', '-12'],
        ['a bare hash', '#'],
        ['a github lookalike host', 'https://github.com.evil.com/example/repo/issues/1'],
        ['a github url with a junk tail', 'https://github.com/example/repo/issues/12abc'],
        ['a linear url without an issue path', 'https://linear.app/example/team'],
        ['a linear url whose issue segment is junk', 'https://linear.app/example/issue/junk'],
        ['an atlassian browse url with junk', 'https://example.atlassian.net/browse/junk'],
        ['an atlassian browse url with a tail', 'https://example.atlassian.net/browse/ABC-12/x'],
    ])('refuses %s with exit 2', (_label, argument) => {
        const out = run(DETECT, [argument], env(bin(['sh'])));
        expect(out.status, JSON.stringify(argument)).toBe(2);
        expect(out.stderr).toContain('usage: detect.sh');
    });

    it('refuses bad usage before it looks at the argument', () => {
        for (const args of [[], ['one', 'two']]) {
            const out = run(DETECT, args, env(bin(['sh'])));
            expect(out.status, String(args.length)).toBe(2);
            expect(out.stderr).toContain('usage: detect.sh');
        }
    });
});

describe('detect.sh: bare keys, the overlay and the logged-in CLI', () => {
    /** Both tracker CLIs installed on a PATH with the overlay tools; each exits its own value. */
    const probed = (linearExit: string, acliExit: string) => {
        const dir = scratch();
        const binDir = bin(['sh', 'git', 'grep', 'head']);
        probeFake(binDir, 'linear', 'TK_PROBE_LINEAR');
        probeFake(binDir, 'acli', 'TK_PROBE_ACLI');
        const log = join(dir, 'probe.log');
        // The log exists even when the overlay decided and nothing was probed.
        writeFileSync(log, '');
        return {
            log,
            vars: env(binDir, { TK_PROBE_LOG: log, TK_PROBE_LINEAR: linearExit, TK_PROBE_ACLI: acliExit }),
        };
    };

    it.each([['ABC-12'], ['ENG-1'], ['A-9']])(
        'routes the bare key %s to linear when only linear is logged in',
        (key) => {
            const ws = probed('0', '1');
            const out = run(DETECT, [key], ws.vars, gitRepo());
            expect(out.status, out.stderr).toBe(0);
            expect(out.stdout).toBe('TRACKER=linear\n');
            expect(readFileSync(ws.log, 'utf8')).toContain('auth whoami');
        }
    );

    it('routes a bare key to linear when acli is not installed at all', () => {
        const dir = scratch();
        const binDir = bin(['sh', 'git', 'grep', 'head']);
        probeFake(binDir, 'linear', 'TK_PROBE_LINEAR');
        const log = join(dir, 'probe.log');
        const out = run(DETECT, ['ABC-12'], env(binDir, { TK_PROBE_LOG: log }), gitRepo());
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe('TRACKER=linear\n');
    });

    it('routes a bare key to jira when only acli is logged in', () => {
        const ws = probed('1', '0');
        const out = run(DETECT, ['ABC-12'], ws.vars, gitRepo());
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe('TRACKER=jira\n');
        expect(readFileSync(ws.log, 'utf8')).toContain('auth status');
    });

    it('routes a bare key to jira when linear is not installed at all', () => {
        const dir = scratch();
        const binDir = bin(['sh', 'git', 'grep', 'head']);
        probeFake(binDir, 'acli', 'TK_PROBE_ACLI');
        const log = join(dir, 'probe.log');
        const out = run(DETECT, ['ABC-12'], env(binDir, { TK_PROBE_LOG: log }), gitRepo());
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe('TRACKER=jira\n');
    });

    it.each([
        ['both logged in', '0', '0'],
        ['neither logged in', '1', '1'],
    ])('answers a bare key with exit 6 when %s — ambiguous, never a guess', (_label, linearExit, acliExit) => {
        const ws = probed(linearExit, acliExit);
        const out = run(DETECT, ['ABC-12'], ws.vars, gitRepo());
        expect(out.status, out.stdout).toBe(6);
        expect(out.stderr).toContain('ambiguous key: name the tracker');
    });

    it('answers a bare key with exit 6 when neither CLI is installed', () => {
        const out = run(DETECT, ['ABC-12'], env(bin(['sh', 'git', 'grep', 'head'])), gitRepo());
        expect(out.status, out.stdout).toBe(6);
        expect(out.stderr).toContain('ambiguous key: name the tracker');
    });

    it.each([
        ['jira', 'Issue tracker: jira\n'],
        ['linear', 'Issue tracker: linear\n'],
    ])('the overlay line "%s" decides a bare key without probing any CLI', (tracker, line) => {
        const ws = probed('0', '0');
        const out = run(DETECT, ['ABC-12'], ws.vars, gitRepo(`# dev-toolkit overlay\n\n${line}`));
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe(`TRACKER=${tracker}\n`);
        // The overlay decided: no tracker CLI was probed.
        expect(readFileSync(ws.log, 'utf8')).toBe('');
    });

    it("this repository's own overlay resolves a bare key of its own team to linear without probing any CLI", () => {
        // Spelled in two halves: no tracked file may carry a real ticket key of this repository.
        const out = run(DETECT, [`${'BE'}L-7`], env(bin(['sh', 'git', 'grep', 'head'])), ROOT);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe('TRACKER=linear\n');
    });

    it.skipIf(isRoot)('exits 5 when the overlay is present but unreadable — never "no overlay"', () => {
        const repo = gitRepo('Issue tracker: jira\n');
        chmodSync(join(repo, '.claude', 'dev-toolkit.md'), 0o000);
        const out = run(DETECT, ['ABC-12'], env(bin(['sh', 'git', 'grep', 'head'])), repo);
        expect(out.status, out.stdout).toBe(5);
        expect(out.stderr).toContain('not readable');
    });

    it('refuses an overlay naming another tracker with exit 2', () => {
        const out = run(
            DETECT,
            ['ABC-12'],
            env(bin(['sh', 'git', 'grep', 'head'])),
            gitRepo('Issue tracker: gitlab\n')
        );
        expect(out.status, out.stdout).toBe(2);
        expect(out.stderr).toContain('usage: detect.sh');
    });

    it('falls through an overlay without an Issue tracker line to the logged-in CLI', () => {
        const ws = probed('0', '1');
        const out = run(DETECT, ['ABC-12'], ws.vars, gitRepo('# dev-toolkit overlay\n\n## Heavy commands\n'));
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe('TRACKER=linear\n');
    });
});

describe('detect.sh --target', () => {
    /** All three tracker CLIs installed as recording fakes; each exits its own variable's value. */
    const targeted = (ghExit: string, linearExit: string, acliExit: string) => {
        const dir = scratch();
        const binDir = bin(['sh', 'git', 'grep', 'head']);
        probeFake(binDir, 'gh', 'TK_PROBE_GH');
        probeFake(binDir, 'linear', 'TK_PROBE_LINEAR');
        probeFake(binDir, 'acli', 'TK_PROBE_ACLI');
        const log = join(dir, 'probe.log');
        // The log exists even when the overlay decided and nothing was probed.
        writeFileSync(log, '');
        return {
            log,
            vars: env(binDir, {
                TK_PROBE_LOG: log,
                TK_PROBE_GH: ghExit,
                TK_PROBE_LINEAR: linearExit,
                TK_PROBE_ACLI: acliExit,
            }),
        };
    };

    it.each<[string, [string, string, string], string]>([
        ['github', ['0', '1', '1'], 'gh auth status'],
        ['linear', ['1', '0', '1'], 'whoami'],
        ['jira', ['1', '1', '0'], 'acli jira auth status'],
    ])('the one logged-in CLI of three decides: %s', (tracker, [ghExit, linearExit, acliExit], probe) => {
        const ws = targeted(ghExit, linearExit, acliExit);
        const out = run(DETECT, ['--target'], ws.vars, gitRepo());
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe(`TRACKER=${tracker}\n`);
        // Counting the logged-in CLIs means probing each one; the winner's probe ran.
        expect(readFileSync(ws.log, 'utf8'), tracker).toContain(probe);
    });

    it.each([
        ['gh and linear logged in', '0', '0', '1'],
        ['all three logged in', '0', '0', '0'],
        ['none logged in', '1', '1', '1'],
    ])('answers with exit 6 when %s — ambiguous, never a guess', (_label, ghExit, linearExit, acliExit) => {
        const ws = targeted(ghExit, linearExit, acliExit);
        const out = run(DETECT, ['--target'], ws.vars, gitRepo());
        expect(out.status, out.stdout).toBe(6);
        expect(out.stderr).toContain('ambiguous target: name the tracker');
    });

    it.each([
        ['github', 'Issue tracker: github\n'],
        ['linear', 'Issue tracker: linear\n'],
        ['jira', 'Issue tracker: jira\n'],
    ])('the overlay line "%s" decides the target without probing any CLI', (tracker, line) => {
        const ws = targeted('0', '0', '0');
        const out = run(DETECT, ['--target'], ws.vars, gitRepo(`# dev-toolkit overlay\n\n${line}`));
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe(`TRACKER=${tracker}\n`);
        // The overlay decided: no tracker CLI was probed.
        expect(readFileSync(ws.log, 'utf8')).toBe('');
    });

    it('refuses an overlay naming another tracker with exit 2', () => {
        const ws = targeted('0', '0', '0');
        const out = run(DETECT, ['--target'], ws.vars, gitRepo('Issue tracker: gitlab\n'));
        expect(out.status, out.stdout).toBe(2);
        expect(out.stderr).toContain('usage: detect.sh');
    });

    it.skipIf(isRoot)('exits 5 when the overlay is present but unreadable — never "no overlay"', () => {
        const repo = gitRepo('Issue tracker: github\n');
        chmodSync(join(repo, '.claude', 'dev-toolkit.md'), 0o000);
        const out = run(DETECT, ['--target'], env(bin(['sh', 'git', 'grep', 'head'])), repo);
        expect(out.status, out.stdout).toBe(5);
        expect(out.stderr).toContain('not readable');
    });

    it('refuses extra arguments with exit 2', () => {
        const out = run(DETECT, ['--target', 'ABC-1'], env(bin(['sh'])), gitRepo());
        expect(out.status, out.stdout).toBe(2);
        expect(out.stderr).toContain('usage: detect.sh');
    });

    it('falls through an overlay without an Issue tracker line to the logged-in CLI', () => {
        const ws = targeted('0', '1', '1');
        const out = run(DETECT, ['--target'], ws.vars, gitRepo('# dev-toolkit overlay\n\n## Heavy commands\n'));
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe('TRACKER=github\n');
    });
});

describe('linear fetch.sh', () => {
    const FETCH = join(TRACKERS, 'linear', 'fetch.sh');
    const workspace = (api: string, vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(['sh', 'grep', 'head', 'tr', 'sed', 'jq', 'rm']);
        linearFake(binDir);
        const log = join(dir, 'linear.log');
        const out = join(dir, 'out');
        mkdirSync(out);
        return {
            log,
            out,
            vars: env(binDir, { TK_LINEAR_API: api, TK_LINEAR_LOG: log, ...vars }),
        };
    };
    const tokens = (stdout: string) =>
        Object.fromEntries(
            stdout
                .split('\n')
                .filter((line) => line.includes('='))
                .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
        );

    it.each([
        ['a key-like workspace slug', 'https://linear.app/team-1/issue/ENG-12/title'],
        ['a query instead of a slug', 'https://linear.app/team-1/issue/eng-12?x=1'],
        ['no slug at all', 'https://linear.app/issue/ENG-12'],
    ])('fetches the key after /issue/, never %s', (_label, url) => {
        const ws = workspace(LINEAR_ISSUE);
        const out = run(FETCH, [url, ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ REF: 'ENG-12', N: 'eng-12', TEAM: 'ENG' });
        const calls = readFileSync(ws.log, 'utf8').split('\n').filter(Boolean);
        expect(calls[0]).toContain('id=ENG-12');
        expect(calls[0]).not.toContain('team-1');
    });

    it('prints every token and writes the normalized JSON shape', () => {
        const ws = workspace(LINEAR_ISSUE);
        const out = run(FETCH, ['ENG-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toEqual({
            REF: 'ENG-12',
            N: 'eng-12',
            STATE: 'open',
            RAW_STATE: 'started',
            TEAM: 'ENG',
            TRACKER: 'linear',
            FILE: `${ws.out}/issue-eng-12.json`,
            SPEC: 'no',
        });
        const issue = JSON.parse(readFileSync(join(ws.out, 'issue-eng-12.json'), 'utf8'));
        expect(Object.keys(issue)).toEqual([
            'ref',
            'title',
            'body',
            'state',
            'rawState',
            'labels',
            'parent',
            'children',
            'comments',
            'url',
            'extra',
        ]);
        expect(issue.ref).toBe('ENG-12');
        expect(issue.state).toBe('open');
        expect(issue.rawState).toBe('started');
        expect(issue.labels).toEqual(['bug', 'web']);
        expect(issue.parent).toEqual({
            ref: 'ENG-9',
            title: 'Notes reliability',
            body: 'Make the notes area dependable.',
        });
        expect(issue.children).toEqual([
            { ref: 'ENG-13', title: 'Add a regression test', state: 'open' },
            { ref: 'ENG-10', title: 'Ship the fix', state: 'closed' },
        ]);
        // Oldest first, whatever order the tracker answered.
        expect(issue.comments.map((comment: { body: string }) => comment.body)).toEqual(['first', 'second']);
        expect(issue.comments[0]).toEqual({
            author: 'First',
            createdAt: '2026-02-01T10:00:00.000Z',
            body: 'first',
            url: '',
        });
        expect(issue.url).toBe('https://linear.app/example/issue/eng-12/notes-list-returns-500');
        expect(issue.extra).toEqual({ team: 'ENG', branchName: 'eng-12-notes-list-returns-500' });
    });

    it('routes a key carried by a linear.app URL and takes its SPEC verdict from the body', () => {
        const base = JSON.parse(LINEAR_ISSUE) as { data: { issue: { description: string } } };
        base.data.issue.description = `\n\n${MARKER}\n\n## Why\n\n...`;
        const ws = workspace(JSON.stringify(base));
        const out = run(FETCH, ['https://linear.app/example/issue/eng-12/notes-list-returns-500', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ REF: 'ENG-12', SPEC: 'yes' });
    });

    it('lands every comment when the answer spans more than one page', () => {
        const ws = workspace(LINEAR_MORE_PAGES, { TK_LINEAR_CURSOR: LINEAR_COMMENT_PAGE_2 });
        const out = run(FETCH, ['ENG-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        const issue = JSON.parse(readFileSync(join(ws.out, 'issue-eng-12.json'), 'utf8'));
        expect(issue.comments.map((comment: { body: string }) => comment.body)).toEqual([
            'page 1',
            'page 2b',
            'page 2a',
        ]);
        const calls = readFileSync(ws.log, 'utf8').split('\n').filter(Boolean);
        expect(calls).toHaveLength(2);
        expect(calls[1]).toContain('cursor=c1');
    });

    it('exits 5 on an answer that never stops paging — never a silent truncation', () => {
        const ws = workspace(LINEAR_MORE_PAGES, { TK_LINEAR_CURSOR: LINEAR_ENDLESS_PAGE });
        const out = run(FETCH, ['ENG-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(5);
        expect(out.stderr).toContain('more than 20 pages');
        expect(existsSync(join(ws.out, 'issue-eng-12.json'))).toBe(false);
    });

    it.each([
        ['comments', LINEAR_MORE_PAGES, LINEAR_PARTIAL_COMMENT_PAGE],
        ['children', LINEAR_CHILDREN_PAGES, LINEAR_PARTIAL_CHILD_PAGE],
    ])('exits 5 when a %s page rides GraphQL errors beside its nodes', (_field, page1, partial) => {
        const ws = workspace(page1, { TK_LINEAR_CURSOR: partial });
        const out = run(FETCH, ['ENG-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(5);
        expect(out.stderr).toContain(`GraphQL errors in a ${_field} page`);
        expect(existsSync(join(ws.out, 'issue-eng-12.json'))).toBe(false);
    });

    it.each([
        ['an errors answer naming the issue', '{"errors":[{"message":"Issue not found"}]}', '0'],
        ['a failed call naming the issue on stderr', '', '1'],
    ])('answers %s as not found, exit 3', (_label, api, apiExit) => {
        const ws = workspace(api, {
            TK_LINEAR_API_EXIT: apiExit,
            ...(apiExit === '1' ? { TK_LINEAR_ERR: 'linear: could not find it' } : {}),
        });
        const out = run(FETCH, ['ENG-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(3);
        expect(out.stderr).toContain('not found');
    });

    it.each([
        ['garbage text', 'linear: not json', '0'],
        ['a GraphQL errors answer', '{"errors":[{"message":"boom"}]}', '0'],
        ['errors riding beside the issue', `${LINEAR_ISSUE.slice(0, -1)},"errors":[{"message":"late"}]}`, '0'],
        ['a non-zero exit without a not-found text', 'linear: connection refused', '1'],
        ['a bare null', 'null', '0'],
        ['an explicit null issue', '{"data":{"issue":null}}', '0'],
        ['data without an issue key', '{"data":{}}', '0'],
        [
            'an answer lacking the state',
            '{"data":{"issue":{"identifier":"ENG-1","title":"t","url":"u","team":{"key":"E"},"labels":{"nodes":[]},"children":{"nodes":[]},"comments":{"nodes":[]}}}}',
            '0',
        ],
        [
            'an answer lacking the team',
            '{"data":{"issue":{"identifier":"ENG-1","title":"t","url":"u","state":{"type":"started"},"labels":{"nodes":[]},"children":{"nodes":[]},"comments":{"nodes":[]}}}}',
            '0',
        ],
        [
            'an answer lacking the url',
            '{"data":{"issue":{"identifier":"ENG-1","title":"t","state":{"type":"started"},"team":{"key":"E"},"labels":{"nodes":[]},"children":{"nodes":[]},"comments":{"nodes":[]}}}}',
            '0',
        ],
    ])('treats %s as an unreadable answer, exit 5', (_label, api, apiExit) => {
        const ws = workspace(api, { TK_LINEAR_API_EXIT: apiExit });
        const out = run(FETCH, ['ENG-12', ws.out], ws.vars);
        expect(out.status, `${_label}: ${out.stderr}`).toBe(5);
        expect(existsSync(join(ws.out, 'issue-eng-12.json')), _label).toBe(false);
    });

    it('exits 4 when linear is missing or not logged in', () => {
        const dir = scratch();
        const outDir = join(dir, 'out');
        mkdirSync(outDir);
        const withoutLinear = bin(['sh', 'grep', 'head', 'tr', 'sed', 'jq']);
        const out = run(FETCH, ['ENG-12', outDir], env(withoutLinear));
        expect(out.status, out.stderr).toBe(4);
        expect(out.stderr).toContain('linear not on PATH');

        const loggedOut = workspace(LINEAR_ISSUE, { TK_LINEAR_WHOAMI: '1' });
        const whoami = run(FETCH, ['ENG-12', loggedOut.out], loggedOut.vars);
        expect(whoami.status, whoami.stderr).toBe(4);
        expect(whoami.stderr).toContain('linear auth login');
    });

    it('refuses bad usage with exit 2 before any tool check', () => {
        // No linear and no jq on this PATH: every refusal below must come from the usage checks.
        const path = bin(['sh', 'grep', 'head', 'tr']);
        const missing = join(scratch(), 'not-a-dir');
        for (const [label, args] of [
            ['no arguments', []],
            ['one argument', ['ENG-12']],
            ['a missing out-dir', ['ENG-12', missing]],
            ['an argument without a key', ['justwords', join(scratch(), 'out')]],
            ['a linear url without an issue path', ['https://linear.app/example/team', join(scratch(), 'out')]],
            [
                'a linear url whose issue segment is junk',
                ['https://linear.app/example/issue/junk', join(scratch(), 'out')],
            ],
        ] as Array<[string, string[]]>) {
            const out = run(FETCH, args, env(path));
            expect(out.status, `${label}: ${out.stderr}`).toBe(2);
            expect(out.stderr).toContain('usage: fetch.sh');
        }
    });
});

describe('github fetch.sh', () => {
    const FETCH = join(TRACKERS, 'github', 'fetch.sh');
    const workspace = (view: string, vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(['sh', 'grep', 'head', 'sed', 'jq', 'rm']);
        ghFake(binDir);
        const log = join(dir, 'gh.log');
        const out = join(dir, 'out');
        mkdirSync(out);
        return { log, out, vars: env(binDir, { TK_GH_VIEW: view, TK_GH_LOG: log, ...vars }) };
    };
    const tokens = (stdout: string) =>
        Object.fromEntries(
            stdout
                .split('\n')
                .filter((line) => line.includes('='))
                .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
        );

    it('prints every token and writes the normalized JSON shape', () => {
        const ws = workspace(ghIssue('OPEN'));
        const out = run(FETCH, ['12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toEqual({
            REF: '#12',
            N: '12',
            STATE: 'open',
            RAW_STATE: 'OPEN',
            TRACKER: 'github',
            FILE: `${ws.out}/issue-12.json`,
            SPEC: 'no',
        });
        const issue = JSON.parse(readFileSync(join(ws.out, 'issue-12.json'), 'utf8'));
        expect(Object.keys(issue)).toEqual([
            'ref',
            'title',
            'body',
            'state',
            'rawState',
            'labels',
            'parent',
            'children',
            'comments',
            'url',
            'extra',
        ]);
        expect(issue.ref).toBe('#12');
        expect(issue.state).toBe('open');
        expect(issue.rawState).toBe('OPEN');
        expect(issue.labels).toEqual(['bug', 'web']);
        expect(issue.parent).toBeNull();
        expect(issue.children).toEqual([]);
        // Oldest first, and the author flattened to the login.
        expect(issue.comments).toEqual([
            { author: 'first', createdAt: '2026-02-01T10:00:00.000Z', body: 'first', url: '' },
            { author: 'second', createdAt: '2026-02-02T10:00:00.000Z', body: 'second', url: '' },
        ]);
        expect(issue.url).toBe('https://github.com/example/repo/issues/12');
        expect(issue.extra).toEqual({});
    });

    it('reports a closed issue as STATE=closed with RAW_STATE=CLOSED', () => {
        const ws = workspace(ghIssue('CLOSED'));
        const out = run(FETCH, ['#12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ STATE: 'closed', RAW_STATE: 'CLOSED' });
    });

    it('takes its SPEC verdict from the body the same way every backend does', () => {
        const ws = workspace(ghIssue('OPEN', `\n\n${MARKER}\n\n## Why\n\n...`));
        const out = run(FETCH, ['https://github.com/example/repo/issues/12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ REF: '#12', SPEC: 'yes' });
    });

    it.each([
        ['a fragment', 'https://github.com/example/repo/issues/12#issuecomment-123'],
        ['a query', 'https://github.com/example/repo/issues/12?x=1'],
        ['a trailing slash', 'https://github.com/example/repo/issues/12/'],
    ])('takes the number from a github url carrying %s', (_label, url) => {
        const ws = workspace(ghIssue('OPEN'));
        const out = run(FETCH, [url, ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ REF: '#12', N: '12' });
    });

    it('hands a github url to gh verbatim, so gh reads the repo the url names', () => {
        const ws = workspace(ghIssue('OPEN'));
        const out = run(FETCH, ['https://github.com/other/repo/issues/12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(readFileSync(ws.log, 'utf8')).toContain('issue view https://github.com/other/repo/issues/12');
        // The URL decides the record; fetch never narrows it with -R.
        expect(readFileSync(ws.log, 'utf8')).not.toContain('-R');
    });

    it('answers a confirmed missing issue with exit 3', () => {
        const ws = workspace('', {
            TK_GH_VIEW_EXIT: '1',
            TK_GH_ERR: 'gh: Could not resolve to an Issue with the number 99.',
        });
        const out = run(FETCH, ['99', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(3);
        expect(out.stderr).toContain('not found');
    });

    it.each([
        ['a failed call', 'gh: authentication required', '1'],
        ['garbage text', 'gh: not json at all', '0'],
        ['an empty answer', '', '0'],
        ['a bare null', 'null', '0'],
    ])('treats %s as an unreadable answer, exit 5', (_label, view, viewExit) => {
        const ws = workspace(view, { TK_GH_VIEW_EXIT: viewExit });
        const out = run(FETCH, ['12', ws.out], ws.vars);
        expect(out.status, `${_label}: ${out.stderr}`).toBe(5);
        expect(existsSync(join(ws.out, 'issue-12.json')), _label).toBe(false);
    });

    it('exits 4 when gh is missing or not logged in', () => {
        const dir = scratch();
        const outDir = join(dir, 'out');
        mkdirSync(outDir);
        const withoutGh = bin(['sh', 'jq']);
        const out = run(FETCH, ['12', outDir], env(withoutGh));
        expect(out.status, out.stderr).toBe(4);
        expect(out.stderr).toContain('gh not on PATH');

        const loggedOut = workspace(ghIssue('OPEN'), { TK_GH_AUTH: '1' });
        const auth = run(FETCH, ['12', loggedOut.out], loggedOut.vars);
        expect(auth.status, auth.stderr).toBe(4);
        expect(auth.stderr).toContain('not logged in');
    });

    it('refuses bad usage with exit 2 before any tool check', () => {
        // No gh and no jq on this PATH: every refusal below must come from the usage checks.
        const path = bin(['sh']);
        const missing = join(scratch(), 'not-a-dir');
        for (const [label, args] of [
            ['no arguments', []],
            ['one argument', ['12']],
            ['a missing out-dir', ['12', missing]],
            ['another tracker’s key', ['ABC-12', join(scratch(), 'out')]],
            ['a url with a junk tail', ['https://github.com/example/repo/issues/12abc', join(scratch(), 'out')]],
            ['a url with a mid-segment tail', ['https://github.com/example/repo/issues/12/x', join(scratch(), 'out')]],
        ] as Array<[string, string[]]>) {
            const out = run(FETCH, args, env(path));
            expect(out.status, `${label}: ${out.stderr}`).toBe(2);
            expect(out.stderr).toContain('usage: fetch.sh');
        }
    });
});

describe('jira adf.mjs', () => {
    const ADF = join(TRACKERS, 'jira', 'adf.mjs');
    const adf = (mode: string, doc: unknown) =>
        spawnSync(process.execPath, [ADF, mode], { input: JSON.stringify(doc), encoding: 'utf8' });

    it('renders the sampled nodes to markdown-ish text', () => {
        const doc = adfDoc(
            { type: 'heading', attrs: { level: 2 }, content: [adfText('Why')] },
            {
                type: 'paragraph',
                content: [
                    adfText('The list endpoint crashes; see '),
                    adfText('the report', [{ type: 'link', attrs: { href: 'https://example.test/report' } }]),
                    adfText(' from '),
                    { type: 'mention', attrs: { id: 'acc-1', text: '@Ada' } },
                    adfText('.'),
                ],
            },
            {
                type: 'paragraph',
                content: [
                    { type: 'inlineCard', attrs: { url: 'https://example.test/issue/99' } },
                    adfText(' filed by '),
                    { type: 'mention', attrs: { id: 'acc-2', text: 'Ada' } },
                    adfText(' '),
                    { type: 'emoji', attrs: { id: 'e1', shortName: ':grinning:', text: '😀' } },
                    adfText(' '),
                    { type: 'emoji', attrs: { id: 'e2', shortName: ':tada:' } },
                    adfText(' on '),
                    { type: 'date', attrs: { timestamp: '1735689600000' } },
                    adfText(' '),
                    { type: 'status', attrs: { text: 'In Progress', color: 'blue' } },
                    adfText(' '),
                    { type: 'media', attrs: { id: 'm1', collection: 'c', type: 'file' } },
                ],
            },
            {
                // One numeric row beside the real string shape, and an unparsable value that
                // renders raw rather than vanishing.
                type: 'paragraph',
                content: [
                    { type: 'date', attrs: { timestamp: 1735689600000 } },
                    adfText(' '),
                    { type: 'date', attrs: { timestamp: 'sometime soon' } },
                ],
            },
            {
                type: 'bulletList',
                content: [
                    { type: 'listItem', content: [adfParagraph(adfText('open the list'))] },
                    { type: 'listItem', content: [adfParagraph(adfText('add a note'))] },
                ],
            },
            {
                type: 'orderedList',
                content: [
                    { type: 'listItem', content: [adfParagraph(adfText('reproduce'))] },
                    { type: 'listItem', content: [adfParagraph(adfText('close'))] },
                ],
            },
            { type: 'codeBlock', content: [adfText('GET /notes\n500')] },
            { type: 'paragraph', content: [adfText('line one'), { type: 'hardBreak' }, adfText('line two')] },
            { type: 'panel', content: [adfParagraph(adfText('kept text'))] },
            { type: 'blockCard', attrs: { url: 'https://example.test/board' } },
            { type: 'embedCard', attrs: { url: 'https://example.test/frame' } },
            {
                type: 'mediaSingle',
                attrs: { layout: 'center' },
                content: [{ type: 'media', attrs: { id: 'm2', collection: 'c', type: 'file' } }],
            }
        );
        const out = adf('text', doc);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe(
            '## Why\n' +
                '\n' +
                'The list endpoint crashes; see [the report](https://example.test/report) from @Ada.\n' +
                '\n' +
                'https://example.test/issue/99 filed by @Ada 😀 :tada: on 2025-01-01T00:00:00.000Z In Progress [attachment]\n' +
                '\n' +
                '2025-01-01T00:00:00.000Z sometime soon\n' +
                '\n' +
                '- open the list\n- add a note\n' +
                '\n' +
                '1. reproduce\n2. close\n' +
                '\n' +
                '```\nGET /notes\n500\n```\n' +
                '\n' +
                'line one\nline two\n' +
                '\n' +
                'kept text\n' +
                '\n' +
                'https://example.test/board\n' +
                '\n' +
                'https://example.test/frame\n' +
                '\n' +
                '[attachment]'
        );
    });

    it('answers a null document with an empty text', () => {
        const out = adf('text', null);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe('');
    });

    it('prints the spec code text and exits 0 only for the titled expand holding one code block', () => {
        const codeText = `${MARKER}\n\n## Requirements\n\nThe endpoint rejects an empty note title.`;
        const expand = (title: string, blocks: number, firstLine = codeText) => ({
            type: 'expand',
            attrs: { title },
            content: Array.from(
                { length: blocks },
                () => ({ type: 'codeBlock', content: [adfText(firstLine)] }) as Record<string, unknown>
            ),
        });
        const good = adfDoc(adfParagraph(adfText('Context.')), expand('Spec (plan-issue v1)', 1));
        const yes = adf('spec', good);
        expect(yes.status, yes.stderr).toBe(0);
        expect(yes.stdout).toBe(codeText);
        expect(adf('spec', adfDoc(expand('Spec (plan-issue v1)', 2))).status).toBe(1);
        expect(adf('spec', adfDoc(expand('Spec (other)', 1))).status).toBe(1);
        expect(adf('spec', adfDoc(expand('Spec (plan-issue v1)', 1, 'not the marker'))).status).toBe(1);
        expect(adf('spec', adfDoc(adfParagraph(adfText('no expand')))).status).toBe(1);
    });

    it('exits 2 on malformed JSON', () => {
        const out = spawnSync(process.execPath, [ADF, 'text'], { input: 'not json', encoding: 'utf8' });
        expect(out.status).toBe(2);
    });
});

describe('jira adf.mjs build', () => {
    const ADF = join(TRACKERS, 'jira', 'adf.mjs');
    const build = (text: string) => {
        const file = join(scratch(), 'spec.md');
        writeFileSync(file, text);
        return spawnSync(process.execPath, [ADF, 'build', file], { encoding: 'utf8' });
    };

    it('wraps the marker, the Why paragraphs and the file bytes into one expand', () => {
        const spec = [
            MARKER,
            '## Why',
            '',
            'First paragraph',
            'over two lines.',
            '',
            'Second paragraph.',
            '',
            '## What Changes',
            '',
            '- later',
            '',
        ].join('\n');
        const out = build(spec);
        expect(out.status, out.stderr).toBe(0);
        expect(JSON.parse(out.stdout)).toEqual({
            type: 'doc',
            version: 1,
            content: [
                { type: 'paragraph', content: [{ type: 'text', text: MARKER }] },
                { type: 'paragraph', content: [{ type: 'text', text: 'First paragraph\nover two lines.' }] },
                { type: 'paragraph', content: [{ type: 'text', text: 'Second paragraph.' }] },
                {
                    type: 'expand',
                    attrs: { title: 'Spec (plan-issue v1)' },
                    content: [
                        {
                            type: 'codeBlock',
                            attrs: { language: 'markdown' },
                            content: [{ type: 'text', text: spec }],
                        },
                    ],
                },
            ],
        });
    });

    it.each([
        ['no ## Why section', `${MARKER}\n## What Changes\n\n- stuff\n`],
        ['an empty ## Why section', `${MARKER}\n## Why\n\n## What Changes\n\n- stuff\n`],
    ])('carries no summary paragraphs for %s', (_label, spec) => {
        const out = build(spec);
        expect(out.status, out.stderr).toBe(0);
        const doc = JSON.parse(out.stdout) as { content: Array<Record<string, unknown>> };
        expect(doc.content).toHaveLength(2);
        expect(doc.content[0]).toEqual({ type: 'paragraph', content: [{ type: 'text', text: MARKER }] });
        expect(doc.content[1]?.type).toBe('expand');
    });

    it('exits 2 on bad usage — a missing or unreadable file', () => {
        const usage = spawnSync(process.execPath, [ADF, 'build'], { encoding: 'utf8' });
        expect(usage.status).toBe(2);
        const gone = spawnSync(process.execPath, [ADF, 'build', join(scratch(), 'gone.md')], { encoding: 'utf8' });
        expect(gone.status).toBe(2);
    });
});

describe('jira fetch.sh', () => {
    const FETCH = join(TRACKERS, 'jira', 'fetch.sh');
    const workspace = (views: Record<string, string>, vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(['sh', 'grep', 'head', 'sed', 'tr', 'rm', 'jq', 'node']);
        acliFake(binDir);
        const log = join(dir, 'acli.log');
        const out = join(dir, 'out');
        mkdirSync(out);
        const envVars: Record<string, string> = { TK_ACLI_SITE: 'example.atlassian.net', TK_ACLI_LOG: log };
        for (const [key, answer] of Object.entries(views)) {
            envVars[`TK_ACLI_VIEW_${key.replaceAll('-', '_')}`] = answer;
        }
        return { log, out, vars: env(binDir, { ...envVars, ...vars }) };
    };
    const tokens = (stdout: string) =>
        Object.fromEntries(
            stdout
                .split('\n')
                .filter((line) => line.includes('='))
                .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
        );
    const views = (log: string) =>
        readFileSync(log, 'utf8')
            .split('\n')
            .filter((line) => line.includes(' workitem view '));

    it('prints every token and writes the normalized JSON shape', () => {
        const ws = workspace({ 'ABC-12': jiraIssue(), 'ABC-9': JIRA_PARENT });
        const out = run(FETCH, ['ABC-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toEqual({
            REF: 'ABC-12',
            N: 'abc-12',
            STATE: 'open',
            RAW_STATE: 'In Progress',
            TRACKER: 'jira',
            FILE: `${ws.out}/issue-abc-12.json`,
            SPEC: 'no',
        });
        const issue = JSON.parse(readFileSync(join(ws.out, 'issue-abc-12.json'), 'utf8'));
        expect(Object.keys(issue)).toEqual([
            'ref',
            'title',
            'body',
            'state',
            'rawState',
            'labels',
            'parent',
            'children',
            'comments',
            'url',
            'extra',
        ]);
        expect(issue.ref).toBe('ABC-12');
        expect(issue.state).toBe('open');
        expect(issue.rawState).toBe('In Progress');
        expect(issue.body).toBe('The list endpoint crashes on an empty note title.');
        expect(issue.labels).toEqual(['bug', 'web']);
        expect(issue.parent).toEqual({
            ref: 'ABC-9',
            title: 'Notes reliability',
            body: 'Make the notes area dependable.',
        });
        expect(issue.children).toEqual([
            { ref: 'ABC-13', title: 'Add a regression test', state: 'open' },
            { ref: 'ABC-10', title: 'Ship the fix', state: 'closed' },
        ]);
        // Oldest first, whatever order the tracker answered.
        expect(issue.comments).toEqual([
            { author: 'Ada', createdAt: '2026-02-01T10:00:00.000+0000', body: 'first', url: '' },
            { author: 'Bob', createdAt: '2026-02-02T10:00:00.000+0000', body: 'second', url: '' },
        ]);
        expect(issue.url).toBe('https://example.atlassian.net/browse/ABC-12');
        expect(issue.extra).toEqual({ type: 'Bug' });
        // The parent arrived from a second view of its key.
        expect(views(ws.log)).toHaveLength(2);
        expect(views(ws.log)[1]).toContain('view ABC-9');
    });

    it('routes a key carried by an atlassian url, uppercased like a bare key', () => {
        const ws = workspace({ 'ABC-12': jiraIssue({ parent: null, subtasks: [] }) });
        const out = run(FETCH, ['https://example.atlassian.net/browse/abc-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ REF: 'ABC-12', N: 'abc-12' });
        expect(views(ws.log)).toHaveLength(1);
    });

    it('fetches an atlassian url without a scheme, reading its host all the same', () => {
        const ws = workspace({ 'ABC-12': jiraIssue({ parent: null, subtasks: [] }) });
        const out = run(FETCH, ['example.atlassian.net/browse/ABC-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ REF: 'ABC-12' });
    });

    it('refuses an atlassian url naming another site than the logged-in one, exit 4', () => {
        const ws = workspace(
            { 'ABC-12': jiraIssue({ parent: null, subtasks: [] }) },
            { TK_ACLI_SITE: 'alpha.atlassian.net' }
        );
        const out = run(FETCH, ['https://beta.atlassian.net/browse/ABC-12', ws.out], ws.vars);
        expect(out.status, out.stdout).toBe(4);
        expect(out.stderr).toContain(
            'logged in to alpha.atlassian.net, the issue is on beta.atlassian.net: run acli jira auth login for that site'
        );
        // Nothing was fetched: the view would have answered with the wrong site's record.
        expect(readFileSync(ws.log, 'utf8')).not.toContain('workitem view');
    });

    it('reports a done status category as STATE=closed', () => {
        const ws = workspace({
            'ABC-12': jiraIssue({
                status: { name: 'Done', statusCategory: { key: 'done' } },
                parent: null,
                subtasks: [],
            }),
        });
        const out = run(FETCH, ['ABC-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ STATE: 'closed', RAW_STATE: 'Done' });
    });

    it('converts the sampled ADF nodes into the body text', () => {
        const description = adfDoc(
            { type: 'heading', attrs: { level: 2 }, content: [adfText('Why')] },
            {
                type: 'paragraph',
                content: [
                    adfText('The list endpoint crashes; see '),
                    adfText('the report', [{ type: 'link', attrs: { href: 'https://example.test/report' } }]),
                    adfText(' from '),
                    { type: 'mention', attrs: { id: 'acc-1', text: '@Ada' } },
                    adfText('.'),
                ],
            },
            {
                type: 'paragraph',
                content: [
                    { type: 'inlineCard', attrs: { url: 'https://example.test/issue/99' } },
                    adfText(' filed by '),
                    { type: 'mention', attrs: { id: 'acc-2', text: 'Ada' } },
                    adfText(' '),
                    { type: 'emoji', attrs: { id: 'e1', shortName: ':grinning:', text: '😀' } },
                    adfText(' '),
                    { type: 'emoji', attrs: { id: 'e2', shortName: ':tada:' } },
                    adfText(' on '),
                    { type: 'date', attrs: { timestamp: '1735689600000' } },
                    adfText(' '),
                    { type: 'status', attrs: { text: 'In Progress', color: 'blue' } },
                    adfText(' '),
                    { type: 'media', attrs: { id: 'm1', collection: 'c', type: 'file' } },
                ],
            },
            { type: 'bulletList', content: [{ type: 'listItem', content: [adfParagraph(adfText('open the list'))] }] },
            { type: 'orderedList', content: [{ type: 'listItem', content: [adfParagraph(adfText('reproduce'))] }] },
            { type: 'codeBlock', content: [adfText('GET /notes\n500')] },
            { type: 'paragraph', content: [adfText('line one'), { type: 'hardBreak' }, adfText('line two')] },
            { type: 'panel', content: [adfParagraph(adfText('kept text'))] }
        );
        const ws = workspace({
            'ABC-12': jiraIssue({
                description,
                parent: null,
                subtasks: [],
                comment: {
                    comments: [
                        {
                            author: { displayName: 'Bob' },
                            created: '2026-02-03T10:00:00.000+0000',
                            body: adfDoc(
                                { type: 'blockCard', attrs: { url: 'https://example.test/board' } },
                                { type: 'embedCard', attrs: { url: 'https://example.test/frame' } },
                                {
                                    type: 'mediaSingle',
                                    attrs: { layout: 'center' },
                                    content: [{ type: 'media', attrs: { id: 'm2', type: 'file' } }],
                                }
                            ),
                        },
                    ],
                    total: 1,
                    maxResults: 1,
                    startAt: 0,
                },
            }),
        });
        const out = run(FETCH, ['ABC-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        const issue = JSON.parse(readFileSync(join(ws.out, 'issue-abc-12.json'), 'utf8'));
        expect(issue.body).toBe(
            '## Why\n' +
                '\n' +
                'The list endpoint crashes; see [the report](https://example.test/report) from @Ada.\n' +
                '\n' +
                'https://example.test/issue/99 filed by @Ada 😀 :tada: on 2025-01-01T00:00:00.000Z In Progress [attachment]\n' +
                '\n' +
                '- open the list\n' +
                '\n' +
                '1. reproduce\n' +
                '\n' +
                '```\nGET /notes\n500\n```\n' +
                '\n' +
                'line one\nline two\n' +
                '\n' +
                'kept text'
        );
        // Content held in a node's attrs survives into a comment body too.
        expect(issue.comments).toEqual([
            {
                author: 'Bob',
                createdAt: '2026-02-03T10:00:00.000+0000',
                body: 'https://example.test/board\n\nhttps://example.test/frame\n\n[attachment]',
                url: '',
            },
        ]);
    });

    it('takes SPEC=yes from the titled expand and reads the body from its code block byte for byte', () => {
        const codeText = `${MARKER}\n\n## Requirements\n\nThe endpoint rejects an empty note title.`;
        const description = adfDoc(adfParagraph(adfText('Some context before the spec.')), {
            type: 'expand',
            attrs: { title: 'Spec (plan-issue v1)' },
            content: [{ type: 'codeBlock', content: [adfText(codeText)] }],
        });
        const ws = workspace({
            'ABC-12': jiraIssue({ description, parent: null, subtasks: [], comment: { comments: [], total: 0 } }),
        });
        const out = run(FETCH, ['ABC-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ SPEC: 'yes' });
        const issue = JSON.parse(readFileSync(join(ws.out, 'issue-abc-12.json'), 'utf8'));
        expect(issue.body).toBe(codeText);
    });

    it.each([
        [
            'an expand with two code blocks',
            {
                type: 'expand',
                attrs: { title: 'Spec (plan-issue v1)' },
                content: [
                    { type: 'codeBlock', content: [adfText(`${MARKER}\nbody`)] },
                    { type: 'codeBlock', content: [adfText('second')] },
                ],
            },
        ],
        [
            'an expand with the wrong title',
            {
                type: 'expand',
                attrs: { title: 'Spec (other)' },
                content: [{ type: 'codeBlock', content: [adfText(`${MARKER}\nbody`)] }],
            },
        ],
    ])('treats %s as no spec', (_label, expand) => {
        const description = adfDoc(adfParagraph(adfText('Context before the spec.')), expand);
        const ws = workspace({
            'ABC-12': jiraIssue({ description, parent: null, subtasks: [], comment: { comments: [], total: 0 } }),
        });
        const out = run(FETCH, ['ABC-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ SPEC: 'no' });
        const issue = JSON.parse(readFileSync(join(ws.out, 'issue-abc-12.json'), 'utf8'));
        expect(issue.body).toContain('Context before the spec.');
    });

    it("answers the confirmed missing issue with exit 3, passing Jira's message through", () => {
        const ws = workspace(
            {},
            {
                TK_ACLI_FAIL_KEY: 'ABC-12',
                TK_ACLI_ERR: 'Issue does not exist or you do not have permission to see it.',
                TK_ACLI_FAIL_EXIT: '1',
            }
        );
        const out = run(FETCH, ['ABC-12', ws.out], ws.vars);
        expect(out.status, out.stdout).toBe(3);
        expect(out.stderr).toContain('does not exist or you do not have permission');
    });

    it.each([
        [
            'a failed call without the not-found text',
            { TK_ACLI_FAIL_KEY: 'ABC-12', TK_ACLI_FAIL_OUT: 'acli: connection refused', TK_ACLI_FAIL_EXIT: '1' },
        ],
        ['garbage text', { TK_ACLI_VIEW_ABC_12: 'acli: not json at all' }],
        ['an empty answer', { TK_ACLI_VIEW_ABC_12: '' }],
        ['a bare null', { TK_ACLI_VIEW_ABC_12: 'null' }],
        ['an answer without fields', { TK_ACLI_VIEW_ABC_12: '{"key":"ABC-12"}' }],
        ['an auth answer without a Site line', { TK_ACLI_SITE: '' }],
    ])('treats %s as an unreadable answer, exit 5', (_label, vars) => {
        const ws = workspace({}, vars);
        const out = run(FETCH, ['ABC-12', ws.out], ws.vars);
        expect(out.status, `${_label}: ${out.stderr}`).toBe(5);
        expect(existsSync(join(ws.out, 'issue-abc-12.json')), _label).toBe(false);
    });

    it('treats an answer for another key as unreadable, exit 5', () => {
        const ws = workspace({ 'ABC-12': jiraIssue() }, { TK_ACLI_VIEW_ABC_12: '{"key":"ABC-99","fields":{}}' });
        const out = run(FETCH, ['ABC-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(5);
        expect(existsSync(join(ws.out, 'issue-abc-12.json'))).toBe(false);
    });

    it('reads a null description as an empty body', () => {
        const ws = workspace({ 'ABC-12': jiraIssue({ description: null, parent: null, subtasks: [] }) });
        const out = run(FETCH, ['ABC-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(tokens(out.stdout)).toMatchObject({ SPEC: 'no' });
        const issue = JSON.parse(readFileSync(join(ws.out, 'issue-abc-12.json'), 'utf8'));
        expect(issue.body).toBe('');
    });

    it.each([
        ['a missing description key', undefined, 'carries no description field'],
        ['a description that is not a doc', {}, 'carries a malformed description'],
        ['a doc without a content array', { type: 'doc' }, 'carries a malformed description'],
    ])(
        'treats %s as an unreadable answer, exit 5 — a missing field never reads as empty',
        (_label, description, message) => {
            const ws = workspace({ 'ABC-12': jiraIssue({ description, parent: null, subtasks: [] }) });
            const out = run(FETCH, ['ABC-12', ws.out], ws.vars);
            expect(out.status, `${_label}: ${out.stderr}`).toBe(5);
            expect(out.stderr, _label).toContain(message);
            expect(existsSync(join(ws.out, 'issue-abc-12.json')), _label).toBe(false);
        }
    );

    it.each([
        ['a missing description key', '{"key":"ABC-9","fields":{"summary":"Notes reliability"}}'],
        [
            'a description that is not a doc',
            `{"key":"ABC-9","fields":{"summary":"Notes reliability","description":{}}}`,
        ],
    ])('treats a parent answer with %s as unreadable, exit 5', (_label, parent) => {
        const ws = workspace({ 'ABC-12': jiraIssue(), 'ABC-9': parent });
        const out = run(FETCH, ['ABC-12', ws.out], ws.vars);
        expect(out.status, `${_label}: ${out.stderr}`).toBe(5);
        expect(out.stderr, _label).toContain('the parent answer carries');
        expect(existsSync(join(ws.out, 'issue-abc-12.json')), _label).toBe(false);
    });

    it('treats a comment total larger than the comments returned as unreadable, exit 5 — never a truncation', () => {
        const ws = workspace({
            'ABC-12': jiraIssue({
                comment: {
                    comments: [jiraComment('Ada', '2026-02-01T10:00:00.000+0000', 'only one')],
                    total: 3,
                    maxResults: 3,
                    startAt: 0,
                },
                parent: null,
                subtasks: [],
            }),
        });
        const out = run(FETCH, ['ABC-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(5);
        expect(out.stderr).toContain('comment');
        expect(existsSync(join(ws.out, 'issue-abc-12.json'))).toBe(false);
    });

    it('treats a failing parent view as unreadable, exit 5 — no file written', () => {
        const ws = workspace(
            { 'ABC-12': jiraIssue() },
            {
                TK_ACLI_FAIL_KEY: 'ABC-9',
                TK_ACLI_FAIL_OUT: 'acli: connection refused',
                TK_ACLI_FAIL_EXIT: '1',
            }
        );
        const out = run(FETCH, ['ABC-12', ws.out], ws.vars);
        expect(out.status, out.stderr).toBe(5);
        expect(existsSync(join(ws.out, 'issue-abc-12.json'))).toBe(false);
    });

    it('exits 4 when acli, jq or node is missing or acli is not logged in', () => {
        const dir = scratch();
        const outDir = join(dir, 'out');
        mkdirSync(outDir);
        const withoutAcli = bin(['sh', 'grep', 'head', 'sed', 'tr', 'rm', 'jq', 'node']);
        const out = run(FETCH, ['ABC-12', outDir], env(withoutAcli));
        expect(out.status, out.stderr).toBe(4);
        expect(out.stderr).toContain('acli not on PATH');

        const bare = bin(['sh', 'grep', 'head', 'sed', 'tr', 'rm']);
        acliFake(bare);
        const withoutJq = run(FETCH, ['ABC-12', outDir], env(bare));
        expect(withoutJq.status, withoutJq.stderr).toBe(4);
        expect(withoutJq.stderr).toContain('jq not on PATH');

        const withJq = bin(['sh', 'grep', 'head', 'sed', 'tr', 'rm', 'jq']);
        acliFake(withJq);
        const withoutNode = run(FETCH, ['ABC-12', outDir], env(withJq));
        expect(withoutNode.status, withoutNode.stderr).toBe(4);
        expect(withoutNode.stderr).toContain('node not on PATH');

        const loggedOut = workspace({ 'ABC-12': jiraIssue() }, { TK_ACLI_AUTH: '1' });
        const auth = run(FETCH, ['ABC-12', loggedOut.out], loggedOut.vars);
        expect(auth.status, auth.stderr).toBe(4);
        expect(auth.stderr).toContain('acli jira auth login');
    });

    it('refuses bad usage with exit 2 before any tool check', () => {
        // No acli, jq or node on this PATH: every refusal below must come from the usage checks.
        const path = bin(['sh']);
        const missing = join(scratch(), 'not-a-dir');
        for (const [label, args] of [
            ['no arguments', []],
            ['one argument', ['ABC-12']],
            ['a missing out-dir', ['ABC-12', missing]],
            ['a bare word', ['justwords', join(scratch(), 'out')]],
            ['a linear url', ['https://linear.app/example/issue/ENG-12', join(scratch(), 'out')]],
            ['a browse url with junk', ['https://example.atlassian.net/browse/junk', join(scratch(), 'out')]],
            ['a browse url with a tail', ['https://example.atlassian.net/browse/ABC-12/x', join(scratch(), 'out')]],
        ] as Array<[string, string[]]>) {
            const out = run(FETCH, args, env(path));
            expect(out.status, `${label}: ${out.stderr}`).toBe(2);
            expect(out.stderr).toContain('usage: fetch.sh');
        }
    });
});

describe('jira followup', () => {
    const FOLLOWUP = join(TRACKERS, 'jira', 'followup.sh');
    const jiraFollowup = (create: string, vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(['sh', 'grep', 'head', 'sed', 'tr', 'jq']);
        acliFake(binDir);
        const log = join(dir, 'acli.log');
        const body = join(dir, 'body.md');
        writeFileSync(body, 'Found while fixing ABC-12: the same crash also hits the archive view.\n');
        return {
            log,
            body,
            vars: env(binDir, {
                TK_ACLI_SITE: 'example.atlassian.net',
                TK_ACLI_LOG: log,
                TK_ACLI_CREATE: create,
                ...vars,
            }),
        };
    };

    it('creates the follow-up task in the same project, relates it, and prints REF and URL', () => {
        const ws = jiraFollowup('{"key":"ABC-13"}');
        const out = run(FOLLOWUP, ['ABC-12', 'Archive view crashes on an empty note title', ws.body], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('REF=ABC-13');
        expect(out.stdout).toContain('URL=https://example.atlassian.net/browse/ABC-13');
        const calls = readFileSync(ws.log, 'utf8');
        expect(calls).toContain('workitem create --project ABC');
        expect(calls).toContain('--description-file');
        expect(calls).toContain('link create --out ABC-13 --in ABC-12 --type Relates');
    });

    it('reports a failed link and still exits 0 with the new issue', () => {
        const ws = jiraFollowup('{"key":"ABC-13"}', { TK_ACLI_LINK_EXIT: '1' });
        const out = run(FOLLOWUP, ['ABC-12', 'A title', ws.body], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stderr).toContain('warning');
        expect(out.stdout).toContain('REF=ABC-13');
        expect(out.stdout).toContain('URL=https://example.atlassian.net/browse/ABC-13');
    });

    it.each([
        ['an empty answer', ''],
        ['garbage', 'acli: refused'],
        ['an answer without a key', '{}'],
        ['an answer with a junk key', '{"key":"junk"}'],
    ])('never reports a create the answer does not confirm with a valid key: %s', (_label, create) => {
        const ws = jiraFollowup(create);
        const out = run(FOLLOWUP, ['ABC-12', 'A title', ws.body], ws.vars);
        expect(out.status, `${_label}: ${out.stderr}`).toBe(5);
        expect(out.stdout, _label).not.toContain('REF=');
    });

    it('treats a failed create as not confirmed, exit 5', () => {
        const ws = jiraFollowup('{}', { TK_ACLI_CREATE_EXIT: '1' });
        const out = run(FOLLOWUP, ['ABC-12', 'A title', ws.body], ws.vars);
        expect(out.status, out.stderr).toBe(5);
        expect(out.stdout).not.toContain('REF=');
    });

    it('refuses bad usage before any tool check', () => {
        const path = bin(['sh']);
        const body = join(scratch(), 'body.md');
        writeFileSync(body, 'body\n');
        for (const [label, args] of [
            ['no arguments', []],
            ['a missing body file', ['ABC-12', 'A title', join(scratch(), 'gone.md')]],
            ['a REF from another backend', ['#12', 'A title', body]],
            ['an unkeyed REF', ['ABC', 'A title', body]],
        ] as Array<[string, string[]]>) {
            const out = run(FOLLOWUP, args, env(path));
            expect(out.status, `${label}: ${out.stderr}`).toBe(2);
            expect(out.stderr).toContain('usage: followup.sh');
        }
    });

    it('never confirms a create answer that is not exactly one JSON document', () => {
        for (const [label, create] of [
            ['a null before the key', 'null\n{"key":"ABC-13"}'],
            ['a number before the key', '42\n{"key":"ABC-13"}'],
            ['the key twice', '{"key":"ABC-13"}\n{"key":"ABC-13"}'],
            ['an empty answer', ''],
        ] as Array<[string, string]>) {
            const ws = jiraFollowup(create);
            const out = run(FOLLOWUP, ['ABC-12', 'A title', ws.body], ws.vars);
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(out.stdout, label).not.toContain('REF=');
        }
    });
});

describe('jira publish.sh', () => {
    const PUBLISH = join(TRACKERS, 'jira', 'publish.sh');
    const FETCH = join(TRACKERS, 'jira', 'fetch.sh');
    const SITE = 'example.atlassian.net';
    /** A spec with backticks, a fenced block, a table, unicode and a trailing newline. */
    const RICH_SPEC =
        [
            MARKER,
            '## Why',
            '',
            'The export button does nothing when the list is empty — a click is silent, no file is written.',
            '',
            '## What Changes',
            '',
            '- Write `out.csv` even when the list is empty.',
            '',
            '## Requirements',
            '',
            '### Requirement: R1 — Export an empty list',
            '',
            '| List | Result |',
            '| --- | --- |',
            '| empty | `out.csv` exists |',
            '',
            '```',
            'GET /notes → 500',
            '```',
            '',
            '## Tasks',
            '',
            '- [ ] 1.1 Write the file.',
        ].join('\n') + '\n';

    /** A full issue for the fake's store: everything fetch.sh validates, with overrides. */
    const storeIssue = (key: string, overrides: Record<string, unknown> = {}) => ({
        key,
        fields: {
            summary: 'Notes list returns 500 when a note has no title',
            description: adfDoc(adfParagraph(adfText('The list endpoint crashes on an empty note title.'))),
            status: { name: 'In Progress', statusCategory: { key: 'new' } },
            labels: [],
            parent: null,
            subtasks: [],
            issuetype: { name: 'Task' },
            comment: { comments: [], total: 0, maxResults: 0, startAt: 0 },
            ...overrides,
        },
    });
    const oldDescription = () => adfDoc(adfParagraph(adfText('the old description')));

    const workspace = (state: unknown, vars: Record<string, string> = {}) => {
        const dir = scratch();
        // Everything the publish script, the fetch it shells out to and the fake itself run.
        const binDir = bin(['sh', 'head', 'grep', 'sed', 'tr', 'cmp', 'jq', 'node', 'mktemp', 'rm', 'mv']);
        acliStateFake(binDir);
        const log = join(dir, 'acli.log');
        const stateFile = join(dir, 'state.json');
        writeFileSync(stateFile, JSON.stringify(state));
        const spec = join(dir, 'spec.md');
        writeFileSync(spec, `${MARKER}\nbody\n`);
        const out = join(dir, 'out');
        mkdirSync(out);
        return {
            log,
            out,
            state: stateFile,
            spec,
            vars: env(binDir, {
                TK_ACLI_SITE: SITE,
                TK_ACLI_LOG: log,
                TK_ACLI_STATE: stateFile,
                ...vars,
            }),
        };
    };
    const tokens = (stdout: string) =>
        Object.fromEntries(
            stdout
                .split('\n')
                .filter((line) => line.includes('='))
                .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
        );
    const calls = (log: string) => readFileSync(log, 'utf8').split('\n').filter(Boolean);

    it('creates the issue and prints REF and URL only after the read-back confirms the spec', () => {
        const ws = workspace({ next: 13, issues: {} });
        writeFileSync(ws.spec, RICH_SPEC);
        const out = run(PUBLISH, ['create', 'ABC', 'Export an empty list', ws.spec], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('REF=ABC-13');
        expect(out.stdout).toContain(`URL=https://${SITE}/browse/ABC-13`);
        const log = calls(ws.log).join('\n');
        expect(log).toContain('workitem create --project ABC');
        expect(log).toContain('--summary Export an empty list');
        expect(log).toContain('--description-file');
        expect(log).not.toContain('--parent');
        expect(log).toContain('workitem view ABC-13');
        const state = JSON.parse(readFileSync(ws.state, 'utf8'));
        expect(state.next).toBe(14);
    });

    it('the stored ADF reads back through fetch.sh as SPEC=yes and the spec byte for byte', () => {
        const ws = workspace({ next: 13, issues: {} });
        writeFileSync(ws.spec, RICH_SPEC);
        expect(run(PUBLISH, ['create', 'ABC', 'A title', ws.spec], ws.vars).status).toBe(0);
        const fetched = run(FETCH, ['ABC-13', ws.out], ws.vars);
        expect(fetched.status, fetched.stderr).toBe(0);
        expect(tokens(fetched.stdout)).toMatchObject({ REF: 'ABC-13', SPEC: 'yes' });
        const issue = JSON.parse(readFileSync(join(ws.out, 'issue-abc-13.json'), 'utf8'));
        expect(issue.body).toBe(RICH_SPEC);
        // The ADF shape, in order: the marker paragraph, the Why paragraphs, one expand titled
        // "Spec (plan-issue v1)" holding exactly one markdown code block with the file bytes.
        const state = JSON.parse(readFileSync(ws.state, 'utf8')) as {
            issues: { 'ABC-13': { fields: { description: { content: Array<Record<string, unknown>> } } } };
        };
        const content = state.issues['ABC-13'].fields.description.content;
        expect(content[0]).toEqual({ type: 'paragraph', content: [{ type: 'text', text: MARKER }] });
        expect(content[1]).toEqual({
            type: 'paragraph',
            content: [
                {
                    type: 'text',
                    text: 'The export button does nothing when the list is empty — a click is silent, no file is written.',
                },
            ],
        });
        const expand = content[content.length - 1];
        expect(expand).toEqual({
            type: 'expand',
            attrs: { title: 'Spec (plan-issue v1)' },
            content: [
                {
                    type: 'codeBlock',
                    attrs: { language: 'markdown' },
                    content: [{ type: 'text', text: RICH_SPEC }],
                },
            ],
        });
        expect(content).toHaveLength(3);
    });

    it('passes --parent through to the create call', () => {
        const ws = workspace({ next: 13, issues: { 'ABC-1': storeIssue('ABC-1', { summary: 'Notes reliability' }) } });
        const out = run(PUBLISH, ['create', 'ABC', 'A title', ws.spec, 'ABC-1'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('REF=ABC-13');
        expect(calls(ws.log).join('\n')).toContain('--parent ABC-1');
    });

    it('update preserves the old description as a comment, then replaces it', () => {
        const old = oldDescription();
        const ws = workspace({
            next: 13,
            issues: {
                'ABC-7': storeIssue('ABC-7', {
                    summary: 'Old title',
                    description: old,
                    comment: {
                        comments: [jiraComment('Ada', '2026-02-01T10:00:00.000+0000', 'earlier')],
                        total: 1,
                        maxResults: 1,
                        startAt: 0,
                    },
                }),
            },
        });
        const out = run(PUBLISH, ['update', 'ABC-7', ws.spec], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('REF=ABC-7');
        expect(out.stdout).toContain(`URL=https://${SITE}/browse/ABC-7`);
        const fields = (
            JSON.parse(readFileSync(ws.state, 'utf8')) as {
                issues: { 'ABC-7': { fields: Record<string, unknown> } };
            }
        ).issues['ABC-7'].fields;
        // The description is the spec ADF; the summary is untouched without a title.
        const content = (fields.description as { content: Array<Record<string, unknown>> }).content;
        expect(content[0]).toEqual({ type: 'paragraph', content: [{ type: 'text', text: MARKER }] });
        expect(fields.summary).toBe('Old title');
        // The comment carries the old description, exactly what Jira held.
        const comments = (fields.comment as { comments: Array<Record<string, unknown>> }).comments;
        expect(comments).toHaveLength(2);
        expect(comments[1]?.body).toEqual(old);
        // The comment create came before the edit, and the edit passed no --summary.
        const log = calls(ws.log);
        const commentAt = log.findIndex((call) => call.includes('comment create'));
        const editAt = log.findIndex((call) => call.includes('workitem edit'));
        expect(commentAt).toBeGreaterThan(-1);
        expect(editAt).toBeGreaterThan(commentAt);
        expect(log[editAt]).not.toContain('--summary');
    });

    it('update passes --summary through only when a title is given', () => {
        const ws = workspace({ next: 13, issues: { 'ABC-7': storeIssue('ABC-7', { summary: 'Old title' }) } });
        const out = run(PUBLISH, ['update', 'ABC-7', ws.spec, 'New title'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        const fields = (
            JSON.parse(readFileSync(ws.state, 'utf8')) as { issues: { 'ABC-7': { fields: { summary: string } } } }
        ).issues['ABC-7'].fields;
        expect(fields.summary).toBe('New title');
        const edit = calls(ws.log).find((call) => call.includes('workitem edit'));
        expect(edit).toContain('--summary New title');
    });

    it.each([
        ['a null description', null],
        ['a blank description', adfDoc()],
    ])('skips the preserve comment for %s', (_label, description) => {
        const ws = workspace({ next: 13, issues: { 'ABC-7': storeIssue('ABC-7', { description }) } });
        const out = run(PUBLISH, ['update', 'ABC-7', ws.spec], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(calls(ws.log).some((call) => call.includes('comment create'))).toBe(false);
    });

    it('skips the preserve comment when the description is already the spec', () => {
        const ws = workspace({
            next: 13,
            issues: {
                'ABC-7': storeIssue('ABC-7', {
                    description: adfDoc({
                        type: 'expand',
                        attrs: { title: 'Spec (plan-issue v1)' },
                        content: [{ type: 'codeBlock', content: [adfText(`${MARKER}\nbody\n`)] }],
                    }),
                }),
            },
        });
        const out = run(PUBLISH, ['update', 'ABC-7', ws.spec], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(calls(ws.log).some((call) => call.includes('comment create'))).toBe(false);
    });

    it('never edits when the preserve comment is not confirmed', () => {
        const old = oldDescription();
        for (const [label, vars] of [
            ['a failed comment call', { TK_ACLI_COMMENT_EXIT: '1' }],
            ['a comment that never lands', { TK_ACLI_COMMENT_SILENT: '1' }],
            ['a raw read without the description key', { TK_ACLI_RAW_DESC: 'absent' }],
            ['a raw read whose description is not a doc', { TK_ACLI_RAW_DESC: '{}' }],
            ['a raw read whose description is null', { TK_ACLI_RAW_DESC: 'null' }],
        ] as Array<[string, Record<string, string>]>) {
            const ws = workspace({ next: 13, issues: { 'ABC-7': storeIssue('ABC-7', { description: old }) } }, vars);
            const out = run(PUBLISH, ['update', 'ABC-7', ws.spec], ws.vars);
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(out.stderr, label).toContain('could not preserve the old description; description left unchanged');
            const fields = (
                JSON.parse(readFileSync(ws.state, 'utf8')) as {
                    issues: { 'ABC-7': { fields: Record<string, unknown> } };
                }
            ).issues['ABC-7'].fields;
            expect(fields.description, label).toEqual(old);
            expect(
                calls(ws.log).some((call) => call.includes('workitem edit')),
                label
            ).toBe(false);
        }
    });

    it('never reports an edit the read-back does not confirm', () => {
        for (const [label, vars] of [
            ['a read-back without the spec', { TK_ACLI_EDIT_BARE: '1' }],
            ['a read-back that drifted', { TK_ACLI_EDIT_DELTA: ' drifted' }],
        ] as Array<[string, Record<string, string>]>) {
            const ws = workspace(
                { next: 13, issues: { 'ABC-7': storeIssue('ABC-7', { description: oldDescription() }) } },
                vars
            );
            const out = run(PUBLISH, ['update', 'ABC-7', ws.spec], ws.vars);
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(out.stderr, label).toContain('does not read back as the spec');
            expect(out.stdout, label).not.toContain('REF=');
        }
    });

    it('treats a failed edit as an unconfirmed write, exit 5', () => {
        const old = oldDescription();
        const ws = workspace(
            { next: 13, issues: { 'ABC-7': storeIssue('ABC-7', { description: old }) } },
            { TK_ACLI_EDIT_EXIT: '1' }
        );
        const out = run(PUBLISH, ['update', 'ABC-7', ws.spec], ws.vars);
        expect(out.status, out.stderr).toBe(5);
        expect(out.stdout).not.toContain('REF=');
    });

    it('never reports a create the answer does not confirm with a valid key', () => {
        for (const [label, vars] of [
            ['an empty answer', { TK_ACLI_CREATE_OUT: '' }],
            ['garbage text', { TK_ACLI_CREATE_OUT: 'acli: refused' }],
            ['an answer without a key', { TK_ACLI_CREATE_OUT: '{}' }],
            ['a junk key', { TK_ACLI_CREATE_OUT: '{"key":"junk"}' }],
            ['a failed call', { TK_ACLI_CREATE_EXIT: '1' }],
            ['a key the read-back never finds', { TK_ACLI_CREATE_OUT: '{"key":"ABC-13"}' }],
        ] as Array<[string, Record<string, string>]>) {
            const ws = workspace({ next: 13, issues: {} }, vars);
            const out = run(PUBLISH, ['create', 'ABC', 'A title', ws.spec], ws.vars);
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(out.stdout, label).not.toContain('REF=');
        }
    });

    it.each([
        ['garbage text', { TK_ACLI_FAIL_KEY: 'ABC-7', TK_ACLI_FAIL_OUT: 'acli: not json', TK_ACLI_FAIL_EXIT: '0' }],
        [
            'a failed call without the not-found text',
            { TK_ACLI_FAIL_KEY: 'ABC-7', TK_ACLI_FAIL_OUT: 'acli: connection refused', TK_ACLI_FAIL_EXIT: '1' },
        ],
        ['an empty answer', { TK_ACLI_FAIL_KEY: 'ABC-7', TK_ACLI_FAIL_OUT: '', TK_ACLI_FAIL_EXIT: '0' }],
    ])('treats %s as an unreadable answer on update, exit 5', (_label, vars) => {
        const ws = workspace({ next: 13, issues: {} }, vars);
        const out = run(PUBLISH, ['update', 'ABC-7', ws.spec], ws.vars);
        expect(out.status, `${_label}: ${out.stderr}`).toBe(5);
        expect(out.stdout, _label).not.toContain('REF=');
    });

    it.each([
        ['a missing description key', 'absent'],
        ['a description that is not a doc', '{}'],
    ])('treats a first read answering with %s as unreadable on update, exit 5', (_label, raw) => {
        const ws = workspace({ next: 13, issues: { 'ABC-7': storeIssue('ABC-7') } }, { TK_ACLI_VIEW_DESC: raw });
        const out = run(PUBLISH, ['update', 'ABC-7', ws.spec], ws.vars);
        expect(out.status, `${_label}: ${out.stderr}`).toBe(5);
        expect(out.stdout, _label).not.toContain('REF=');
        expect(
            calls(ws.log).some((call) => call.includes('workitem edit')),
            _label
        ).toBe(false);
    });

    it('answers a confirmed missing issue with exit 3', () => {
        const ws = workspace(
            { next: 13, issues: {} },
            {
                TK_ACLI_FAIL_KEY: 'ABC-7',
                TK_ACLI_ERR: 'Issue does not exist or you do not have permission to see it.',
                TK_ACLI_FAIL_EXIT: '1',
            }
        );
        const out = run(PUBLISH, ['update', 'ABC-7', ws.spec], ws.vars);
        expect(out.status, out.stdout).toBe(3);
        expect(out.stderr).toContain('not found');
    });

    it('refuses an atlassian url naming another site than the logged-in one, exit 4, and writes nothing', () => {
        const ws = workspace(
            { next: 13, issues: { 'ABC-7': storeIssue('ABC-7') } },
            { TK_ACLI_SITE: 'alpha.atlassian.net' }
        );
        const out = run(PUBLISH, ['update', 'https://beta.atlassian.net/browse/ABC-7', ws.spec], ws.vars);
        expect(out.status, out.stdout).toBe(4);
        expect(out.stderr).toContain(
            'logged in to alpha.atlassian.net, the issue is on beta.atlassian.net: run acli jira auth login for that site'
        );
        expect(readFileSync(ws.log, 'utf8')).not.toContain('workitem');
    });

    it('exits 4 when acli, jq or node is missing or acli is not logged in', () => {
        const spec = join(scratch(), 'spec.md');
        writeFileSync(spec, `${MARKER}\nbody\n`);
        const missing = bin(['sh', 'head', 'grep', 'sed', 'tr', 'cmp', 'jq', 'node', 'mktemp', 'rm', 'mv']);
        const noAcli = run(PUBLISH, ['create', 'ABC', 'A title', spec], env(missing));
        expect(noAcli.status, noAcli.stderr).toBe(4);
        expect(noAcli.stderr).toContain('acli not on PATH');

        const withAcli = bin(['sh', 'head', 'grep', 'sed', 'tr', 'cmp', 'node', 'mktemp', 'rm', 'mv']);
        acliStateFake(withAcli);
        const noJq = run(PUBLISH, ['create', 'ABC', 'A title', spec], env(withAcli));
        expect(noJq.status, noJq.stderr).toBe(4);
        expect(noJq.stderr).toContain('jq not on PATH');

        const withJq = bin(['sh', 'head', 'grep', 'sed', 'tr', 'cmp', 'jq', 'mktemp', 'rm', 'mv']);
        acliStateFake(withJq);
        const noNode = run(PUBLISH, ['create', 'ABC', 'A title', spec], env(withJq));
        expect(noNode.status, noNode.stderr).toBe(4);
        expect(noNode.stderr).toContain('node not on PATH');

        const ws = workspace({ next: 13, issues: {} }, { TK_ACLI_AUTH: '1' });
        const loggedOut = run(PUBLISH, ['create', 'ABC', 'A title', ws.spec], ws.vars);
        expect(loggedOut.status, loggedOut.stderr).toBe(4);
        expect(loggedOut.stderr).toContain('acli jira auth login');
    });

    it('refuses bad usage with exit 2 before any tool check', () => {
        // No acli, jq or node on this PATH: every refusal below must come from the usage checks.
        const path = bin(['sh', 'head']);
        const spec = join(scratch(), 'spec.md');
        writeFileSync(spec, `${MARKER}\nbody\n`);
        const other = join(scratch(), 'not-a-spec.txt');
        writeFileSync(other, 'plain notes\n');
        for (const [label, args] of [
            ['no arguments', []],
            ['an unknown command', ['frobnicate']],
            ['a create without a spec', ['create', 'ABC', 'A title']],
            ['a create with too many arguments', ['create', 'ABC', 'A title', spec, 'ABC-1', 'extra']],
            ['an update without a spec', ['update', 'ABC-1']],
            ['an update with too many arguments', ['update', 'ABC-1', spec, 'A title', 'extra']],
            ['an empty issue argument', ['update', '', spec]],
            ['a junk update key', ['update', 'justwords', spec]],
            ['a browse url with junk', ['update', 'https://example.atlassian.net/browse/junk', spec]],
            ['a browse url with a tail', ['update', 'https://example.atlassian.net/browse/ABC-1/x', spec]],
        ] as Array<[string, string[]]>) {
            const out = run(PUBLISH, args, env(path));
            expect(out.status, `${label}: ${out.stderr}`).toBe(2);
            expect(out.stderr).toContain('usage: publish.sh');
        }
        const notSpec = run(PUBLISH, ['create', 'ABC', 'A title', other], env(path));
        expect(notSpec.status, notSpec.stderr).toBe(2);
        expect(notSpec.stderr).toContain('is not a spec file');
    });

    it('never confirms a create answer that is not exactly one JSON document, even when its key reads back', () => {
        for (const [label, raw] of [
            ['a null before the key', 'null\n{"key":"ABC-13"}'],
            ['a number before the key', '42\n{"key":"ABC-13"}'],
            ['the key twice', '{"key":"ABC-13"}\n{"key":"ABC-13"}'],
        ] as Array<[string, string]>) {
            const ws = workspace({ next: 13, issues: {} });
            expect(run(PUBLISH, ['create', 'ABC', 'A title', ws.spec], ws.vars).status, label).toBe(0);
            const out = run(PUBLISH, ['create', 'ABC', 'A title', ws.spec], { ...ws.vars, TK_ACLI_CREATE_OUT: raw });
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(out.stdout, label).not.toContain('REF=');
        }
    });

    it('update never preserves from a description answer that is not exactly one JSON document', () => {
        const ws = workspace(
            { next: 13, issues: { 'ABC-7': storeIssue('ABC-7', { summary: 'Old title' }) } },
            { TK_ACLI_RAW_PREFIX: '42' }
        );
        const out = run(PUBLISH, ['update', 'ABC-7', ws.spec], ws.vars);
        expect(out.status, out.stderr).toBe(5);
        expect(out.stderr).toContain('could not preserve the old description');
        expect(out.stdout).not.toContain('REF=');
        const log = calls(ws.log).join('\n');
        expect(log).not.toContain('comment create');
        expect(log).not.toContain('workitem edit');
    });
});

describe('followup.sh', () => {
    const linearFollowup = (mutate: string, vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(['sh', 'grep', 'head', 'jq']);
        linearFake(binDir);
        const log = join(dir, 'linear.log');
        const body = join(dir, 'body.md');
        writeFileSync(body, 'Found while fixing ENG-12: the same crash also hits the archive view.\n');
        return {
            log,
            body,
            vars: env(binDir, {
                TK_LINEAR_API: '{"data":{"issue":{"id":"issue-1","team":{"id":"team-1"}}}}',
                TK_LINEAR_MUTATE: mutate,
                TK_LINEAR_LOG: log,
                ...vars,
            }),
        };
    };

    it('linear: creates the follow-up in the same team and prints REF and URL', () => {
        const ws = linearFollowup(
            '{"data":{"issueCreate":{"success":true,"issue":{"id":"issue-77","identifier":"ENG-77","url":"https://linear.app/example/issue/eng-77"}}}}'
        );
        const out = run(
            join(TRACKERS, 'linear', 'followup.sh'),
            ['ENG-12', 'Archive view crashes on an empty note title', ws.body],
            ws.vars
        );
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('REF=ENG-77');
        expect(out.stdout).toContain('URL=https://linear.app/example/issue/eng-77');
        const calls = readFileSync(ws.log, 'utf8');
        expect(calls).toContain('issue(id:');
        expect(calls).toContain('issueCreate');
        expect(calls).toContain('issueRelationCreate');
    });

    it('linear: never reports a create the answer does not confirm', () => {
        for (const [label, mutate] of [
            ['an empty answer', ''],
            ['garbage', 'linear: refused'],
            ['success false', '{"data":{"issueCreate":{"success":false,"issue":null}}}'],
            ['a success object', '{"data":{"issueCreate":{"success":{},"issue":{"identifier":"ENG-77","url":"u"}}}}'],
            ['a confirmed create with no identity', '{"data":{"issueCreate":{"success":true,"issue":null}}}'],
            ['an unreadable team answer', '{"data":{}}'],
        ] as Array<[string, string]>) {
            const ws = linearFollowup(mutate);
            const out = run(join(TRACKERS, 'linear', 'followup.sh'), ['ENG-12', 'A title', ws.body], ws.vars);
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(out.stdout, label).not.toContain('REF=');
        }
    });

    it('linear: refuses bad usage before any tool check', () => {
        const path = bin(['sh', 'grep', 'head']);
        const body = join(scratch(), 'body.md');
        writeFileSync(body, 'body\n');
        for (const [label, args] of [
            ['no arguments', []],
            ['a missing body file', ['ENG-12', 'A title', join(scratch(), 'gone.md')]],
            ['a REF from another backend', ['#12', 'A title', body]],
            ['an unkeyed REF', ['ENG', 'A title', body]],
        ] as Array<[string, string[]]>) {
            const out = run(join(TRACKERS, 'linear', 'followup.sh'), args, env(path));
            expect(out.status, `${label}: ${out.stderr}`).toBe(2);
            expect(out.stderr).toContain('usage: followup.sh');
        }
    });

    const githubFollowup = (create: string, vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(['sh', 'head', 'jq']);
        ghFake(binDir);
        const log = join(dir, 'gh.log');
        const body = join(dir, 'body.md');
        writeFileSync(body, 'Found while fixing #12: the same crash also hits the archive view.\n');
        return { log, body, vars: env(binDir, { TK_GH_CREATE: create, TK_GH_LOG: log, ...vars }) };
    };

    it('github: creates the follow-up issue and prints REF and URL', () => {
        const ws = githubFollowup('\n\nCreating issue example/repo#77\n\nhttps://github.com/example/repo/issues/77\n');
        const out = run(
            join(TRACKERS, 'github', 'followup.sh'),
            ['#12', 'Archive view crashes on an empty note title', ws.body],
            ws.vars
        );
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('REF=#77');
        expect(out.stdout).toContain('URL=https://github.com/example/repo/issues/77');
        expect(readFileSync(ws.log, 'utf8')).toContain('issue create');
        expect(readFileSync(ws.log, 'utf8')).toContain('--body-file');
    });

    it('github: never reports a create without an issue URL in the answer', () => {
        for (const [label, create] of [
            ['an empty answer', ''],
            ['garbage', 'gh: could not create: validation failed'],
        ] as Array<[string, string]>) {
            const ws = githubFollowup(create);
            const out = run(join(TRACKERS, 'github', 'followup.sh'), ['#12', 'A title', ws.body], ws.vars);
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(out.stdout, label).not.toContain('REF=');
        }
    });

    it('github: refuses bad usage before any tool check', () => {
        const path = bin(['sh']);
        const body = join(scratch(), 'body.md');
        writeFileSync(body, 'body\n');
        for (const [label, args] of [
            ['no arguments', []],
            ['a missing body file', ['#12', 'A title', join(scratch(), 'gone.md')]],
            ['a REF from another backend', ['ENG-12', 'A title', body]],
            ['an unnumbered REF', ['12', 'A title', body]],
        ] as Array<[string, string[]]>) {
            const out = run(join(TRACKERS, 'github', 'followup.sh'), args, env(path));
            expect(out.status, `${label}: ${out.stderr}`).toBe(2);
            expect(out.stderr).toContain('usage: followup.sh');
        }
    });

    const LINEAR_LOOKUP = { data: { issue: { id: 'issue-1', team: { id: 'team-1' } } } };
    const LINEAR_CREATED = {
        data: {
            issueCreate: {
                success: true,
                issue: { id: 'issue-77', identifier: 'ENG-77', url: 'https://linear.app/example/issue/eng-77' },
            },
        },
    };
    const linearFollowupRun = (ws: ReturnType<typeof linearFollowup>) =>
        run(join(TRACKERS, 'linear', 'followup.sh'), ['ENG-12', 'A title', ws.body], ws.vars);
    const notOne = (doc: unknown): Array<[string, string]> => [
        ['a null before the answer', `null\n${JSON.stringify(doc)}`],
        ['a number before the answer', `42\n${JSON.stringify(doc)}`],
        ['the answer twice', `${JSON.stringify(doc)}\n${JSON.stringify(doc)}`],
        ['an empty answer', ''],
    ];

    it('linear: never reads a lookup answer that is not exactly one JSON document', () => {
        for (const [label, api] of notOne(LINEAR_LOOKUP)) {
            const ws = linearFollowup(JSON.stringify(LINEAR_CREATED), { TK_LINEAR_API: api });
            const out = linearFollowupRun(ws);
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(out.stderr, label).toContain('could not read the team of ENG-12');
            expect(readFileSync(ws.log, 'utf8'), label).not.toContain('issueCreate');
        }
    });

    it('linear: never confirms a create answer that is not exactly one JSON document', () => {
        for (const [label, mutate] of notOne(LINEAR_CREATED)) {
            const ws = linearFollowup(mutate);
            const out = linearFollowupRun(ws);
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(out.stderr, label).toContain('create not confirmed');
            expect(out.stdout, label).not.toContain('REF=');
        }
    });

    for (const errors of [false, '', {}]) {
        it(`linear: exit 5 when the lookup answer carries errors ${JSON.stringify(errors)}`, () => {
            const ws = linearFollowup(JSON.stringify(LINEAR_CREATED), {
                TK_LINEAR_API: JSON.stringify({ ...LINEAR_LOOKUP, errors }),
            });
            const out = linearFollowupRun(ws);
            expect(out.status, out.stderr).toBe(5);
            expect(out.stderr).toContain('could not read the team of ENG-12');
            expect(readFileSync(ws.log, 'utf8')).not.toContain('issueCreate');
        });

        it(`linear: exit 5 when the create answer carries errors ${JSON.stringify(errors)}`, () => {
            const ws = linearFollowup(JSON.stringify({ ...LINEAR_CREATED, errors }));
            const out = linearFollowupRun(ws);
            expect(out.status, out.stderr).toBe(5);
            expect(out.stderr).toContain('create not confirmed');
            expect(out.stdout).not.toContain('REF=');
        });
    }
});

describe('linear publish.sh', () => {
    const PUBLISH = join(TRACKERS, 'linear', 'publish.sh');
    /** The tools the publish script runs, with the fake `linear`: the PATH is the bin dir alone. */
    const workspace = (api: string, mutate = '', vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(['sh', 'head', 'tr', 'jq', 'mktemp', 'rm']);
        linearFake(binDir);
        const log = join(dir, 'linear.log');
        const spec = join(dir, 'spec.md');
        writeFileSync(spec, `${MARKER}\nbody\n`);
        return {
            spec,
            log,
            vars: env(binDir, { TK_LINEAR_API: api, TK_LINEAR_MUTATE: mutate, TK_LINEAR_LOG: log, ...vars }),
        };
    };

    it('refuses bad usage with exit 2 before it looks for linear', () => {
        // No linear and no jq on this PATH: every refusal below must come from the usage checks.
        const path = bin(['sh', 'head']);
        const spec = join(scratch(), 'spec.md');
        writeFileSync(spec, `${MARKER}\nbody\n`);
        const other = join(scratch(), 'not-a-spec.txt');
        writeFileSync(other, 'plain notes\n');
        for (const [label, args] of [
            ['no arguments', []],
            ['an unknown command', ['frobnicate']],
            ['a create without a spec', ['create', 'TEAM', 'A title']],
            ['a create with too many arguments', ['create', 'TEAM', 'A title', spec, 'Project', 'ABC-1', 'extra']],
            ['an update without a spec', ['update', 'ABC-1']],
            ['an update with too many arguments', ['update', 'ABC-1', spec, 'A title', 'extra']],
        ] as Array<[string, string[]]>) {
            const out = run(PUBLISH, args, env(path));
            expect(out.status, `${label}: ${out.stderr}`).toBe(2);
            expect(out.stderr).toContain('usage: publish.sh');
        }
        const notSpec = run(PUBLISH, ['create', 'TEAM', 'A title', other], env(path));
        expect(notSpec.status, notSpec.stderr).toBe(2);
        expect(notSpec.stderr).toContain('is not a spec file');
    });

    it('still reports missing tools with exit 4 once the usage is valid', () => {
        const path = bin(['sh', 'head']);
        const spec = join(scratch(), 'spec.md');
        writeFileSync(spec, `${MARKER}\nbody\n`);
        const out = run(PUBLISH, ['create', 'TEAM', 'A title', spec], env(path));
        expect(out.status, out.stderr).toBe(4);
        expect(out.stderr).toContain('linear not on PATH');
    });

    it('reports an unreadable team answer as 5 and a confirmed empty one as 3', () => {
        for (const { why, api, apiExit, status, stderr } of [
            { why: 'garbage text', api: 'linear: not json', apiExit: '0', status: 5, stderr: 'could not read team' },
            {
                why: 'a GraphQL errors answer',
                api: '{"errors":[{"message":"nope"}]}',
                apiExit: '0',
                status: 5,
                stderr: 'could not read team',
            },
            { why: 'a non-zero exit', api: 'linear: refused', apiExit: '1', status: 5, stderr: 'could not read team' },
            { why: 'an empty object', api: '{}', apiExit: '0', status: 5, stderr: 'could not read team' },
            { why: 'a bare null', api: 'null', apiExit: '0', status: 5, stderr: 'could not read team' },
            { why: 'a bare array', api: '[]', apiExit: '0', status: 5, stderr: 'could not read team' },
            {
                why: 'a data object without teams',
                api: '{"data":{}}',
                apiExit: '0',
                status: 5,
                stderr: 'could not read team',
            },
            {
                why: 'an empty teams list',
                api: '{"data":{"teams":{"nodes":[]}}}',
                apiExit: '0',
                status: 3,
                stderr: 'team not found',
            },
        ]) {
            const ws = workspace(api, '', { TK_LINEAR_API_EXIT: apiExit });
            const out = run(PUBLISH, ['create', 'TEAM', 'A title', ws.spec], ws.vars);
            expect(out.status, `${why}: ${out.stderr}`).toBe(status);
            expect(out.stderr, why).toContain(stderr);
        }
    });

    it('reports an unreadable issue answer as 5 and a confirmed missing issue as 3', () => {
        for (const { why, api, apiExit, status, stderr } of [
            { why: 'garbage text', api: 'linear: not json', apiExit: '0', status: 5, stderr: 'could not read issue' },
            {
                why: 'a GraphQL errors answer',
                api: '{"errors":[{"message":"nope"}]}',
                apiExit: '0',
                status: 5,
                stderr: 'could not read issue',
            },
            { why: 'a non-zero exit', api: 'linear: refused', apiExit: '1', status: 5, stderr: 'could not read issue' },
            { why: 'an empty object', api: '{}', apiExit: '0', status: 5, stderr: 'could not read issue' },
            { why: 'a bare null', api: 'null', apiExit: '0', status: 5, stderr: 'could not read issue' },
            { why: 'a bare array', api: '[]', apiExit: '0', status: 5, stderr: 'could not read issue' },
            {
                why: 'a data object without an issue',
                api: '{"data":{}}',
                apiExit: '0',
                status: 5,
                stderr: 'could not read issue',
            },
            {
                why: 'no such issue',
                api: '{"data":{"issue":null}}',
                apiExit: '0',
                status: 3,
                stderr: 'issue not found',
            },
        ]) {
            const ws = workspace(api, '', { TK_LINEAR_API_EXIT: apiExit });
            const out = run(PUBLISH, ['update', 'ABC-1', ws.spec], ws.vars);
            expect(out.status, `${why}: ${out.stderr}`).toBe(status);
            expect(out.stderr, why).toContain(stderr);
        }
    });

    it('exits 5 when the write is not confirmed, and 0 with REF and URL when it is', () => {
        const refused = workspace(
            '{"data":{"teams":{"nodes":[{"id":"team-1"}]}}}',
            '{"data":{"issueCreate":{"success":false,"issue":null}}}'
        );
        const out = run(PUBLISH, ['create', 'TEAM', 'A title', refused.spec], refused.vars);
        expect(out.status, out.stderr).toBe(5);

        const ok = workspace(
            '{"data":{"teams":{"nodes":[{"id":"team-1"}]}}}',
            '{"data":{"issueCreate":{"success":true,"issue":{"identifier":"ABC-1","url":"https://linear.app/example"}}}}'
        );
        const good = run(PUBLISH, ['create', 'TEAM', 'A title', ok.spec], ok.vars);
        expect(good.status, good.stderr).toBe(0);
        expect(good.stdout).toContain('REF=ABC-1');
        expect(good.stdout).toContain('URL=https://linear.app/example');
    });

    it('stops the update when the issue answer carries errors beside the issue, before any write', () => {
        const ws = workspace(
            '{"data":{"issue":{"id":"issue-1","description":null}},"errors":[{"message":"description could not be resolved"}]}',
            '{"data":{"issueUpdate":{"success":true,"issue":{"identifier":"ABC-1","url":"https://linear.app/example"}}}}'
        );
        const out = run(PUBLISH, ['update', 'ABC-1', ws.spec], ws.vars);
        expect(out.status, out.stderr).toBe(5);
        expect(out.stderr).toContain('could not read');
        expect(readFileSync(ws.log, 'utf8')).not.toContain('mutation(');
    });

    it('refuses to overwrite when the preserve comment is not confirmed', () => {
        for (const mutate of [
            '{"data":{"commentCreate":{"success":false}}}',
            '{"data":{"commentCreate":{"success":{}}}}',
        ]) {
            const ws = workspace('{"data":{"issue":{"id":"issue-1","description":"the old description"}}}', mutate);
            const out = run(PUBLISH, ['update', 'ABC-1', ws.spec], ws.vars);
            expect(out.status, `${mutate}: ${out.stderr}`).toBe(5);
            expect(out.stderr, mutate).toContain('could not preserve the old description');
            expect(readFileSync(ws.log, 'utf8'), mutate).not.toContain('issueUpdate');
        }
    });

    it('writes only after the preserve comment and the update are both confirmed', () => {
        const ws = workspace(
            '{"data":{"issue":{"id":"issue-1","description":"the old description"}}}',
            '{"data":{"commentCreate":{"success":true},"issueUpdate":{"success":true,"issue":{"identifier":"ABC-1","url":"https://linear.app/example"}}}}'
        );
        const out = run(PUBLISH, ['update', 'ABC-1', ws.spec], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('REF=ABC-1');
        expect(out.stdout).toContain('URL=https://linear.app/example');
        const log = readFileSync(ws.log, 'utf8');
        expect(log).toContain('commentCreate');
        expect(log).toContain('issueUpdate');
    });

    it('stops the update when the issue answer omits the description, before any write', () => {
        const ws = workspace(
            '{"data":{"issue":{"id":"issue-1"}}}',
            '{"data":{"issueUpdate":{"success":true,"issue":{"identifier":"ABC-1","url":"https://linear.app/example"}}}}'
        );
        const out = run(PUBLISH, ['update', 'ABC-1', ws.spec], ws.vars);
        expect(out.status, out.stderr).toBe(5);
        expect(out.stderr).toContain('could not read');
        expect(readFileSync(ws.log, 'utf8')).not.toContain('mutation(');
    });

    it('never reports a write the answer does not confirm with success', () => {
        const refusedCreate =
            '{"data":{"issueCreate":{"success":false,"issue":{"identifier":"ABC-1","url":"https://linear.app/example"}}}}';
        const ws = workspace('{"data":{"teams":{"nodes":[{"id":"team-1"}]}}}', refusedCreate);
        const created = run(PUBLISH, ['create', 'TEAM', 'A title', ws.spec], ws.vars);
        expect(created.status, created.stderr).toBe(5);
        expect(created.stdout).not.toContain('REF=');

        const refusedUpdate =
            '{"data":{"issueUpdate":{"success":false,"issue":{"identifier":"ABC-1","url":"https://linear.app/example"}}}}';
        const read = '{"data":{"issue":{"id":"issue-1","description":null}}}';
        const plain = workspace(read, refusedUpdate);
        const plainOut = run(PUBLISH, ['update', 'ABC-1', plain.spec], plain.vars);
        expect(plainOut.status, plainOut.stderr).toBe(5);
        expect(plainOut.stdout).not.toContain('REF=');

        const titled = workspace(read, refusedUpdate);
        const titledOut = run(PUBLISH, ['update', 'ABC-1', titled.spec, 'A title'], titled.vars);
        expect(titledOut.status, titledOut.stderr).toBe(5);
        expect(titledOut.stdout).not.toContain('REF=');
    });

    const TEAM_FOUND = { data: { teams: { nodes: [{ id: 'team-1' }] } } };
    const CREATED = {
        data: { issueCreate: { success: true, issue: { identifier: 'ABC-1', url: 'https://linear.app/example' } } },
    };
    const notOne = (doc: unknown): Array<[string, string]> => [
        ['a null before the answer', `null\n${JSON.stringify(doc)}`],
        ['a number before the answer', `42\n${JSON.stringify(doc)}`],
        ['the answer twice', `${JSON.stringify(doc)}\n${JSON.stringify(doc)}`],
        ['an empty answer', ''],
    ];

    for (const errors of [false, '', {}]) {
        it(`create: exit 5 when the team answer carries errors ${JSON.stringify(errors)}, before any write`, () => {
            const ws = workspace(JSON.stringify({ ...TEAM_FOUND, errors }), JSON.stringify(CREATED));
            const out = run(PUBLISH, ['create', 'TEAM', 'A title', ws.spec], ws.vars);
            expect(out.status, out.stderr).toBe(5);
            expect(out.stderr).toContain('could not read');
            expect(out.stdout).not.toContain('REF=');
            expect(readFileSync(ws.log, 'utf8')).not.toContain('mutation(');
        });

        it(`create: exit 5 when the create answer carries errors ${JSON.stringify(errors)}`, () => {
            const ws = workspace(JSON.stringify(TEAM_FOUND), JSON.stringify({ ...CREATED, errors }));
            const out = run(PUBLISH, ['create', 'TEAM', 'A title', ws.spec], ws.vars);
            expect(out.status, out.stderr).toBe(5);
            expect(out.stdout).not.toContain('REF=');
        });
    }

    it('create: exit 5 for a team answer that is not exactly one JSON document, before any write', () => {
        for (const [label, api] of notOne(TEAM_FOUND)) {
            const ws = workspace(api, JSON.stringify(CREATED));
            const out = run(PUBLISH, ['create', 'TEAM', 'A title', ws.spec], ws.vars);
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(readFileSync(ws.log, 'utf8'), label).not.toContain('mutation(');
        }
    });

    it('create: exit 5 for a create answer that is not exactly one JSON document', () => {
        for (const [label, mutate] of notOne(CREATED)) {
            const ws = workspace(JSON.stringify(TEAM_FOUND), mutate);
            const out = run(PUBLISH, ['create', 'TEAM', 'A title', ws.spec], ws.vars);
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(out.stdout, label).not.toContain('REF=');
        }
    });
});

describe('github publish.sh', () => {
    const PUBLISH = join(TRACKERS, 'github', 'publish.sh');
    const GH_URL = 'https://github.com/example/repo/issues/7';

    interface GhState {
        number?: number;
        title?: string;
        body?: string | null;
        url?: string;
        comments?: Array<{ body: string }>;
    }
    const stateOf = (file: string): GhState => JSON.parse(readFileSync(file, 'utf8')) as GhState;
    const calls = (log: string) => readFileSync(log, 'utf8').split('\n').filter(Boolean);

    const workspace = (state: unknown, vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(['sh', 'head', 'grep', 'tr', 'jq', 'mktemp', 'rm', 'mv']);
        ghStateFake(binDir);
        const log = join(dir, 'gh.log');
        const stateFile = join(dir, 'state.json');
        writeFileSync(stateFile, JSON.stringify(state));
        const spec = join(dir, 'spec.md');
        writeFileSync(spec, `${MARKER}\nbody\n`);
        return {
            log,
            state: stateFile,
            spec,
            vars: env(binDir, { TK_GH_LOG: log, TK_GH_STATE: stateFile, ...vars }),
        };
    };

    it('refuses bad usage with exit 2 before it looks for gh', () => {
        // No gh and no jq on this PATH: every refusal below must come from the usage checks.
        const path = bin(['sh', 'head']);
        const spec = join(scratch(), 'spec.md');
        writeFileSync(spec, `${MARKER}\nbody\n`);
        const other = join(scratch(), 'not-a-spec.txt');
        writeFileSync(other, 'plain notes\n');
        for (const [label, args] of [
            ['no arguments', []],
            ['an unknown command', ['frobnicate']],
            ['a create without a spec', ['create', 'A title']],
            ['an update without a spec', ['update', '#7']],
            ['an empty issue argument', ['update', '', spec]],
            ['an update with too many arguments', ['update', '#7', spec, 'A title', 'extra']],
        ] as Array<[string, string[]]>) {
            const out = run(PUBLISH, args, env(path));
            expect(out.status, `${label}: ${out.stderr}`).toBe(2);
            expect(out.stderr).toContain('usage: publish.sh');
        }
        const notSpec = run(PUBLISH, ['create', 'A title', other], env(path));
        expect(notSpec.status, notSpec.stderr).toBe(2);
        expect(notSpec.stderr).toContain('is not a spec file');
    });

    it('exits 4 when gh is missing or not logged in', () => {
        const path = bin(['sh', 'head', 'grep', 'tr', 'jq', 'mktemp', 'rm']);
        const spec = join(scratch(), 'spec.md');
        writeFileSync(spec, `${MARKER}\nbody\n`);
        const missing = run(PUBLISH, ['create', 'A title', spec], env(path));
        expect(missing.status, missing.stderr).toBe(4);
        expect(missing.stderr).toContain('gh not on PATH');

        const ws = workspace({}, { TK_GH_AUTH: '1' });
        const loggedOut = run(PUBLISH, ['create', 'A title', ws.spec], ws.vars);
        expect(loggedOut.status, loggedOut.stderr).toBe(4);
        expect(loggedOut.stderr).toContain('not logged in');
    });

    it('creates the issue and prints REF and URL only after the read-back confirms the body', () => {
        const ws = workspace({});
        const out = run(PUBLISH, ['create', 'A title', ws.spec], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('REF=#7');
        expect(out.stdout).toContain(`URL=${GH_URL}`);
        const st = stateOf(ws.state);
        expect(st.title).toBe('A title');
        expect(st.body).toBe(`${MARKER}\nbody\n`);
        const log = calls(ws.log);
        expect(log).toHaveLength(2);
        expect(log[0]).toContain('issue create --title A title --body-file');
        expect(log[1]).toBe(`issue view ${GH_URL} --json number,body,url`);
    });

    it('passes --label through for every label', () => {
        const ws = workspace({});
        const out = run(PUBLISH, ['create', 'A title', ws.spec, 'bug', 'web'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        const log = calls(ws.log);
        expect(log[0]).toContain('--label bug');
        expect(log[0]).toContain('--label web');
    });

    it('never reports a create the answer does not confirm', () => {
        const failed = workspace({}, { TK_GH_CREATE_EXIT: '1' });
        const out = run(PUBLISH, ['create', 'A title', failed.spec], failed.vars);
        expect(out.status, out.stderr).toBe(5);
        expect(out.stdout).not.toContain('REF=');
        expect(stateOf(failed.state).body).toBeUndefined();
        expect(calls(failed.log)).toHaveLength(1);

        const noUrl = workspace({}, { TK_GH_CREATE_OUT: 'Creating issue example/repo#77' });
        const quiet = run(PUBLISH, ['create', 'A title', noUrl.spec], noUrl.vars);
        expect(quiet.status, quiet.stderr).toBe(5);
        expect(quiet.stdout).not.toContain('REF=');
    });

    it('preserves the old description as a comment, then edits, and prints REF and URL', () => {
        const ws = workspace({ number: 7, title: 'Old title', body: 'the old description', url: GH_URL, comments: [] });
        const out = run(PUBLISH, ['update', '#7', ws.spec], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('REF=#7');
        expect(out.stdout).toContain(`URL=${GH_URL}`);
        const st = stateOf(ws.state);
        expect(st.body).toBe(`${MARKER}\nbody\n`);
        expect(st.title).toBe('Old title');
        expect(st.comments).toHaveLength(1);
        expect(st.comments?.[0]?.body).toBe(
            '**Description before the spec** (preserved by plan-issue):\n\nthe old description\n'
        );
        const log = calls(ws.log);
        expect(log).toHaveLength(5);
        expect(log[0]).toBe('issue view #7 --json number,body,url');
        expect(log[1]).toContain('issue comment #7 --body-file ');
        expect(log[2]).toBe('issue view #7 --json comments');
        expect(log[3]).toBe(`issue edit #7 --body-file ${ws.spec}`);
        expect(log[4]).toBe('issue view #7 --json number,body,url');
    });

    it('reads the updated title back when a title is given', () => {
        const ws = workspace({ number: 7, title: 'Old title', body: null, url: GH_URL, comments: [] });
        const out = run(PUBLISH, ['update', '#7', ws.spec, 'New title'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('REF=#7');
        const st = stateOf(ws.state);
        expect(st.title).toBe('New title');
        expect(st.body).toBe(`${MARKER}\nbody\n`);
        const log = calls(ws.log);
        // An empty old body preserves nothing: view, edit, read-back.
        expect(log).toHaveLength(3);
        expect(log[0]).toBe('issue view #7 --json number,body,url');
        expect(log[1]).toBe(`issue edit #7 --title New title --body-file ${ws.spec}`);
        expect(log[2]).toBe('issue view #7 --json number,body,url,title');
    });

    it.each([
        ['an empty body', ''],
        ['a blank body', '   \n\n'],
        ['a body that is already the spec', `${MARKER}\nbody\n`],
    ])('skips the preserve comment for %s', (_label, old) => {
        const ws = workspace({ number: 7, title: 'T', body: old, url: GH_URL, comments: [] });
        const out = run(PUBLISH, ['update', '#7', ws.spec], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        const log = calls(ws.log);
        expect(log).toHaveLength(3);
        expect(log.some((call) => call.startsWith('issue comment'))).toBe(false);
    });

    it('never edits when the preserve comment is not confirmed', () => {
        for (const [label, vars] of [
            ['a failed comment call', { TK_GH_COMMENT_EXIT: '1' }],
            ['a comment that never lands', { TK_GH_COMMENT_SILENT: '1' }],
        ] as Array<[string, Record<string, string>]>) {
            const ws = workspace(
                { number: 7, title: 'T', body: 'the old description', url: GH_URL, comments: [] },
                vars
            );
            const out = run(PUBLISH, ['update', '#7', ws.spec], ws.vars);
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(out.stderr, label).toContain('could not preserve the old description; description left unchanged');
            expect(stateOf(ws.state).body, label).toBe('the old description');
            expect(
                calls(ws.log).some((call) => call.startsWith('issue edit')),
                label
            ).toBe(false);
        }
    });

    it.each([
        ['garbage text', 'gh: not json at all', ''],
        ['a non-zero exit', 'gh: authentication required', '1'],
        ['an empty answer', '', ''],
        ['a bare null', 'null', ''],
        ['a number that is not a number', '{"number":"7","body":"x","url":"u"}', ''],
        ['an answer without a body', '{"number":7,"url":"u"}', ''],
    ])('treats %s as an unreadable answer, exit 5', (_label, raw, viewExit) => {
        const ws = workspace(
            { number: 7, body: 'old', url: GH_URL },
            { TK_GH_VIEW_RAW: raw, TK_GH_VIEW_EXIT: viewExit }
        );
        const out = run(PUBLISH, ['update', '#7', ws.spec], ws.vars);
        expect(out.status, `${_label}: ${out.stderr}`).toBe(5);
        expect(calls(ws.log).some((call) => call.startsWith('issue comment') || call.startsWith('issue edit'))).toBe(
            false
        );
    });

    it('answers a confirmed missing issue with exit 3', () => {
        const ws = workspace(
            {},
            {
                TK_GH_VIEW_RAW: 'gh: Could not resolve to an Issue with the number 7.',
                TK_GH_VIEW_EXIT: '1',
            }
        );
        const out = run(PUBLISH, ['update', '#7', ws.spec], ws.vars);
        expect(out.status, out.stdout).toBe(3);
        expect(out.stderr).toContain('not found');
    });

    it('never reports an edit the read-back does not confirm', () => {
        const failed = workspace(
            { number: 7, title: 'T', body: 'the old description', url: GH_URL, comments: [] },
            { TK_GH_EDIT_EXIT: '1' }
        );
        const out = run(PUBLISH, ['update', '#7', failed.spec], failed.vars);
        expect(out.status, out.stderr).toBe(5);
        expect(out.stdout).not.toContain('REF=');
        expect(stateOf(failed.state).body).toBe('the old description');

        const drifted = workspace(
            { number: 7, title: 'T', body: 'the old description', url: GH_URL, comments: [] },
            { TK_GH_EDIT_DELTA: ' drifted' }
        );
        const driftedOut = run(PUBLISH, ['update', '#7', drifted.spec], drifted.vars);
        expect(driftedOut.status, driftedOut.stderr).toBe(5);
        expect(driftedOut.stderr).toContain('does not match the spec');
        expect(stateOf(drifted.state).body).toBe(`${MARKER}\nbody\n drifted`);
    });

    it('updates the issue the argument names, verbatim', () => {
        const url = 'https://github.com/other/repo/issues/7';
        const ws = workspace({ number: 7, title: 'T', body: 'the old description', url, comments: [] });
        const out = run(PUBLISH, ['update', url, ws.spec], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('REF=#7');
        // The URL is handed to every gh call exactly as it arrived, never rebuilt from #n.
        for (const call of calls(ws.log)) expect(call.split(' ')[2], call).toBe(url);
    });

    it('never confirms an issue answer that is not exactly one JSON document, and never edits after one', () => {
        for (const [label, vars] of [
            ['a number before the issue', { TK_GH_VIEW_PREFIX: '42' }],
            ['an empty answer', { TK_GH_VIEW_RAW: '' }],
        ] as Array<[string, Record<string, string>]>) {
            const ws = workspace(
                { number: 7, title: 'Old title', body: 'the old description', url: GH_URL, comments: [] },
                vars
            );
            const out = run(PUBLISH, ['update', '#7', ws.spec], ws.vars);
            expect(out.status, `${label}: ${out.stderr}`).toBe(5);
            expect(out.stdout, label).not.toContain('REF=');
            expect(stateOf(ws.state).body, label).toBe('the old description');
        }
    });
});

describe('jira adf.mjs comment', () => {
    const ADF = join(TRACKERS, 'jira', 'adf.mjs');
    const convert = (text: string, mode = 'comment') => {
        const file = join(scratch(), 'comment.md');
        writeFileSync(file, text);
        return spawnSync('node', [ADF, mode, file], { encoding: 'utf8' });
    };

    it('turns blank-line paragraphs and single newlines into paragraphs and hard breaks', () => {
        const out = convert('one\ntwo\n\nthree\n');
        expect(out.status, out.stderr).toBe(0);
        const doc = JSON.parse(out.stdout) as { type: string; version: number; content: Array<{ type: string }> };
        expect(doc.type).toBe('doc');
        expect(doc.version).toBe(1);
        expect(doc.content).toHaveLength(2);
        expect(doc.content[0]).toEqual(adfParagraph(adfText('one'), { type: 'hardBreak' }, adfText('two')));
        expect(doc.content[1]).toEqual(adfParagraph(adfText('three')));
    });

    it('round-trips through text mode, keeping the marker line verbatim', () => {
        const out = convert('Deployed.\n\n<!-- dt-comment:1-2 -->\n');
        expect(out.status, out.stderr).toBe(0);
        const back = spawnSync('node', [ADF, 'text'], { input: out.stdout, encoding: 'utf8' });
        expect(back.status, back.stderr).toBe(0);
        expect(back.stdout).toContain('<!-- dt-comment:1-2 -->');
    });

    it('exits 2 on a missing file', () => {
        const out = spawnSync('node', [ADF, 'comment', join(scratch(), 'absent.md')], { encoding: 'utf8' });
        expect(out.status).toBe(2);
        expect(out.stderr).toContain('usage: node adf.mjs');
    });
});

describe('fetch.sh carries each comment url', () => {
    it('github copies the comment url', () => {
        const dir = scratch();
        const binDir = bin(['sh', 'grep', 'head', 'sed', 'jq', 'rm']);
        ghFake(binDir);
        const out = join(dir, 'out');
        mkdirSync(out);
        const view = JSON.stringify({
            ...JSON.parse(ghIssue('OPEN')),
            comments: [
                {
                    author: { login: 'a' },
                    createdAt: '2026-02-01T10:00:00.000Z',
                    body: 'x',
                    url: 'https://github.com/example/repo/issues/12#issuecomment-1',
                },
            ],
        });
        const vars = env(binDir, { TK_GH_VIEW: view, TK_GH_LOG: join(dir, 'gh.log') });
        const res = run(join(TRACKERS, 'github', 'fetch.sh'), ['12', out], vars);
        expect(res.status, res.stderr).toBe(0);
        const issue = JSON.parse(readFileSync(join(out, 'issue-12.json'), 'utf8'));
        expect(issue.comments[0].url).toBe('https://github.com/example/repo/issues/12#issuecomment-1');
    });

    it('linear copies the node url and asks for it on every comments page', () => {
        const dir = scratch();
        const binDir = bin(['sh', 'grep', 'head', 'sed', 'tr', 'jq', 'rm']);
        linearFake(binDir);
        const out = join(dir, 'out');
        mkdirSync(out);
        const page1 = JSON.parse(LINEAR_MORE_PAGES);
        page1.data.issue.comments.nodes[0].url = 'https://linear.app/example/issue/ENG-12#comment-a';
        const page2 = JSON.parse(LINEAR_COMMENT_PAGE_2);
        page2.data.issue.comments.nodes[0].url = 'https://linear.app/example/issue/ENG-12#comment-b';
        const log = join(dir, 'linear.log');
        const vars = env(binDir, {
            TK_LINEAR_API: JSON.stringify(page1),
            TK_LINEAR_CURSOR: JSON.stringify(page2),
            TK_LINEAR_LOG: log,
        });
        const res = run(join(TRACKERS, 'linear', 'fetch.sh'), ['ENG-12', out], vars);
        expect(res.status, res.stderr).toBe(0);
        const issue = JSON.parse(readFileSync(join(out, 'issue-eng-12.json'), 'utf8'));
        expect(issue.comments.map((comment: { url: string }) => comment.url)).toContain(
            'https://linear.app/example/issue/ENG-12#comment-a'
        );
        expect(issue.comments.map((comment: { url: string }) => comment.url)).toContain(
            'https://linear.app/example/issue/ENG-12#comment-b'
        );
        const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
        const first = calls.find((call) => !call.includes('cursor='));
        const next = calls.find((call) => call.includes('cursor='));
        expect(first).toMatch(/comments\(first: 100\) \{ nodes \{[^}]*\burl\b/);
        expect(next).toMatch(/comments\(first: 100, after: \$cursor\) \{ nodes \{[^}]*\burl\b/);
    });

    it('jira builds a focusedCommentId url from the comment id, and leaves it empty without one', () => {
        const dir = scratch();
        const binDir = bin(['sh', 'grep', 'head', 'sed', 'tr', 'rm', 'jq', 'node']);
        acliFake(binDir);
        const out = join(dir, 'out');
        mkdirSync(out);
        const issue = JSON.parse(jiraIssue({ parent: null }));
        issue.fields.comment.comments[0].id = '10001';
        const vars = env(binDir, {
            TK_ACLI_SITE: 'example.atlassian.net',
            TK_ACLI_LOG: join(dir, 'acli.log'),
            TK_ACLI_VIEW_ABC_12: JSON.stringify(issue),
        });
        const res = run(join(TRACKERS, 'jira', 'fetch.sh'), ['ABC-12', out], vars);
        expect(res.status, res.stderr).toBe(0);
        const file = JSON.parse(readFileSync(join(out, 'issue-abc-12.json'), 'utf8'));
        const byBody = Object.fromEntries(file.comments.map((c: { body: string; url: string }) => [c.body, c.url]));
        expect(byBody.second).toBe('https://example.atlassian.net/browse/ABC-12?focusedCommentId=10001');
        expect(byBody.first).toBe('');
    });
});

describe('linear fetch.sh pagination metadata', () => {
    const FETCH = join(TRACKERS, 'linear', 'fetch.sh');
    const attempt = (mutate: (issue: any) => void, cursor?: string) => {
        const dir = scratch();
        const binDir = bin(['sh', 'grep', 'head', 'sed', 'tr', 'jq', 'rm']);
        linearFake(binDir);
        const out = join(dir, 'out');
        mkdirSync(out);
        const answer = JSON.parse(LINEAR_ISSUE);
        mutate(answer.data.issue);
        const vars = env(binDir, {
            TK_LINEAR_API: JSON.stringify(answer),
            TK_LINEAR_LOG: join(dir, 'linear.log'),
            ...(cursor === undefined ? {} : { TK_LINEAR_CURSOR: cursor }),
        });
        return run(FETCH, ['ENG-12', out], vars);
    };

    it.each<[string, (issue: any) => void]>([
        ['a comments pageInfo that is missing', (issue) => delete issue.comments.pageInfo],
        ['a comments hasNextPage that is null', (issue) => (issue.comments.pageInfo.hasNextPage = null)],
        ['a comments hasNextPage that is missing', (issue) => delete issue.comments.pageInfo.hasNextPage],
        ['a children pageInfo that is missing', (issue) => delete issue.children.pageInfo],
        ['a children hasNextPage that is not a boolean', (issue) => (issue.children.pageInfo.hasNextPage = 'no')],
    ])('exits 5 on %s', (_label, mutate) => {
        const out = attempt(mutate);
        expect(out.status, out.stderr).toBe(5);
        expect(out.stderr).toContain('pagination');
    });

    it('exits 5 when a later page hides its pagination metadata', () => {
        const page2 = JSON.parse(LINEAR_COMMENT_PAGE_2);
        delete page2.data.issue.comments.pageInfo;
        const out = run(
            FETCH,
            [
                'ENG-12',
                (() => {
                    const d = join(scratch(), 'out');
                    mkdirSync(d);
                    return d;
                })(),
            ],
            (() => {
                const binDir = bin(['sh', 'grep', 'head', 'sed', 'tr', 'jq', 'rm']);
                linearFake(binDir);
                return env(binDir, {
                    TK_LINEAR_API: LINEAR_MORE_PAGES,
                    TK_LINEAR_CURSOR: JSON.stringify(page2),
                    TK_LINEAR_LOG: join(scratch(), 'linear.log'),
                });
            })()
        );
        expect(out.status, out.stderr).toBe(5);
    });
});

/** What one tracker contributes to the shared comment.sh cases. */
interface CommentAdapter {
    name: string;
    script: string;
    ref: string;
    /** The REF token fetch.sh prints for `ref`: the marker hashes it, so a URL and a bare key agree. */
    markerRef: string;
    /** Comments the state holds before the first post. */
    initial: number;
    bins: string[];
    /** Installs the fake CLI and returns the workspace's env vars, state file and log. */
    make: (
        binDir: string,
        dir: string,
        vars: Record<string, string>,
        mutate?: (state: any) => void
    ) => { vars: NodeJS.ProcessEnv; state: string; log: string };
    /** The last line of each comment in the state (jira: the last paragraph's text). */
    lastLines: (stateFile: string) => string[];
    /** The URL of the n-th comment (1-based) in the state. */
    urlOf: (n: number) => string;
    post: string;
    missingCli: string;
    loggedOut: Record<string, string>;
    readFailures: Array<{ label: string; vars?: Record<string, string>; mutate?: (state: any) => void }>;
    silent: Record<string, string>;
    postFails: Record<string, string>;
    notFound: Record<string, string>;
}

const hostMarker = (ref: string, body: string, key?: string) => {
    const file = join(scratch(), 'm.txt');
    writeFileSync(file, body);
    const script =
        key === undefined
            ? `{ printf '%s\\n' "$1"; cat "$2"; } | cksum`
            : `{ printf '%s\\n' "$1"; printf 'key:%s' "$3"; } | cksum`;
    const sum = spawnSync('sh', ['-c', script, 'sh', ref, file, key ?? ''], { encoding: 'utf8' }).stdout.trim();
    const [crc, len] = sum.split(/\s+/);
    return `<!-- dt-comment:${crc}-${len} -->`;
};

const COMMENT_BODY = 'Deployed the fix.\nSee the PR.\n';
const commentCalls = (log: string, needle: string) =>
    existsSync(log)
        ? readFileSync(log, 'utf8')
              .split('\n')
              .filter((call) => call.includes(needle))
        : [];

const commentSuite = (a: CommentAdapter) => {
    const workspace = (vars: Record<string, string> = {}, mutate?: (state: any) => void, omit: string[] = []) => {
        const dir = scratch();
        const binDir = bin(a.bins.filter((name) => !omit.includes(name)));
        const made = a.make(binDir, dir, vars, mutate);
        // The fake CLI is installed by make; omitting it makes the tool genuinely absent.
        if (omit.includes(a.missingCli)) rmSync(join(binDir, a.missingCli));
        const body = join(dir, 'comment.md');
        writeFileSync(body, COMMENT_BODY);
        return { ...made, body, dir };
    };
    const comment = (ws: ReturnType<typeof workspace>, ...extra: string[]) =>
        run(a.script, [a.ref, ws.body, ...extra], ws.vars);
    const urlLine = (stdout: string) => stdout.split('\n').find((line) => line.startsWith('URL='));

    it("posts once on the first run and prints the new comment's URL", () => {
        const ws = workspace();
        const out = comment(ws);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe(`URL=${a.urlOf(a.initial + 1)}\n`);
        const lines = a.lastLines(ws.state);
        expect(lines).toHaveLength(a.initial + 1);
        expect(lines[a.initial]).toBe(hostMarker(a.markerRef, COMMENT_BODY));
        expect(commentCalls(ws.log, a.post)).toHaveLength(1);
    });

    it('finds its marker on a repeat and does not post again', () => {
        const ws = workspace();
        const first = comment(ws);
        const second = comment(ws);
        expect(first.status, first.stderr).toBe(0);
        expect(second.status, second.stderr).toBe(0);
        expect(second.stdout).toBe(first.stdout);
        expect(a.lastLines(ws.state)).toHaveLength(a.initial + 1);
        expect(commentCalls(ws.log, a.post)).toHaveLength(1);
    });

    it('stops on a failed thread read before any post', () => {
        for (const failure of a.readFailures) {
            const ws = workspace(failure.vars, failure.mutate);
            const out = comment(ws);
            expect(out.status, `${failure.label}: ${out.stderr}`).toBe(5);
            expect(out.stdout, failure.label).not.toContain('URL=');
            expect(commentCalls(ws.log, a.post), failure.label).toHaveLength(0);
        }
    });

    it('posts a separate comment for --key', () => {
        const ws = workspace();
        const plain = comment(ws);
        const keyed = comment(ws, '--key', 'other');
        const again = comment(ws, '--key', 'other');
        expect(plain.status, plain.stderr).toBe(0);
        expect(keyed.status, keyed.stderr).toBe(0);
        expect(again.status, again.stderr).toBe(0);
        expect(keyed.stdout).toBe(`URL=${a.urlOf(a.initial + 2)}\n`);
        expect(again.stdout).toBe(keyed.stdout);
        const lines = a.lastLines(ws.state);
        expect(lines).toHaveLength(a.initial + 2);
        expect(lines[a.initial + 1]).toBe(hostMarker(a.markerRef, COMMENT_BODY, 'other'));
        expect(commentCalls(ws.log, a.post)).toHaveLength(2);
    });

    it('exits 5 without a URL when the post is accepted but never reads back', () => {
        const ws = workspace(a.silent);
        const out = comment(ws);
        expect(out.status, out.stderr).toBe(5);
        expect(urlLine(out.stdout)).toBeUndefined();
        expect(out.stderr).toContain('rerunning is safe');
        expect(commentCalls(ws.log, a.post)).toHaveLength(1);
    });

    it('exits 5 when the post itself fails', () => {
        const ws = workspace(a.postFails);
        const out = comment(ws);
        expect(out.status, out.stderr).toBe(5);
        expect(urlLine(out.stdout)).toBeUndefined();
        expect(out.stderr).toContain('rerunning is safe');
    });

    it('answers a confirmed missing issue with exit 3 and posts nothing', () => {
        const ws = workspace(a.notFound);
        const out = comment(ws);
        expect(out.status, out.stderr).toBe(3);
        expect(commentCalls(ws.log, a.post)).toHaveLength(0);
    });

    it('refuses bad usage with exit 2 before any tool check', () => {
        const path = bin(['sh', 'head']);
        const dir = scratch();
        const body = join(dir, 'body.md');
        writeFileSync(body, 'text\n');
        const empty = join(dir, 'empty.md');
        writeFileSync(empty, '');
        for (const [label, args] of [
            ['no arguments', []],
            ['a missing body file', [a.ref, join(dir, 'absent.md')]],
            ['an empty body file', [a.ref, empty]],
            ['--key without a value', [a.ref, body, '--key']],
            ['--key with an empty value', [a.ref, body, '--key', '']],
            ['an extra argument', [a.ref, body, '--key', 'k', 'extra']],
            ['an unknown option', [a.ref, body, '--other', 'k']],
        ] as Array<[string, string[]]>) {
            const out = run(a.script, args, env(path));
            expect(out.status, `${label}: ${out.stderr}`).toBe(2);
            expect(out.stderr).toContain('usage: comment.sh');
        }
    });

    it('exits 4 when the CLI is missing or not logged in, and when cksum is missing', () => {
        for (const [label, ws] of [
            ['the CLI missing', workspace({}, undefined, [a.missingCli])],
            ['not logged in', workspace(a.loggedOut)],
            ['cksum missing', workspace({}, undefined, ['cksum'])],
        ] as Array<[string, ReturnType<typeof workspace>]>) {
            const out = comment(ws);
            expect(out.status, `${label}: ${out.stderr}`).toBe(4);
            expect(commentCalls(ws.log, a.post), label).toHaveLength(0);
        }
    });
};

const commentTools = ['sh', 'head', 'tr', 'jq', 'mktemp', 'rm', 'mv', 'cat', 'grep', 'sed', 'cksum'];

describe('github comment.sh', () => {
    const GH_URL = 'https://github.com/example/repo/issues/7';
    commentSuite({
        name: 'github',
        script: join(TRACKERS, 'github', 'comment.sh'),
        ref: '7',
        markerRef: '#7',
        initial: 0,
        bins: commentTools,
        make: (binDir, dir, vars, mutate) => {
            ghStateFake(binDir);
            const log = join(dir, 'gh.log');
            const state = join(dir, 'state.json');
            const issue = {
                number: 7,
                title: 'Example',
                body: 'body',
                labels: [],
                comments: [],
                state: 'OPEN',
                url: GH_URL,
            };
            mutate?.(issue);
            writeFileSync(state, JSON.stringify(issue));
            return { log, state, vars: env(binDir, { TK_GH_LOG: log, TK_GH_STATE: state, ...vars }) };
        },
        lastLines: (file) =>
            (JSON.parse(readFileSync(file, 'utf8')).comments as Array<{ body: string }>).map(
                (c) => c.body.trimEnd().split('\n').pop() ?? ''
            ),
        urlOf: (n) => `${GH_URL}#issuecomment-${n}`,
        post: 'issue comment',
        missingCli: 'gh',
        loggedOut: { TK_GH_AUTH: '1' },
        readFailures: [
            { label: 'a failed exit with garbage', vars: { TK_GH_VIEW_RAW: 'garbage', TK_GH_VIEW_EXIT: '1' } },
            { label: 'a malformed answer', vars: { TK_GH_VIEW_RAW: '{"number":7}' } },
            { label: 'an empty answer', vars: { TK_GH_VIEW_RAW: '' } },
            { label: 'a whitespace-only answer', vars: { TK_GH_VIEW_RAW: ' \n' } },
            { label: 'a multi-document answer', vars: { TK_GH_VIEW_RAW: `null\n${ghIssue('OPEN')}` } },
            { label: 'comments that are not an array', mutate: (s) => (s.comments = null) },
            ...[
                ['a null body', { body: null }],
                ['a missing body', {}],
                ['a numeric body', { body: 7 }],
            ].map(([label, shape]) => ({
                label: `a comment with ${label as string}`,
                mutate: (s: any) =>
                    (s.comments = [
                        { author: { login: 'a' }, createdAt: '2026-01-01T00:00:00.000Z', ...(shape as object) },
                    ]),
            })),
            { label: 'a comment that is null', mutate: (s) => (s.comments = [null]) },
        ],
        silent: { TK_GH_COMMENT_SILENT: '1' },
        postFails: { TK_GH_COMMENT_EXIT: '1' },
        notFound: { TK_GH_ERR: 'Could not resolve to an issue', TK_GH_VIEW_RAW: '', TK_GH_VIEW_EXIT: '1' },
    });
});

describe('linear comment.sh', () => {
    const REF = 'ENG-12';
    const linearState = () => {
        const answer = JSON.parse(LINEAR_ISSUE);
        answer.data.issue.id = 'issue-uuid-1';
        answer.data.issue.comments.nodes.forEach((node: { url?: string }, i: number) => {
            node.url = `https://linear.app/example/issue/ABC-1#comment-${i + 1}`;
        });
        return answer;
    };
    const adapter: CommentAdapter = {
        name: 'linear',
        script: join(TRACKERS, 'linear', 'comment.sh'),
        ref: REF,
        markerRef: REF,
        initial: 2,
        bins: commentTools,
        make: (binDir, dir, vars, mutate) => {
            linearStateFake(binDir);
            const log = join(dir, 'linear.log');
            const state = join(dir, 'state.json');
            const answer = linearState();
            mutate?.(answer);
            writeFileSync(state, JSON.stringify(answer));
            return {
                log,
                state,
                vars: env(binDir, { TK_LINEAR_LOG: log, TK_LINEAR_STATE: state, ...vars }),
            };
        },
        // The fake appends in arrival order; the thread is sorted oldest first, so read the raw state.
        lastLines: (file) =>
            (JSON.parse(readFileSync(file, 'utf8')).data.issue.comments.nodes as Array<{ body: string }>).map(
                (c) => c.body.trimEnd().split('\n').pop() ?? ''
            ),
        urlOf: (n) => `https://linear.app/example/issue/ABC-1#comment-${n}`,
        post: 'commentCreate',
        missingCli: 'linear',
        loggedOut: { TK_LINEAR_WHOAMI: '1' },
        readFailures: [
            { label: 'a failed exit with garbage', vars: { TK_LINEAR_API: 'garbage', TK_LINEAR_API_EXIT: '1' } },
            { label: 'a null issue', vars: { TK_LINEAR_API: '{"data":{"issue":null}}' } },
            { label: 'an empty answer', vars: { TK_LINEAR_API: '' } },
            { label: 'a whitespace-only answer', vars: { TK_LINEAR_API: ' \n' } },
            { label: 'a multi-document answer', vars: { TK_LINEAR_API: `null\n${LINEAR_ISSUE}` } },
            { label: 'a missing comments pageInfo', mutate: (s) => delete s.data.issue.comments.pageInfo },
            {
                label: 'a null comments hasNextPage',
                mutate: (s) => (s.data.issue.comments.pageInfo.hasNextPage = null),
            },
            {
                label: 'a next page without a cursor',
                mutate: (s) => (s.data.issue.comments.pageInfo = { hasNextPage: true, endCursor: null }),
            },
            { label: 'a missing children pageInfo', mutate: (s) => delete s.data.issue.children.pageInfo },
            ...[
                ['a null body', { body: null }],
                ['a missing body', {}],
                ['a numeric body', { body: 7 }],
            ].map(([label, shape]) => ({
                label: `a comment with ${label as string}`,
                mutate: (s: any) =>
                    (s.data.issue.comments.nodes = [
                        { createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'a' }, url: 'u', ...(shape as object) },
                    ]),
            })),
            { label: 'a comment that is null', mutate: (s) => (s.data.issue.comments.nodes = [null]) },
        ],
        silent: { TK_LINEAR_COMMENT_SILENT: '1' },
        postFails: {
            TK_LINEAR_COMMENT_EXIT: '1',
            TK_LINEAR_MUTATE: '{"data":{"commentCreate":{"success":false}}}',
        },
        notFound: { TK_LINEAR_API: '{"errors":[{"message":"Entity not found"}]}' },
    };
    commentSuite(adapter);

    it('finds a marker on a later comments page', () => {
        const dir = scratch();
        const binDir = bin(commentTools);
        const made = adapter.make(binDir, dir, {}, (s) => {
            s.data.issue.comments.pageInfo = { hasNextPage: true, endCursor: 'c1' };
        });
        const body = join(dir, 'comment.md');
        writeFileSync(body, COMMENT_BODY);
        const page2 = JSON.parse(LINEAR_COMMENT_PAGE_2);
        page2.data.issue.comments.nodes = [
            {
                body: `${COMMENT_BODY}\n${hostMarker(REF, COMMENT_BODY)}\n`,
                createdAt: '2026-03-01T00:00:00.000Z',
                user: { name: 'earlier' },
                url: 'https://linear.app/example/issue/ABC-1#comment-late',
            },
        ];
        page2.data.issue.comments.pageInfo = { hasNextPage: false, endCursor: null };
        const vars = { ...made.vars, TK_LINEAR_CURSOR: JSON.stringify(page2) };
        const out = run(adapter.script, [REF, body], vars);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toBe('URL=https://linear.app/example/issue/ABC-1#comment-late\n');
        expect(commentCalls(made.log, 'commentCreate')).toHaveLength(0);
    });
});

describe('linear comment.sh later pages', () => {
    it.each<[string, Record<string, unknown>]>([
        ['a numeric body', { body: 7 }],
        ['a null body', { body: null }],
        ['no body', {}],
    ])('stops before any post when a later page has a comment with %s', (_label, shape) => {
        const dir = scratch();
        const binDir = bin(commentTools);
        linearStateFake(binDir);
        const log = join(dir, 'linear.log');
        const state = join(dir, 'state.json');
        const answer = JSON.parse(LINEAR_ISSUE);
        answer.data.issue.id = 'issue-uuid-1';
        answer.data.issue.comments.pageInfo = { hasNextPage: true, endCursor: 'c1' };
        writeFileSync(state, JSON.stringify(answer));
        const page2 = JSON.parse(LINEAR_COMMENT_PAGE_2);
        page2.data.issue.comments.nodes = [
            { createdAt: '2026-03-01T00:00:00.000Z', user: { name: 'a' }, url: 'u', ...shape },
        ];
        page2.data.issue.comments.pageInfo = { hasNextPage: false, endCursor: null };
        const vars = env(binDir, {
            TK_LINEAR_LOG: log,
            TK_LINEAR_STATE: state,
            TK_LINEAR_CURSOR: JSON.stringify(page2),
        });
        const body = join(dir, 'comment.md');
        writeFileSync(body, COMMENT_BODY);
        const out = run(join(TRACKERS, 'linear', 'comment.sh'), ['ENG-12', body], vars);
        expect(out.status, out.stderr).toBe(5);
        expect(commentCalls(log, 'commentCreate')).toHaveLength(0);
    });
});

describe('jira comment.sh', () => {
    const REF = 'ABC-12';
    const SITE = 'example.atlassian.net';
    const adapter: CommentAdapter = {
        name: 'jira',
        script: join(TRACKERS, 'jira', 'comment.sh'),
        ref: REF,
        markerRef: REF,
        initial: 2,
        bins: [...commentTools, 'node'],
        make: (binDir, dir, vars, mutate) => {
            acliStateFake(binDir);
            const log = join(dir, 'acli.log');
            const state = join(dir, 'state.json');
            const issue = JSON.parse(jiraIssue({ parent: null }));
            // Comment ids, as Jira gives them, so every comment has a url.
            issue.fields.comment.comments.forEach((c: { id?: string }, i: number) => {
                c.id = String(i + 1);
            });
            const store = { next: 100, issues: { [REF]: issue } };
            mutate?.(issue);
            writeFileSync(state, JSON.stringify(store));
            return {
                log,
                state,
                vars: env(binDir, { TK_ACLI_SITE: SITE, TK_ACLI_LOG: log, TK_ACLI_STATE: state, ...vars }),
            };
        },
        lastLines: (file) => {
            const comments = JSON.parse(readFileSync(file, 'utf8')).issues[REF].fields.comment.comments as Array<{
                body: { content: Array<{ content: Array<{ text?: string }> }> };
            }>;
            return comments.map((c) => {
                const last = c.body.content[c.body.content.length - 1];
                return (last?.content ?? []).map((n) => n.text ?? '').join('');
            });
        },
        urlOf: (n) => `https://${SITE}/browse/${REF}?focusedCommentId=${n}`,
        post: 'workitem comment create',
        missingCli: 'acli',
        loggedOut: { TK_ACLI_AUTH: '1' },
        readFailures: [
            { label: 'a failed exit with garbage', vars: { TK_ACLI_FAIL_KEY: REF, TK_ACLI_FAIL_OUT: 'boom' } },
            {
                label: 'a total larger than the returned comments',
                mutate: (issue) => (issue.fields.comment.total = 5),
            },
            { label: 'a missing total', mutate: (issue) => delete issue.fields.comment.total },
            { label: 'an empty answer', vars: { TK_ACLI_VIEW_EXIT: '0', TK_ACLI_FAIL_KEY: REF } },
            {
                label: 'a whitespace-only answer',
                vars: { TK_ACLI_FAIL_KEY: REF, TK_ACLI_FAIL_OUT: ' \n', TK_ACLI_FAIL_EXIT: '0' },
            },
            {
                label: 'a multi-document answer',
                vars: { TK_ACLI_FAIL_KEY: REF, TK_ACLI_FAIL_OUT: `null\n${jiraIssue()}`, TK_ACLI_FAIL_EXIT: '0' },
            },
            ...[
                ['an empty object body', {}],
                ['a doc body without content', { type: 'doc', version: 1 }],
                ['a body that is not a doc', { type: 'paragraph', content: [] }],
                ['a string body', 'text'],
                ['a null body', null],
            ].map(([label, body]) => ({
                label: `a comment with ${label as string}`,
                mutate: (issue: any) => {
                    issue.fields.comment.comments[0].body = body;
                },
            })),
            { label: 'a comment that is null', mutate: (issue: any) => (issue.fields.comment.comments[0] = null) },
        ],
        silent: { TK_ACLI_COMMENT_SILENT: '1' },
        postFails: { TK_ACLI_COMMENT_EXIT: '1' },
        notFound: {
            TK_ACLI_FAIL_KEY: REF,
            TK_ACLI_ERR: 'Issue does not exist or you do not have permission to see it.',
        },
    };
    commentSuite(adapter);

    it("keeps the marker through Jira's ADF round trip", () => {
        const dir = scratch();
        const binDir = bin(adapter.bins);
        const made = adapter.make(binDir, dir, {});
        const body = join(dir, 'comment.md');
        writeFileSync(body, COMMENT_BODY);
        expect(run(adapter.script, [REF, body], made.vars).status).toBe(0);
        // The stored ADF is what Jira keeps; the real converter reads it back with the marker intact.
        const stored = JSON.parse(readFileSync(made.state, 'utf8')).issues[REF].fields.comment.comments.at(-1).body;
        const back = spawnSync('node', [join(TRACKERS, 'jira', 'adf.mjs'), 'text'], {
            input: JSON.stringify(stored),
            encoding: 'utf8',
        });
        expect(back.stdout).toContain(hostMarker(REF, COMMENT_BODY));
        expect(back.stdout).toContain('Deployed the fix.\nSee the PR.');
    });
});

const SEARCH_TOOLS = ['sh', 'head', 'tr', 'jq', 'sed', 'grep'];

/** The usage refusals every search.sh shares: exit 2 with a usage line, before any tool check. */
const searchUsageCases = (script: string, filter: string[]) => {
    const bare = () => env(bin(['sh', 'head']));
    const cases: Record<string, string[]> = {
        'no filter': [],
        'only --limit': ['--limit', '5'],
        'an unknown flag': [...filter, '--nope', 'x'],
        'a repeated flag': [...filter, ...filter],
        'a missing value': ['--text'],
        'an empty value': ['--text', ''],
        '--limit 0': [...filter, '--limit', '0'],
        '--limit 101': [...filter, '--limit', '101'],
        '--limit x': [...filter, '--limit', 'x'],
        'a positional argument': [...filter, 'stray'],
    };
    for (const [name, args] of Object.entries(cases)) {
        const out = run(script, args, bare());
        expect(out.status, `${name}: ${out.stderr}`).toBe(2);
        expect(out.stderr, name).toContain('usage: search.sh');
        expect(out.stdout, name).toBe('');
    }
};

const logged = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8') : '');

describe('github search.sh', () => {
    const SEARCH = join(TRACKERS, 'github', 'search.sh');
    const workspace = (list: string, vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(SEARCH_TOOLS);
        ghFake(binDir);
        const log = join(dir, 'gh.log');
        return { log, binDir, vars: env(binDir, { TK_GH_LIST: list, TK_GH_LOG: log, ...vars }) };
    };
    const hit = (extra: Record<string, unknown> = {}) => ({
        number: 7,
        title: 'Notes list returns 500',
        state: 'OPEN',
        url: 'https://github.com/example/repo/issues/7',
        ...extra,
    });

    it('maps --state, --assignee me, --label and --text to gh issue list flags', () => {
        const ws = workspace('[]');
        const args = ['--state', 'open', '--assignee', 'me', '--label', 'Bug', '--text', 'words'];
        const out = run(SEARCH, args, ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(logged(ws.log)).toContain(
            'issue list --state open --assignee @me --label Bug --search words --json number,title,state,url --limit 50'
        );
    });

    it('passes a login assignee and --limit through', () => {
        const ws = workspace('[]');
        const out = run(SEARCH, ['--assignee', 'someone', '--limit', '5'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(logged(ws.log)).toContain('--assignee someone');
        expect(logged(ws.log)).toContain('--limit 5');
    });

    it('prints one normalized array', () => {
        const ws = workspace(JSON.stringify([hit(), hit({ number: 8, state: 'CLOSED', title: 'Other' })]));
        const out = run(SEARCH, ['--state', 'all'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(JSON.parse(out.stdout)).toEqual([
            {
                ref: '#7',
                title: 'Notes list returns 500',
                state: 'open',
                url: 'https://github.com/example/repo/issues/7',
            },
            { ref: '#8', title: 'Other', state: 'closed', url: 'https://github.com/example/repo/issues/7' },
        ]);
    });

    it('prints [] with exit 0 only for a confirmed empty list', () => {
        const ws = workspace('[]');
        const out = run(SEARCH, ['--text', 'nothing'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(JSON.parse(out.stdout)).toEqual([]);
    });

    it('never turns a failed or malformed read into []', () => {
        const cases: Array<[string, string, Record<string, string>]> = [
            ['a failed read', 'garbage', { TK_GH_LIST_EXIT: '1' }],
            ['a failed read with a well-formed empty answer', '[]', { TK_GH_LIST_EXIT: '1' }],
            ['an empty answer', '', {}],
            ['an object', '{}', {}],
            ['null', 'null', {}],
            ['an entry without url', JSON.stringify([hit({ url: undefined })]), {}],
            ['an entry whose state is a number', JSON.stringify([hit({ state: 3 })]), {}],
            ['an entry without a number', JSON.stringify([hit({ number: undefined })]), {}],
            ['an entry with an empty title', JSON.stringify([hit({ title: '' })]), {}],
            ['one bad entry among good ones', JSON.stringify([hit(), hit({ title: null })]), {}],
        ];
        for (const [name, list, vars] of cases) {
            const ws = workspace(list, vars);
            const out = run(SEARCH, ['--text', 'x'], ws.vars);
            expect(out.status, name).toBe(5);
            expect(out.stdout, name).not.toBe('[]\n');
            expect(out.stdout, name).toBe('');
        }
    });

    it('refuses --team, --project and --jql, and a state other than open|closed|all, with exit 2 before gh runs', () => {
        for (const args of [
            ['--team', 'ENG'],
            ['--project', 'P'],
            ['--jql', 'x = 1'],
            ['--state', 'In Progress'],
            ['--text', 'x', '--team', 'ENG'],
        ]) {
            const ws = workspace('[]');
            const out = run(SEARCH, args, ws.vars);
            expect(out.status, args.join(' ')).toBe(2);
            expect(out.stderr).toContain('github search cannot');
            expect(logged(ws.log)).toBe('');
        }
    });

    it('notes on stderr that more results may exist when the page is full', () => {
        const ws = workspace(JSON.stringify([hit(), hit({ number: 8 })]));
        const out = run(SEARCH, ['--state', 'open', '--limit', '2'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stderr).toContain('search: 2 results — the limit; there may be more');
        const few = run(SEARCH, ['--state', 'open', '--limit', '3'], ws.vars);
        expect(few.stderr).not.toContain('there may be more');
    });

    it('refuses bad usage with exit 2 before any tool check', () => {
        searchUsageCases(SEARCH, ['--state', 'open']);
    });

    it('exits 4 when gh is missing or not logged in', () => {
        const missing = run(SEARCH, ['--state', 'open'], env(bin(SEARCH_TOOLS)));
        expect(missing.status).toBe(4);
        const ws = workspace('[]', { TK_GH_AUTH: '1' });
        const out = run(SEARCH, ['--state', 'open'], ws.vars);
        expect(out.status).toBe(4);
        expect(out.stdout).toBe('');
    });
});

describe('linear search.sh', () => {
    const SEARCH = join(TRACKERS, 'linear', 'search.sh');
    const workspace = (api: string, vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(SEARCH_TOOLS);
        linearFake(binDir);
        const log = join(dir, 'linear.log');
        return { log, binDir, vars: env(binDir, { TK_LINEAR_API: api, TK_LINEAR_LOG: log, ...vars }) };
    };
    const answer = (nodes: unknown) => JSON.stringify({ data: { issues: { nodes } } });
    const node = (extra: Record<string, unknown> = {}) => ({
        identifier: 'ENG-12',
        title: 'Notes list returns 500',
        url: 'https://linear.app/example/issue/ENG-12/notes-list',
        state: { type: 'started' },
        ...extra,
    });

    it('combines every filter with AND in one IssueFilter, values as string variables', () => {
        const ws = workspace(answer([]));
        const args = [
            '--team',
            'ENG',
            '--state',
            'Started',
            '--assignee',
            'me',
            '--label',
            'Bug',
            '--project',
            'Roadmap',
            '--text',
            '123',
        ];
        const out = run(SEARCH, args, ws.vars);
        expect(out.status, out.stderr).toBe(0);
        const log = logged(ws.log);
        for (const clause of [
            'first: 50',
            'team: { key: { eq: $team } }',
            'state: { name: { eqIgnoreCase: $state } }',
            'assignee: { isMe: { eq: true } }',
            'labels: { name: { eqIgnoreCase: $label } }',
            'project: { name: { eqIgnoreCase: $project } }',
            'searchableContent: { contains: $text }',
            'nodes { identifier title url state { type } }',
        ])
            expect(log, clause).toContain(clause);
        // The values travel as one JSON object built by jq, so a numeric text stays a string.
        expect(log).toContain('--variables-json');
        expect(log).toContain('"team":"ENG"');
        expect(log).toContain('"state":"Started"');
        expect(log).toContain('"label":"Bug"');
        expect(log).toContain('"text":"123"');
        expect(log).not.toContain('--variable ');
    });

    it('filters by email for an assignee that is an address, and refuses anything else with exit 2', () => {
        const ws = workspace(answer([]));
        const ok = run(SEARCH, ['--assignee', 'someone@example.com'], ws.vars);
        expect(ok.status, ok.stderr).toBe(0);
        expect(logged(ws.log)).toContain('assignee: { email: { eq: $assignee } }');
        expect(logged(ws.log)).toContain('"assignee":"someone@example.com"');
        const bad = workspace(answer([]));
        const out = run(SEARCH, ['--assignee', 'someone'], bad.vars);
        expect(out.status).toBe(2);
        expect(logged(bad.log)).toBe('');
    });

    it('normalizes completed and canceled to closed', () => {
        const ws = workspace(
            answer([
                node(),
                node({ identifier: 'ENG-13', state: { type: 'completed' } }),
                node({ identifier: 'ENG-14', state: { type: 'canceled' } }),
            ])
        );
        const out = run(SEARCH, ['--team', 'ENG'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        const rows = JSON.parse(out.stdout) as Array<{ ref: string; state: string; url: string }>;
        expect(rows.map((r) => [r.ref, r.state])).toEqual([
            ['ENG-12', 'open'],
            ['ENG-13', 'closed'],
            ['ENG-14', 'closed'],
        ]);
        expect(rows[0]).toEqual({
            ref: 'ENG-12',
            title: 'Notes list returns 500',
            state: 'open',
            url: 'https://linear.app/example/issue/ENG-12/notes-list',
        });
    });

    it('prints [] with exit 0 only for confirmed empty nodes', () => {
        const ws = workspace(answer([]));
        const out = run(SEARCH, ['--team', 'ENG'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(JSON.parse(out.stdout)).toEqual([]);
    });

    it('never turns a failed or malformed read into []', () => {
        const cases: Array<[string, string, Record<string, string>]> = [
            ['an API failure', answer([]), { TK_LINEAR_API_EXIT: '1' }],
            ['garbage', 'garbage', {}],
            ['an empty answer', '', {}],
            ['errors', JSON.stringify({ errors: [{ message: 'boom' }], data: { issues: { nodes: [] } } }), {}],
            ['null issues', JSON.stringify({ data: { issues: null } }), {}],
            ['nodes not an array', answer({}), {}],
            ['a node without identifier', answer([node({ identifier: undefined })]), {}],
            ['a node without url', answer([node({ url: undefined })]), {}],
            ['a node without a state type', answer([node({ state: {} })]), {}],
            ['a node with an empty title', answer([node({ title: '' })]), {}],
            ['one bad node among good ones', answer([node(), node({ title: null })]), {}],
            ['a top-level array', '[]', {}],
        ];
        for (const [name, api, vars] of cases) {
            const ws = workspace(api, vars);
            const out = run(SEARCH, ['--team', 'ENG'], ws.vars);
            expect(out.status, name).toBe(5);
            expect(out.stdout, name).toBe('');
        }
    });

    it('refuses --jql and a value starting with @ with exit 2 before linear runs', () => {
        for (const args of [
            ['--jql', 'x = 1'],
            ['--text', '@file'],
            ['--label', '@x'],
            ['--team', 'ENG', '--project', '@p'],
        ]) {
            const ws = workspace(answer([]));
            const out = run(SEARCH, args, ws.vars);
            expect(out.status, args.join(' ')).toBe(2);
            expect(logged(ws.log)).toBe('');
        }
    });

    it('notes on stderr that more results may exist when the page is full', () => {
        const ws = workspace(answer([node(), node({ identifier: 'ENG-13' })]));
        const out = run(SEARCH, ['--team', 'ENG', '--limit', '2'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stderr).toContain('search: 2 results — the limit; there may be more');
        expect(logged(ws.log)).toContain('first: 2');
    });

    it('refuses bad usage with exit 2 before any tool check', () => {
        searchUsageCases(SEARCH, ['--team', 'ENG']);
    });

    it('exits 4 when linear is missing or not logged in', () => {
        const missing = run(SEARCH, ['--team', 'ENG'], env(bin(SEARCH_TOOLS)));
        expect(missing.status).toBe(4);
        const ws = workspace(answer([]), { TK_LINEAR_WHOAMI: '1' });
        const out = run(SEARCH, ['--team', 'ENG'], ws.vars);
        expect(out.status).toBe(4);
        expect(out.stdout).toBe('');
    });
});

describe('jira search.sh', () => {
    const SEARCH = join(TRACKERS, 'jira', 'search.sh');
    const SELF = 'https://example.atlassian.net/rest/api/3/issue/10001';
    const hit = (extra: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) => ({
        expand: '',
        id: '10001',
        key: 'ABC-1',
        self: SELF,
        fields: {
            summary: 'Example summary',
            status: { name: 'In Progress', id: '3', statusCategory: { id: 4, key: 'indeterminate' } },
            ...fields,
        },
        ...extra,
    });
    const workspace = (search: string, vars: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(SEARCH_TOOLS);
        acliFake(binDir);
        const log = join(dir, 'acli.log');
        return {
            log,
            binDir,
            vars: env(binDir, {
                TK_ACLI_SEARCH: search,
                TK_ACLI_LOG: log,
                ...vars,
            }),
        };
    };

    it('builds one AND-ed JQL from the filters', () => {
        const ws = workspace('[]');
        const args = [
            '--text',
            'words',
            '--label',
            'Bug',
            '--assignee',
            'me',
            '--state',
            'In Progress',
            '--project',
            'ABC',
        ];
        const out = run(SEARCH, args, ws.vars);
        expect(out.status, out.stderr).toBe(0);
        const log = logged(ws.log);
        expect(log).toContain(
            '--jql project = "ABC" AND status = "In Progress" AND assignee = currentUser() AND labels = "Bug" AND text ~ "words" ORDER BY updated DESC'
        );
        expect(log).toContain('--fields summary,status');
        expect(log).toContain('--limit 50');
        expect(log).toContain('--json');
    });

    it('maps a named assignee to assignee = "A"', () => {
        const ws = workspace('[]');
        const out = run(SEARCH, ['--assignee', 'someone'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(logged(ws.log)).toContain('--jql assignee = "someone" ORDER BY updated DESC');
    });

    it('passes --jql verbatim and refuses it combined with another filter', () => {
        const ws = workspace('[]');
        const out = run(SEARCH, ['--jql', 'project = ABC AND resolution = Unresolved'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(logged(ws.log)).toContain('--jql project = ABC AND resolution = Unresolved --fields');
        for (const extra of [
            ['--state', 'Done'],
            ['--text', 'x'],
            ['--limit', '5', '--label', 'x'],
        ]) {
            const again = workspace('[]');
            const refused = run(SEARCH, ['--jql', 'project = ABC', ...extra], again.vars);
            expect(refused.status, extra.join(' ')).toBe(2);
            expect(logged(again.log)).toBe('');
        }
    });

    it('escapes quotes and backslashes in values', () => {
        const ws = workspace('[]');
        const out = run(SEARCH, ['--text', 'a "q" b\\c'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(logged(ws.log)).toContain('--jql text ~ "a \\"q\\" b\\\\c" ORDER BY');
    });

    it('normalizes a done status category to closed and builds the URL from the scheme and host of self', () => {
        const done = hit({ key: 'abc-2' }, { status: { name: 'Done', statusCategory: { id: 3, key: 'done' } } });
        const ws = workspace(JSON.stringify([hit(), done]));
        const out = run(SEARCH, ['--text', 'x'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(JSON.parse(out.stdout)).toEqual([
            {
                ref: 'ABC-1',
                title: 'Example summary',
                state: 'open',
                url: 'https://example.atlassian.net/browse/ABC-1',
            },
            {
                ref: 'ABC-2',
                title: 'Example summary',
                state: 'closed',
                url: 'https://example.atlassian.net/browse/abc-2',
            },
        ]);
    });

    it('prints [] with exit 0 only for a confirmed empty list', () => {
        const ws = workspace('[]');
        const out = run(SEARCH, ['--text', 'x'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(JSON.parse(out.stdout)).toEqual([]);
    });

    it('never turns a failed or malformed read into []', () => {
        const cases: Array<[string, string, Record<string, string>]> = [
            ['a failed read', 'garbage', { TK_ACLI_SEARCH_EXIT: '1' }],
            ['a failed read with an empty list', '[]', { TK_ACLI_SEARCH_EXIT: '1' }],
            ['garbage', 'garbage', {}],
            ['an empty answer', '', {}],
            ['an object', '{}', {}],
            ['null', 'null', {}],
            ['an entry without fields.summary', JSON.stringify([hit({}, { summary: undefined })]), {}],
            ['an entry without a status category', JSON.stringify([hit({}, { status: { name: 'x' } })]), {}],
            ['an entry without key', JSON.stringify([hit({ key: undefined })]), {}],
            ['an entry without self', JSON.stringify([hit({ self: undefined })]), {}],
            ['one bad entry among good ones', JSON.stringify([hit(), hit({}, { summary: '' })]), {}],
            ['an entry whose self is not a URL', JSON.stringify([hit({ self: 'nowhere' })]), {}],
        ];
        for (const [name, search, vars] of cases) {
            const ws = workspace(search, vars);
            const out = run(SEARCH, ['--text', 'x'], ws.vars);
            expect(out.status, name).toBe(5);
            expect(out.stdout, name).toBe('');
        }
    });

    it('notes on stderr that more results may exist when the page is full', () => {
        const ws = workspace(JSON.stringify([hit(), hit({ key: 'ABC-2' })]));
        const out = run(SEARCH, ['--text', 'x', '--limit', '2'], ws.vars);
        expect(out.status, out.stderr).toBe(0);
        expect(out.stderr).toContain('search: 2 results — the limit; there may be more');
    });

    it('refuses --team with exit 2 before acli runs', () => {
        const ws = workspace('[]');
        const out = run(SEARCH, ['--team', 'ENG'], ws.vars);
        expect(out.status).toBe(2);
        expect(out.stderr).toContain('jira search cannot filter by --team');
        expect(logged(ws.log)).toBe('');
    });

    it('refuses bad usage with exit 2 before any tool check', () => {
        searchUsageCases(SEARCH, ['--state', 'Done']);
    });

    it('exits 4 when acli is missing or not logged in', () => {
        const missing = run(SEARCH, ['--text', 'x'], env(bin(SEARCH_TOOLS)));
        expect(missing.status).toBe(4);
        const ws = workspace('[]', { TK_ACLI_AUTH: '1' });
        const out = run(SEARCH, ['--text', 'x'], ws.vars);
        expect(out.status).toBe(4);
        expect(out.stdout).toBe('');
    });
});

describe('a malformed answer is never a confirmed one', () => {
    const MULTI = (valid: string) => `null\n${valid}`;
    const LINEAR_EMPTY = JSON.stringify({ data: { issues: { nodes: [] } } });
    const readers: Array<{
        name: string;
        script: string;
        bins: string[];
        args: (out: string) => string[];
        fakes: (binDir: string) => void;
        answer: (raw: string) => Record<string, string>;
        valid: string;
    }> = [
        {
            name: 'github search.sh',
            script: join(TRACKERS, 'github', 'search.sh'),
            bins: SEARCH_TOOLS,
            args: () => ['--state', 'open'],
            fakes: ghFake,
            answer: (raw) => ({ TK_GH_LIST: raw }),
            valid: '[]',
        },
        {
            name: 'linear search.sh',
            script: join(TRACKERS, 'linear', 'search.sh'),
            bins: SEARCH_TOOLS,
            args: () => ['--team', 'ENG'],
            fakes: linearFake,
            answer: (raw) => ({ TK_LINEAR_API: raw }),
            valid: LINEAR_EMPTY,
        },
        {
            name: 'jira search.sh',
            script: join(TRACKERS, 'jira', 'search.sh'),
            bins: SEARCH_TOOLS,
            args: () => ['--text', 'x'],
            fakes: acliFake,
            answer: (raw) => ({ TK_ACLI_SEARCH: raw }),
            valid: '[]',
        },
        {
            name: 'github fetch.sh',
            script: join(TRACKERS, 'github', 'fetch.sh'),
            bins: ['sh', 'grep', 'head', 'sed', 'jq', 'rm'],
            args: (out) => ['12', out],
            fakes: ghFake,
            answer: (raw) => ({ TK_GH_VIEW: raw }),
            valid: ghIssue('OPEN'),
        },
        {
            name: 'linear fetch.sh',
            script: join(TRACKERS, 'linear', 'fetch.sh'),
            bins: ['sh', 'grep', 'head', 'sed', 'tr', 'jq', 'rm'],
            args: (out) => ['ENG-12', out],
            fakes: linearFake,
            answer: (raw) => ({ TK_LINEAR_API: raw }),
            valid: LINEAR_ISSUE,
        },
        {
            name: 'jira fetch.sh',
            script: join(TRACKERS, 'jira', 'fetch.sh'),
            bins: ['sh', 'grep', 'head', 'sed', 'tr', 'rm', 'jq', 'node'],
            args: (out) => ['ABC-12', out],
            fakes: acliFake,
            answer: (raw) => ({ TK_ACLI_VIEW_ABC_12: raw, TK_ACLI_VIEW_ABC_9: raw }),
            valid: jiraIssue(),
        },
    ];
    const open = (r: (typeof readers)[number], raw: string, extra: Record<string, string> = {}) => {
        const dir = scratch();
        const binDir = bin(r.bins);
        r.fakes(binDir);
        const out = join(dir, 'out');
        mkdirSync(out);
        const vars = env(binDir, {
            TK_GH_LOG: join(dir, 'log'),
            TK_LINEAR_LOG: join(dir, 'log'),
            TK_ACLI_LOG: join(dir, 'log'),
            TK_ACLI_SITE: 'example.atlassian.net',
            ...r.answer(raw),
            ...extra,
        });
        return run(r.script, r.args(out), vars);
    };

    for (const r of readers) {
        it(`${r.name}: exit 5 for a multi-document, an empty and a whitespace-only answer`, () => {
            for (const [label, raw] of [
                ['multi-document', MULTI(r.valid)],
                ['empty', ''],
                ['whitespace-only', ' \n\t\n'],
            ] as const) {
                const out = open(r, raw);
                expect(out.status, `${label}: ${out.stderr}`).toBe(5);
                expect(out.stdout, label).not.toBe('[]\n');
                expect(out.stdout, label).not.toContain('REF=');
            }
        });
    }

    it('linear fetch.sh and search.sh: exit 5 for a later page that is multi-document or empty', () => {
        const page1 = JSON.parse(LINEAR_ISSUE);
        page1.data.issue.comments.pageInfo = { hasNextPage: true, endCursor: 'c1' };
        const linear = readers[4] as (typeof readers)[number];
        for (const raw of [MULTI(LINEAR_COMMENT_PAGE_2), '', ' \n']) {
            const out = open(linear, JSON.stringify(page1), { TK_LINEAR_CURSOR: raw });
            expect(out.status, out.stderr).toBe(5);
        }
    });

    for (const errors of [false, '', {}, [], null, 'boom', [{}], [{ message: 3 }], ['x']]) {
        it(`linear search.sh and fetch.sh: exit 5 for errors ${JSON.stringify(errors)}`, () => {
            const search = readers[1] as (typeof readers)[number];
            const out = open(search, JSON.stringify({ errors, data: { issues: { nodes: [] } } }));
            expect(out.status, out.stderr).toBe(5);
            expect(out.stdout).toBe('');
            const fetch = readers[4] as (typeof readers)[number];
            const answer = JSON.parse(LINEAR_ISSUE);
            const bad = open(fetch, JSON.stringify({ ...answer, errors }));
            expect(bad.status, bad.stderr).toBe(5);
            const page1 = JSON.parse(LINEAR_ISSUE);
            page1.data.issue.comments.pageInfo = { hasNextPage: true, endCursor: 'c1' };
            const later = open(fetch, JSON.stringify(page1), {
                TK_LINEAR_CURSOR: JSON.stringify({ ...JSON.parse(LINEAR_COMMENT_PAGE_2), errors }),
            });
            expect(later.status, later.stderr).toBe(5);
        });
    }

    it('github and linear fetch.sh: a multi-document answer that mentions "not found" is exit 5, never 3', () => {
        for (const [r, text] of [
            [readers[3], 'could not resolve to an issue'],
            [readers[4], 'not found'],
            [readers[4], 'could not find'],
        ] as const) {
            const out = open(r as (typeof readers)[number], `{"title":"${text}"}\n{}`);
            expect(out.status, `${r?.name}: ${out.stderr}`).toBe(5);
        }
    });

    it('fetch.sh: a failed CLI is not-found only from its own stderr, never from stdout content', () => {
        const failing: Array<[(typeof readers)[number], string, (out: string, err: string) => Record<string, string>]> =
            [
                [
                    readers[3] as (typeof readers)[number],
                    'could not resolve to an issue',
                    (out, err) => ({ TK_GH_VIEW: out, TK_GH_VIEW_EXIT: '1', TK_GH_ERR: err }),
                ],
                [
                    readers[4] as (typeof readers)[number],
                    'not found',
                    (out, err) => ({ TK_LINEAR_API: out, TK_LINEAR_API_EXIT: '1', TK_LINEAR_ERR: err }),
                ],
                [
                    readers[5] as (typeof readers)[number],
                    'Issue does not exist or you do not have permission to see it.',
                    (out, err) => ({
                        TK_ACLI_FAIL_KEY: 'ABC-12',
                        TK_ACLI_FAIL_OUT: out,
                        TK_ACLI_FAIL_EXIT: '1',
                        TK_ACLI_ERR: err,
                    }),
                ],
            ];
        for (const [r, phrase, vars] of failing) {
            const interrupted = open(r, '', vars(`{"title":"${phrase}"}\n{}`, 'connection interrupted'));
            expect(interrupted.status, `${r.name} interrupted: ${interrupted.stderr}`).toBe(5);
            const genuine = open(r, '', vars('', phrase));
            expect(genuine.status, `${r.name} genuine: ${genuine.stderr}`).toBe(3);
        }
    });

    it('linear comment.sh: a multi-document or errored issue-id lookup is exit 5 with no commentCreate call', () => {
        const lookups = [
            '{}\n{"data":{"issue":{"id":"example-id"}}}',
            '',
            ' \n',
            '{"errors":false,"data":{"issue":{"id":"example-id"}}}',
            '{"errors":[{"message":"boom"}],"data":{"issue":{"id":"example-id"}}}',
            '{"data":{"issue":{"id":7}}}',
        ];
        for (const lookup of lookups) {
            const dir = scratch();
            const binDir = bin(commentTools);
            linearStateFake(binDir);
            const log = join(dir, 'linear.log');
            const state = join(dir, 'state.json');
            writeFileSync(state, LINEAR_ISSUE);
            const body = join(dir, 'comment.md');
            writeFileSync(body, COMMENT_BODY);
            const vars = env(binDir, { TK_LINEAR_LOG: log, TK_LINEAR_STATE: state, TK_LINEAR_LOOKUP: lookup });
            const out = run(join(TRACKERS, 'linear', 'comment.sh'), ['ENG-12', body], vars);
            expect(out.status, `${JSON.stringify(lookup)}: ${out.stderr}`).toBe(5);
            expect(commentCalls(log, 'commentCreate'), JSON.stringify(lookup)).toHaveLength(0);
        }
    });

    it('linear comment.sh: a multi-document commentCreate answer is not a confirmed post', () => {
        const dir = scratch();
        const binDir = bin(commentTools);
        linearStateFake(binDir);
        const log = join(dir, 'linear.log');
        const state = join(dir, 'state.json');
        const answer = JSON.parse(LINEAR_ISSUE);
        answer.data.issue.id = 'issue-uuid-1';
        writeFileSync(state, JSON.stringify(answer));
        const body = join(dir, 'comment.md');
        writeFileSync(body, COMMENT_BODY);
        const mutate = 'null\n{"data":{"commentCreate":{"success":true}}}';
        const vars = env(binDir, { TK_LINEAR_LOG: log, TK_LINEAR_STATE: state, TK_LINEAR_MUTATE: mutate });
        const out = run(join(TRACKERS, 'linear', 'comment.sh'), ['ENG-12', body], vars);
        expect(out.status, out.stderr).toBe(5);
        expect(out.stdout).not.toContain('URL=');
    });

    it('linear search.sh still reads a well-formed errors array as a failure, never as results', () => {
        const search = readers[1] as (typeof readers)[number];
        const out = open(search, JSON.stringify({ errors: [{ message: 'boom' }], data: { issues: { nodes: [] } } }));
        expect(out.status).toBe(5);
    });
});

describe('the skill texts that call the trackers', () => {
    it('the fix skill routes through detect.sh and the backend scripts', () => {
        for (const helper of [
            'trackers/detect.sh',
            'trackers/github/fetch.sh',
            'trackers/github/followup.sh',
            'trackers/linear/fetch.sh',
            'trackers/linear/followup.sh',
            'trackers/jira/fetch.sh',
            'trackers/jira/followup.sh',
            'trackers/github/README.md',
            'trackers/linear/README.md',
            'trackers/jira/README.md',
        ])
            expect(FIX, helper).toContain(`\${CLAUDE_PLUGIN_ROOT}/${helper}`);
        // The normalized contract, in the skill's own words: one state spelling for every backend.
        expect(FIX).toContain('`STATE` is `open` or `closed`');
        expect(FIX).toContain('`RAW_STATE`');
        expect(FIX).toContain('Use the printed values verbatim');
        expect(FIX).toContain('/dt:spec-fix');
    });

    it('the fix skill finds the in-progress ticket through search.sh', () => {
        expect(FIX).toContain('trackers/detect.sh --target');
        expect(FIX).toContain('search.sh');
        expect(FIX).toContain('--assignee me');
    });

    it('the fix skill routes Jira through the same trackers and asks once on an ambiguous key', () => {
        expect(FIX).toContain('`TRACKER=jira`');
        // An ambiguous bare key (detect's exit 6) is a question to the user, not a guess.
        expect(FIX).toContain('exit 6');
        expect(FIX).toContain('ask the user once which tracker');
    });

    it('the fix skill stops on every failed fetch and never derives a token', () => {
        expect(FIX).toContain('Every non-zero exit is a STOP');
        expect(FIX).toContain('never retry with a different command');
        expect(FIX).toContain('never continue on a guessed issue');
        expect(FIX).toContain('A failed or unreadable fetch is never an empty issue');
    });

    it('spec-fix takes every issue argument through the trackers, with no inline gh', () => {
        expect(SPEC_FIX).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/detect.sh');
        expect(SPEC_FIX).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/github/fetch.sh');
        expect(SPEC_FIX).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/linear/fetch.sh');
        expect(SPEC_FIX).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/jira/fetch.sh');
        expect(SPEC_FIX).toContain('SPEC=yes');
        expect(SPEC_FIX).toContain('is a STOP, never "no spec → use fix"');
        expect(SPEC_FIX).toContain('ask the user once which tracker');
        expect(SPEC_FIX).not.toContain('gh issue view');
    });

    it('plan-issue reads the issue through the per-tracker fetch backends and stops on a closed issue', () => {
        const plan = PLAN();
        expect(plan).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/github/fetch.sh');
        expect(plan).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/linear/fetch.sh');
        expect(plan).toContain('${CLAUDE_PLUGIN_ROOT}/trackers/jira/fetch.sh');
        expect(plan).toContain('STATE=`closed`');
        // Callers read only the normalized tokens: no raw Linear state spelling survives.
        expect(plan).not.toMatch(/completed|canceled/);
    });

    it('the old per-source docs are gone', () => {
        expect(
            existsSync(fileURLToPath(new URL('../../plugins/dev-toolkit/skills/fix/sources', import.meta.url)))
        ).toBe(false);
    });
});
