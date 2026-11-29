#!/bin/sh
# This repository's test and test:db gates (.bellows.yaml): run only the suites scripts/test-changed.mjs
# selects from the change since origin/${BELLOWS_BASE_BRANCH:-main} (the claim's base, in the gate env).
#   (no argument)  the unit suites (test:changed); core is built first, since test:changed has no pretest
#                  and a fresh checkout has no core/dist for server and web to resolve.
#   --db           the server/test-db suites; npm run test:db builds core itself (pretest:db).
# A change the selector reaches nothing with passes, with the selector's own line saying so; a selector
# that cannot answer fails the gate, never skips it. CI runs the same selection on a pull request; main,
# the merge queue and nightly run the full suites.
# Both gates declare `filter: true`: a non-empty GATE_FILTER (factory-gate test --filter '<files>') runs
# exactly those files, word-split and unglobbed, instead of the selection — no base, no selector. The
# gates that run at finish are never filtered.
# Pinned by server/test/gate-test-changed.test.ts.
set -eu
case $#:${1-} in
0: | 1:--db) ;;
*)
    echo 'usage: scripts/gate-test-changed.sh [--db]' >&2
    exit 2
    ;;
esac
cd "$(dirname -- "$0")/.."

if [ -n "${GATE_FILTER:-}" ]; then
    set -f
    if [ $# -eq 0 ]; then
        npm run build -w core
        # shellcheck disable=SC2086
        exec npx vitest run $GATE_FILTER
    fi
    # shellcheck disable=SC2086
    exec npm run test:db -- $GATE_FILTER
fi

gate=gate-test-changed
. scripts/gate-base.sh

if [ $# -eq 0 ]; then
    npm run build -w core
    exec node scripts/test-changed.mjs "$base"
fi
exec node scripts/test-changed.mjs "$base" --db
