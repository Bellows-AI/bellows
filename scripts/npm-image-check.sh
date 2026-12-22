#!/bin/sh
# Drives npm through every package patch-npm-deps.sh replaces, offline. Run by both images' test.sh; prints `npm-ok`.
set -eu
W=$(mktemp -d)
export HOME="$W" npm_config_cache="$W/cache" npm_config_offline=true npm_config_audit=false npm_config_fund=false
bundled() { node -p "require('$(npm root -g)/npm/node_modules/$1/package.json').version"; }
bundled tar | grep -qx 1.0.0
[ "$(bundled tar/node_modules/tar)" = 8.0.2 ]
[ "$(bundled glob)" = 14.0.6 ]
[ "$(bundled minimatch)" = 11.0.8 ]
mkdir -p "$W/w/packages/a/src" "$W/w/packages/b" "$W/t"
cd "$W/w"
echo '{"name":"w","version":"1.0.0","workspaces":["packages/*"]}' >package.json
echo '{"name":"a","version":"1.0.0","files":["src/**/*.js"],"bin":{"a":"src/x.js"}}' >packages/a/package.json
echo '{"name":"b","version":"1.0.0","dependencies":{"a":"1.0.0"}}' >packages/b/package.json
echo '1' >packages/a/src/x.js
echo no >packages/a/skip.txt
npm install >/dev/null
npm query '#b' | grep -q '"b"'
npm pack -w a --pack-destination "$W" >/dev/null 2>&1
[ "$(tar -tzf "$W/a-1.0.0.tgz" | sort | tr '\n' ' ')" = 'package/package.json package/src/x.js ' ]
echo '2' >packages/a/src/x.js
mkdir "$W/next"
npm pack -w a --pack-destination "$W/next" >/dev/null 2>&1
npm diff --diff="$W/a-1.0.0.tgz" --diff="$W/next/a-1.0.0.tgz" | grep -qx '+2'
cd "$W/t"
npm init -y >/dev/null
npm install "$W/a-1.0.0.tgz" >/dev/null
[ "$(cat node_modules/a/src/x.js)" = 1 ]
[ -x node_modules/a/src/x.js ]
echo npm-ok
