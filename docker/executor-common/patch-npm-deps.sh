#!/bin/sh
# Replaces packages npm bundles with fixed releases no npm ships yet: patch-npm-deps.sh <adapter.cjs> <name@version>...
# `tar` goes in behind the adapter, because npm calls tar 7's API. Every package is fetched before any is replaced:
# npm does the fetching, and it is the thing being changed.
set -eu
ADAPTER=$1
shift
ROOT=$(npm root -g)/npm/node_modules
WORK=$(mktemp -d)
cd "$WORK"
for spec in "$@"; do
    name=${spec%@*}
    file=$(npm pack --silent "$spec")
    mkdir -p "new/$name"
    tar -xzf "$file" --strip-components=1 -C "new/$name"
done
for spec in "$@"; do
    name=${spec%@*}
    target=$ROOT/$name
    rm -rf "$target"
    if [ "$name" = tar ]; then
        mkdir -p "$target/node_modules"
        cp "$ADAPTER" "$target/index.js"
        printf '{"name":"npm-tar-adapter","version":"1.0.0","private":true,"main":"index.js"}\n' >"$target/package.json"
        target=$target/node_modules/tar
    else
        mkdir -p "$(dirname "$target")"
    fi
    mv "new/$name" "$target"
done
cd /
rm -rf "$WORK"
npm cache clean --force
npm --version
