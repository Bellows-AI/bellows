#!/bin/sh
# git, as gh sees it inside gh-relay.cjs (docs/gateway-github.md). The runner rewrites https://github.com/ to the
# gateway's git route (url.<gateway>/git/github.com/.insteadOf), and `git remote -v` prints the rewritten URL, so gh
# would find no github.com remote. For `git remote`, this adds an identity rewrite for every raw remote url and
# pushurl: the longest matching insteadOf wins, so the remotes read as configured. Every other git command runs
# unchanged, so fetch and push still go through the gateway. The relay installs this as `git` first on gh's PATH and
# names the real git in FACTORY_GH_REAL_GIT; this never runs `git` from PATH.
# One file, built into both executor images (driver/test/executor-images.test.ts) and staged into gates beside the relay.
real=${FACTORY_GH_REAL_GIT:-}
if [ -z "$real" ]; then
    echo 'gh-git: FACTORY_GH_REAL_GIT is not set; git was not run.' >&2
    exit 127
fi
dir=.
pending=
sub=
for arg do
    if [ "$pending" = C ]; then
        if [ -n "$arg" ]; then
            dir=$(cd -- "$dir" 2>/dev/null && cd -- "$arg" 2>/dev/null && pwd) || exec "$real" "$@"
        fi
        pending=
        continue
    fi
    if [ "$pending" = c ]; then
        pending=
        continue
    fi
    case $arg in
        -c) pending=c ;;
        -C) pending=C ;;
        -*) ;;
        *)
            sub=$arg
            break
            ;;
    esac
done
if [ "$sub" != remote ]; then
    exec "$real" "$@"
fi
urls=$(cd -- "$dir" && "$real" config --get-regexp '^remote\..*\.(url|pushurl)$' 2>/dev/null)
while IFS= read -r line; do
    case $line in
        *' '*)
            url=${line#* }
            set -- -c "url.$url.insteadOf=$url" "$@"
            ;;
    esac
done <<EOF
$urls
EOF
exec "$real" "$@"
