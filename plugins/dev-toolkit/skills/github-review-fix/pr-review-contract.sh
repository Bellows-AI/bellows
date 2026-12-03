#!/usr/bin/env bash
# Discover a repo's own verification contract — which docs describe it, and which
# test / lint / typecheck / build commands actually exist.
#
# This only GATHERS; it never decides. The model picks the commands to run from
# the output and hands them to pr-review-gate.sh. That keeps "what commands does
# this repo have" reproducible instead of recalled from another repo's memory.
#
# Writes the same markdown to <run dir>/contract.md so pr-review-fix.sh plan can
# paste it verbatim into every agent brief.
#
# Usage: pr-review-contract.sh [<PR|URL>] [<owner/repo>]
# Requires: jq, git.
set -euo pipefail

GRF_PROG="pr-review-contract"
# shellcheck source=lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

grf_need_cmd jq
grf_need_cmd git

grf_resolve "${1:-}" "${2:-}"
ROOT="$(grf_repo_root)"
cd "$ROOT"

# Scripts worth running before a push. Everything else in package.json is noise.
KEY_RE='test|spec|lint|format|pretty|prettier|type|tsc|check|build|e2e|jest|mocha|vitest|cover'

emit() {
    printf '### Docs\n\n'
    local doc found=0
    for doc in CLAUDE.md AGENTS.md README.md CONTRIBUTING.md docs/testing.md docs/ci-cd.md; do
        [ -f "$doc" ] || continue
        found=1
        printf -- '- `%s`\n' "$doc"
        # Headings that name the verification steps, with line numbers, so the
        # reader can open the right section instead of the whole file. The length
        # cap drops commented-out commands inside fenced code blocks, which also
        # begin with '#' and would otherwise read as headings.
        grep -nE '^#{1,4} .*(Test|Lint|Format|Prettier|Build|TypeScript|CI|Style|Convention)' "$doc" 2>/dev/null |
            awk 'length($0) < 60' | head -12 | sed 's/^/    - /' || true
    done
    [ "$found" -eq 1 ] || printf -- '- none found at the repo root\n'
    printf '\n'

    printf '### npm scripts\n\n'
    local pkg scripts n=0
    while IFS= read -r pkg; do
        # Long one-liners (docker compose incantations) are truncated: the brief
        # needs the script NAME to run, not its body.
        # Shortest names first, THEN cap: a repo with ten `test:*` variants would
        # otherwise fill the quota with them and hide `lint` / `pretty:fix` — the
        # two commands this repo's CLAUDE.md makes mandatory before a push.
        scripts="$(jq -r --arg re "$KEY_RE" '
            (.scripts // {}) | to_entries
            | map(select(.key | test($re; "i")))
            | sort_by(.key | length) | .[0:18]
            | sort_by(.key)
            | .[] | "    - `\(.key)`: `\(.value | if length > 110 then .[0:110] + " …" else . end)`"' \
            "$pkg" 2>/dev/null || true)"
        [ -n "$scripts" ] || continue
        n=$((n + 1))
        printf -- '- `%s`\n%s\n' "$pkg" "$scripts"
    done < <(
        {
            [ -f package.json ] && echo package.json
            find . -mindepth 2 -maxdepth 3 -name package.json \
                -not -path '*/node_modules/*' -not -path './.git/*' \
                -not -path '*/dist/*' -not -path '*/build/*' 2>/dev/null | sort
        } | head -12
    )
    [ "$n" -gt 0 ] || printf -- '- none\n'
    printf '\n'

    printf '### Make / just targets\n\n'
    local hit=0
    if [ -f Makefile ]; then
        grep -nE "^[a-zA-Z0-9_.-]*($KEY_RE)[a-zA-Z0-9_.-]*:" Makefile | head -20 | sed 's/^/- Makefile:/' && hit=1
    fi
    if [ -f justfile ] || [ -f Justfile ]; then
        grep -nE "^[a-zA-Z0-9_-]*($KEY_RE)[a-zA-Z0-9_-]*" justfile Justfile 2>/dev/null | head -20 | sed 's/^/- /' && hit=1
    fi
    [ "$hit" -eq 1 ] || printf -- '- none\n'
    printf '\n'

    printf '### Other runners present\n\n'
    local f any=0
    for f in Cargo.toml go.mod pyproject.toml Gemfile pom.xml build.gradle composer.json; do
        [ -f "$f" ] && { printf -- '- `%s`\n' "$f"; any=1; }
    done
    [ "$any" -eq 1 ] || printf -- '- none\n'
}

emit > "$GRF_RUN/contract.md"
cat "$GRF_RUN/contract.md"
echo "$GRF_PROG: written to $GRF_RUN/contract.md" >&2
