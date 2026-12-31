#!/bin/sh
# The tools for a requirements contract (specs/<name>/requirements.yaml), one command for all of them.
#
#   sh contract.sh check <requirements.yaml>...            is it well formed, and still what was approved?
#   sh contract.sh sheet [--since <ref>] <file>            what its owner reads before approving
#   sh contract.sh solve <requirements.yaml>...            missing cases, conflicts, unreachable rows (Z3)
#   sh contract.sh mutants [--write <dir>] <mutants.yaml>  does a TLA+ model notice being broken on purpose?
#   sh contract.sh evidence [options] <requirements.yaml>  what is proved per rule, and the brief for an agent
#
# Needs git and Node 20 or later. The solvers are npm packages at the versions package.json pins: found in an
# enclosing node_modules, or else installed once, with npm, into ${DT_CACHE:-${XDG_CACHE_HOME:-~/.cache}/dt}.
# Exit: the tool's own code; 2 usage, 3 the packages could not be installed, so nothing ran.
set -eu

here=$(cd "$(dirname "$0")" && pwd -P)
usage() {
    sed -n '4,8p' "$0" | sed 's/^# *//' >&2
    exit 2
}
[ $# -gt 0 ] || usage
case $1 in
check) tool=spec-requirements ;;
sheet) tool=spec-review ;;
solve | mutants | evidence) tool=spec-$1 ;;
*) usage ;;
esac
shift
command -v node >/dev/null || { echo "contract: node is not installed" >&2; exit 2; }

# The commands the tools print name this file, wherever the tools themselves run from.
DT_CONTRACT=$here/contract.sh
export DT_CONTRACT

pinned() {
    node --input-type=commonjs -e '
        const { existsSync, readFileSync } = require("node:fs");
        const { dirname, join } = require("node:path");
        const read = (file) => JSON.parse(readFileSync(file, "utf8"));
        const near = (name, dir) => {
            const file = join(dir, "node_modules", name, "package.json");
            if (existsSync(file)) return read(file).version;
            return dirname(dir) === dir ? undefined : near(name, dirname(dir));
        };
        const [dir] = process.argv.slice(1);
        const wanted = Object.entries(read(join(dir, "package.json")).dependencies);
        process.exit(wanted.every(([name, version]) => near(name, dir) === version) ? 0 : 1);
    ' "$1"
}

run=$here
if ! pinned "$here"; then
    key=$(cat "$here/package-lock.json" "$here"/scripts/*.mjs | git hash-object --stdin)
    run=${DT_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/dt}/spec-contract-$key
    if [ ! -f "$run/.ready" ]; then
        echo "contract: first run, installing yaml, z3-solver and tla into $run" >&2
        new=$run.$$
        trap 'rm -rf "$new"' EXIT
        trap 'exit 130' INT
        trap 'exit 143' TERM
        install() {
            mkdir -p "$new" &&
                cp -R "$here/package.json" "$here/package-lock.json" "$here/scripts" "$new/" &&
                (cd "$new" && npm ci --ignore-scripts --no-audit --no-fund >&2) &&
                : >"$new/.ready"
        }
        install || {
            echo "contract: the packages could not be installed, so nothing was checked" >&2
            exit 3
        }
        # A copy that never became ready is damaged. One that is ready by now came from another run, and is the same.
        [ -f "$run/.ready" ] || rm -rf "$run"
        # The rename is node's, because mv would put the copy inside a directory that appeared in between.
        node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$new" "$run" 2>/dev/null || true
        [ -f "$run/.ready" ] || {
            echo "contract: $run could not be written, so nothing was checked" >&2
            exit 3
        }
        rm -rf "$new"
        trap - EXIT INT TERM
    fi
fi
exec node "$run/scripts/$tool.mjs" "$@"
