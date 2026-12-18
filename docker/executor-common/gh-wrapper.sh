#!/bin/sh
# gh, behind the runner's GitHub relay (docs/gateway-github.md): the real binary is /usr/local/libexec/gh and this
# wrapper stands at /usr/local/bin/gh, so every `gh …` the agent runs — and every allowlist and guard that matches
# it — is unchanged. Every call goes through gh-relay.cjs, which forwards it to the gateway with the attempt's pair
# and drops any GH_TOKEN or GITHUB_TOKEN. One already inside a relay (GH_ENTERPRISE_TOKEN is the relay's own
# placeholder: a gate's shim runs the relay around this wrapper) runs gh directly.
# One file, built into both executor images (driver/test/executor-images.test.ts).
if [ -n "${GH_ENTERPRISE_TOKEN:-}" ]; then
    exec /usr/local/libexec/gh "$@"
fi
exec node /usr/local/bin/gh-relay.cjs /usr/local/libexec/gh "$@"
