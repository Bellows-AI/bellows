# The stub executor base both lanes build (scripts/test-jobs.sh, scripts/test-k8s.sh), from a
# context holding the files the COPYs name. Like the executor images: node + git as the uid-1000
# `node` user — the driver runs the supervised git steps in the executor image — the supervisor's
# mailbox mount points, and the tool isolation (issue #814): the driver starts the agent container
# as root, and factory-launch drops it to node behind the tool broker. Each stub adds its own
# ENTRYPOINT through factory-launch and scripts/stub-agent.sh (driver/test/lane-stubs.test.ts).
FROM mirror.gcr.io/library/node:24-alpine
RUN apk add --no-cache git git-daemon bash setpriv && ln -s /bin/setpriv /usr/bin/setpriv
RUN addgroup -g 1002 factory-agent && addgroup node factory-agent \
    && adduser -D -u 1001 -G node -h /home/factory-tool -s /bin/bash factory-tool \
    && mkdir -p /run/factory-tool && chown root:factory-agent /run/factory-tool && chmod 2750 /run/factory-tool
COPY ctl-agent.cjs stub-agent.sh /usr/local/bin/
COPY factory-launch.sh /usr/local/bin/factory-launch
COPY factory-tool.cjs /usr/local/lib/factory-tool/factory-tool.cjs
COPY tool-bash.sh /usr/local/libexec/factory-tool/bash
# The publish's `gh` (issue #829): the lane's stand-in, its state kept in the task's origin.
COPY lane-gh.sh /usr/local/bin/gh
COPY lane-git-origin.mjs /usr/local/bin/lane-git-origin.mjs
RUN test -x "$(git --exec-path)/git-http-backend"
RUN chmod 0755 /usr/local/bin/factory-launch /usr/local/libexec/factory-tool/bash /usr/local/bin/gh \
    && mkdir -p /factory/in /factory/out /factory/export /factory/supervisor /factory/gate /factory/review /factory/binding && chown -R node:node /factory \
    && chmod 0700 /factory/in /factory/out \
    && mkdir -p /task && chown node:node /task
# The reviewer container runs the executor entrypoint by path; the stub answers as a scripted reviewer.
RUN for e in claude-executor opencode-executor; do \
        printf '#!/bin/sh\nexec sh /usr/local/bin/stub-agent.sh review %s "$@"\n' "$e" >"/usr/local/bin/$e" \
        && chmod 0755 "/usr/local/bin/$e"; done
USER node
