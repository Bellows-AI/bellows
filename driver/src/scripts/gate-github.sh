#!/bin/sh
# The gate's GitHub helper, installed by the gate loop at `<gate>/bin/gh` and used as a `gh` shim
# first on the gate's PATH. A gate holds no GitHub access of its own: each gh asks through the request's mailbox
# (asks/ plus the process id), answered by the supervisor in the same name under answers/ as
# "gateway TOKEN URL" (the attempt's gateway pair) or "none REASON", and runs through the
# gh-relay.cjs the supervisor staged in the request. The pair is never printed or kept except in
# the relay's environment, and never empty: no grant is no access.
# Only absolute paths for the tools: the request's PATH is the gate command's.
box=${FACTORY_GATE_RUN:-}
limit=${FACTORY_GATE_ASK_SECONDS:-60}
case $limit in '' | *[!0-9]*) limit=60 ;; esac
token=
url=
reason=

pause() {
    /bin/sleep 0.2 2>/dev/null || /bin/sleep 1
}

# Asks for the pair: sets $token and $url and returns 0, or sets $reason and returns 1.
ask() {
    token=
    url=
    reason=
    if [ -z "$box" ] || [ ! -d "$box/asks" ] || [ ! -d "$box/answers" ]; then
        reason='no gate mailbox to ask through'
        return 1
    fi
    me=$$
    /bin/rm -f "$box/answers/$me"
    # Staged under a dot name the supervisor skips, then renamed whole: it never reads half an ask.
    if ! { printf 'ask\n' > "$box/asks/.$me.tmp" && /bin/mv -f "$box/asks/.$me.tmp" "$box/asks/$me"; }; then
        reason='could not write the ask'
        return 1
    fi
    start=$(/bin/date +%s 2>/dev/null)
    case $start in '' | *[!0-9]*) start= ;; esac
    tries=0
    while :; do
        if [ -f "$box/answers/$me" ]; then
            line=
            IFS= read -r line < "$box/answers/$me"
            case $line in
                'gateway '?*)
                    rest=${line#gateway }
                    token=${rest%% *}
                    url=${rest#* }
                    /bin/rm -f "$box/answers/$me"
                    case $token in '' | *[' 	']*) token= ;; esac
                    case $url in '' | *[' 	']*) url= ;; esac
                    [ -n "$token" ] && [ -n "$url" ] && return 0
                    token=
                    url=
                    ;;
                'none '?*)
                    reason=${line#none }
                    /bin/rm -f "$box/answers/$me"
                    return 1
                    ;;
            esac
        fi
        tries=$((tries + 1))
        if [ -n "$start" ]; then
            now=$(/bin/date +%s 2>/dev/null)
            case $now in '' | *[!0-9]*) now=$start ;; esac
            # Whole seconds: -gt so the wait is never shorter than the limit.
            [ $((now - start)) -gt "$limit" ] && break
        fi
        # The wall clock bounds the wait; the count only backstops an image with no `date`.
        [ -z "$start" ] && [ "$tries" -ge $((limit * 5)) ] && break
        pause
    done
    /bin/rm -f "$box/asks/$me"
    reason=unanswered
    return 1
}

refused() {
    echo "gate-github: gh runs with no GitHub access ($reason)" >&2
}

# The `gh` shim: the image's own gh, found past this directory on PATH, run through the staged relay with the pair.
self=${0%/*}
oldifs=$IFS
IFS=:
real=
for dir in $PATH; do
    if [ "$dir" != "$self" ] && [ -x "$dir/gh" ] && [ ! -d "$dir/gh" ]; then
        real=$dir/gh
        break
    fi
done
IFS=$oldifs
if [ -z "$real" ]; then
    echo 'gh: not found' >&2
    exit 127
fi
if ask; then
    relay=$box/gh-relay.cjs
    if [ ! -f "$relay" ]; then
        reason='no relay staged in this gate'
    elif ! command -v node >/dev/null 2>&1; then
        reason='no node in this gate image'
    else
        unset GH_TOKEN GITHUB_TOKEN
        FACTORY_GH_GATEWAY_URL=$url
        FACTORY_GH_GATEWAY_TOKEN=$token
        export FACTORY_GH_GATEWAY_URL FACTORY_GH_GATEWAY_TOKEN
        exec node "$relay" "$real" "$@"
    fi
fi
refused
unset GH_TOKEN GITHUB_TOKEN
exec "$real" "$@"
