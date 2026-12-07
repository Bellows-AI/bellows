#!/bin/sh
# Build the Claude Code plugin marketplace that Bellows-AI/dev-toolkit serves, from this checkout.
#
#   sh scripts/plugin-dist.sh <out-dir> <X.Y.Z>
#
# Copies plugins/README.md to <out-dir>/README.md and every plugins/<dir> that carries
# .claude-plugin/plugin.json to <out-dir>/plugins/<dir>,
# stamps <X.Y.Z> into each copied manifest, and writes <out-dir>/.claude-plugin/marketplace.json
# listing them, its entries read from the manifests. The source manifests stay at 0.0.0: a version
# exists only in a distribution, and Claude Code updates an installed plugin when it changes.
#
# Bellows-AI/dev-toolkit's sync workflow runs this script from a stable vX.Y.Z tag of public
# Bellows-AI/bellows and commits the result there with its own token, so bellows holds no secret.
# Refuses a version that is not X.Y.Z (no rc), an <out-dir> that exists, and a tree with no plugin.
set -eu

usage() {
    echo "usage: plugin-dist.sh <out-dir> <X.Y.Z>" >&2
    exit 2
}
[ $# -eq 2 ] || usage
out=$1
version=$2
printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || {
    echo "plugin-dist: version must be X.Y.Z, got '$version'" >&2
    exit 2
}
[ ! -e "$out" ] || {
    echo "plugin-dist: $out already exists" >&2
    exit 2
}

root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$out/.claude-plugin" "$out/plugins"
cp "$root/plugins/README.md" "$out/README.md"
entries=$(mktemp)
trap 'rm -f "$entries"' EXIT

for manifest in "$root"/plugins/*/.claude-plugin/plugin.json; do
    [ -f "$manifest" ] || continue
    dir=$(basename "$(dirname "$(dirname "$manifest")")")
    cp -R "$root/plugins/$dir" "$out/plugins/$dir"
    jq --arg v "$version" '.version = $v' "$manifest" >"$out/plugins/$dir/.claude-plugin/plugin.json"
    jq --arg src "./plugins/$dir" '{name, source: $src, description, version}' \
        "$out/plugins/$dir/.claude-plugin/plugin.json" >>"$entries"
done

[ -s "$entries" ] || {
    echo "plugin-dist: no plugins/*/.claude-plugin/plugin.json under $root" >&2
    exit 1
}

jq -s '{
    name: "bellows-ai",
    description: "Claude Code plugins from Bellows: the dt dev-toolkit workflows and agent session telemetry.",
    owner: {name: "Bellows"},
    plugins: .
}' "$entries" >"$out/.claude-plugin/marketplace.json"
echo "plugin-dist: $(jq '.plugins | length' "$out/.claude-plugin/marketplace.json") plugins at $version in $out"
