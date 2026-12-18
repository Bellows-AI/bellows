# One gate's shell, passed by content as `sh -c <this> gate <command>`. The agent's tools run as
# their own uid in group 1000, so a gate writes the tree they share group-writable.
# The declared command is $1, one argv element, run exactly as `sh -c <command>` would run it.
umask 002
# Setup only (FACTORY_GATE_SETUP, set by driver/src/gates/gates.ts): a file the tool uid created is owned by
# it, and `chmod` (npm's bin links) needs ownership, not group write. Replace each such file in the
# tree with a copy this uid owns, group-writable so the tool uid can still edit it; a rename needs only
# the group-writable directory. node_modules and .git are skipped: setup rebuilds the first, the second
# is git's. Best effort: a file that cannot be replaced is left for the command to report.
if [ -n "${FACTORY_GATE_SETUP:-}" ]; then
    find . \( -name node_modules -o -name .git \) -prune -o -type f ! -user "$(id -u)" \
        -exec sh -c 'for f; do t="$f.owned.$$"; cp -p "$f" "$t" && chmod g+w "$t" && mv -f "$t" "$f" || rm -f "$t"; done' sh {} + \
        >/dev/null 2>&1
fi
# A gate holds no GitHub token: with a mailbox to ask through (scripts/gate-github.sh, installed at
# FACTORY_GATE_BIN/gh by the loop), `gh` resolves to the shim. Git is not here: the request env carries the
# credential gateway's git settings (GIT_CONFIG_*, added by the supervisor), which this shell leaves as they are.
# Without a mailbox (setup, other users of this shell) nothing changes.
if [ -n "${FACTORY_GATE_RUN:-}" ] && [ -n "${FACTORY_GATE_BIN:-}" ] && [ -d "$FACTORY_GATE_RUN/asks" ]; then
    PATH="$FACTORY_GATE_BIN:$PATH"
    export PATH
fi
exec sh -c "$1"
