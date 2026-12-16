#!/bin/sh
# gh, through the gateway (docs/connections.md): the real binary is /usr/local/libexec/gh, and this wrapper
# stands at /usr/local/bin/gh so every `gh …` the agent runs — and every allowlist and guard that matches it —
# is unchanged. With no token in the environment it runs gh through gh-relay.cjs, which carries the call to the
# gateway; the runner holds no GitHub token. A token already set (a supervised step's own) is gh's to use.
# One file, built into both executor images (driver/test/executor-images.test.ts).
if [ -n "${GH_TOKEN:-}" ] || [ -n "${GITHUB_TOKEN:-}" ]; then
    exec /usr/local/libexec/gh "$@"
fi
exec node /usr/local/bin/gh-relay.cjs /usr/local/libexec/gh "$@"
