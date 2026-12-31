# opencode, headless, with a fixed configuration baked in.
#
# Build context is this directory, not the repo root: the image carries no application code, only
# the CLI, the config under opencode-home/ and the skills shared with claude-executor, which arrive
# as the named `skills` context:
#
#   docker build --build-context skills=docker/skills --build-context toolkit=plugins/dev-toolkit --build-context common=docker/executor-common -t opencode-executor docker/opencode-executor
#
# The driver selects this image when a task's chosen executor profile has type `opencode`.
#
# debian rather than alpine: the CLI ships prebuilt glibc binaries that fail at runtime on musl.
#
# -slim rather than the full image, for the reason docker/claude-executor/Dockerfile spells out:
# the full tag's unused toolchain and media stack carried ~497 unfixed `linux-libc-dev` findings,
# and the release scan gates on CRITICAL+HIGH.
FROM mirror.gcr.io/library/node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

# What -slim drops and the rest of this file needs: git (the agent shells out to it), curl (the
# two downloads below) and the CA bundle both verify against. Deliberately NO compiler: a
# toolchain here would pull libc6-dev back in, and with it the `linux-libc-dev` findings this base
# change exists to remove.
#
# The doc/man/locale strip is in THIS layer, not a later one: deleting in a later layer leaves the
# bytes in this one and saves nothing. Worth 0.9MB, measured — NOT the ~18MB `dpkg-query
# --showformat='${Installed-Size}'` suggests when it reports perl at 28MB and git at 45MB. Those
# live in the base image's own layers, and a whiteout here cannot reclaim a lower layer's bytes;
# only the docs apt installs in THIS layer go. Kept because it is free and bounds the growth, not
# because it is large. Byte-identical to the same layer in docker/claude-executor/Dockerfile,
# deliberately — see the acli/gh note below.
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends ca-certificates curl git poppler-utils procps python3 \
    && rm -rf /var/lib/apt/lists/* /usr/share/doc /usr/share/man /usr/share/locale

# npm stays in this image, so its own bundled dependency tree ships too — and the version node:24
# pins carries the only fixable findings the release scan still reports here. Same pin and same
# reasoning as docker/claude-executor/Dockerfile.
ARG NPM_VERSION=11.21.3
RUN npm install -g npm@${NPM_VERSION} && npm cache clean --force
# npm ${NPM_VERSION} bundles tar, glob and minimatch releases with known findings, and no npm release ships the fixed
# ones. patch-npm-deps.sh replaces them in place, tar 8 behind an adapter for the tar 7 API npm calls; path-scurry and
# nonrecursive-glob-match are what the fixed glob and minimatch need. Drop a spec once NPM_VERSION bundles its fix.
ARG NPM_PATCHES="tar@8.0.2 glob@14.0.6 minimatch@11.0.8 path-scurry@3.0.3 @isaacs/nonrecursive-glob-match@1.1.0"
COPY --from=common npm-tar-adapter.cjs /tmp/npm-patch/npm-tar-adapter.cjs
COPY --from=common patch-npm-deps.sh /tmp/npm-patch/patch-npm-deps.sh
RUN sh /tmp/npm-patch/patch-npm-deps.sh /tmp/npm-patch/npm-tar-adapter.cjs ${NPM_PATCHES} \
    && rm -rf /tmp/npm-patch

# acli and gh sit ABOVE this image's CLI install, and docker/claude-executor/Dockerfile spells
# this whole block — ARG order included — identically. BuildKit keys a layer on the command string
# it was built from, which carries the declared ARGs as a `|N NAME=VALUE` prefix, so the slightest
# divergence here (an extra ARG above, a reworded flag) gives the two images four distinct layers
# instead of two shared ones. Built in one daemon, as `make runners` does, identical means this
# build reuses the claude image's layers: 59MB less to store and pull on any node that runs both
# executors. Neither image gets smaller. Keep the two blocks in sync or the saving silently
# evaporates.

# Atlassian CLI — the only supported way to read and write Jira from here; the Atlassian MCP server
# is deliberately not configured. TARGETARCH is amd64/arm64, which is exactly how the download
# paths are named, so no mapping table is needed.
ARG TARGETARCH
# Pinned by version AND sha256 per architecture, never `latest`: two builds of the same commit must
# install the same binary, and a swapped upstream artifact must fail the build, not ship. Atlassian
# publishes no checksum file; these are the digests of the versioned tarballs, taken when the pin
# was bumped (docs/security.md). The tarball unpacks to acli_<version>_linux_<arch>/acli.
ARG ACLI_VERSION=1.3.43-stable
ARG ACLI_SHA256_amd64=ed1a482d9ea9b072a035c17c64471e78b6aa679be723ced9317c6d207d70c8d8
ARG ACLI_SHA256_arm64=36c88eb5f9d77c657ac6e183e4af67e3de1cfd4e01c12fc69acc212cb5c11e93
# --proto '=https' applies to the redirects -L follows, not just to the URL written here: without
# it a redirect to http:// is honoured, and the binary this installs arrives over plain HTTP.
RUN case "$TARGETARCH" in amd64) sha="$ACLI_SHA256_amd64" ;; arm64) sha="$ACLI_SHA256_arm64" ;; *) echo "no acli for $TARGETARCH" >&2; exit 1 ;; esac \
    && curl -fsSL --proto '=https' --tlsv1.2 -o /tmp/acli.tar.gz \
        "https://acli.atlassian.com/linux/${ACLI_VERSION}/acli_${ACLI_VERSION}_linux_${TARGETARCH}.tar.gz" \
    && echo "${sha}  /tmp/acli.tar.gz" | sha256sum -c - \
    && tar -xz -C /tmp -f /tmp/acli.tar.gz \
    && mv "/tmp/acli_${ACLI_VERSION}_linux_${TARGETARCH}/acli" /usr/local/bin/acli \
    && chmod 0755 /usr/local/bin/acli \
    && rm -rf /tmp/acli.tar.gz "/tmp/acli_${ACLI_VERSION}_linux_${TARGETARCH}" \
    && acli --version

# GitHub CLI. The agent instructions point GitHub work at `gh`, and without it every one of those
# instructions ends in "command not found". Static release tarball rather than apt, for the same
# proxy reason as the base image choice.
ARG GH_VERSION=2.108.0
# From the release's own gh_<version>_checksums.txt:
# https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_checksums.txt
ARG GH_SHA256_amd64=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e
ARG GH_SHA256_arm64=46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02
RUN case "$TARGETARCH" in amd64) sha="$GH_SHA256_amd64" ;; arm64) sha="$GH_SHA256_arm64" ;; *) echo "no gh for $TARGETARCH" >&2; exit 1 ;; esac \
    && curl -fsSL --proto '=https' --tlsv1.2 -o /tmp/gh.tar.gz \
        "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${TARGETARCH}.tar.gz" \
    && echo "${sha}  /tmp/gh.tar.gz" | sha256sum -c - \
    && tar -xz -C /tmp -f /tmp/gh.tar.gz \
    && mkdir -p /usr/local/libexec \
    && mv "/tmp/gh_${GH_VERSION}_linux_${TARGETARCH}/bin/gh" /usr/local/libexec/gh \
    && rm -rf /tmp/gh.tar.gz "/tmp/gh_${GH_VERSION}_linux_${TARGETARCH}" \
    && /usr/local/libexec/gh --version

# ripgrep, opencode-only and BELOW the shared block so the layers above it stay shared with the
# claude image. opencode's grep and glob tools run `rg`; without it on PATH each task downloads
# ripgrep from GitHub releases into ~/.cache/opencode/bin on first use, and with no network the
# tools fail. Claude Code bundles its own search and needs none.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ripgrep \
    && rm -rf /var/lib/apt/lists/* /usr/share/doc /usr/share/man /usr/share/locale

# Pinned, not `latest`: two builds of the same commit must produce the same CLI, or a runner that
# starts misbehaving gives no way to tell a code change from a silent upgrade underneath it.
# No --ignore-scripts: the install resolves its platform binary through install scripts, and
# without them the CLI installs cleanly and then fails at run time.
#
# npm resolves BOTH optional platform packages on linux/x64 — `opencode-linux-x64` and
# `opencode-linux-x64-baseline`, 177MB each — and wires up only the first: `bin/opencode.exe` is a
# hardlink into opencode-linux-x64/bin/opencode. The baseline build (the fallback for x86-64 CPUs
# without the newer ISA extensions) is never reachable through that hardlink, present or not, so
# deleting it removes storage and not a fallback. In THIS layer, or the bytes stay in it.
#
# The `opencode --version` is the guard, not a smoke test: if a future npm ever resolves the
# baseline package into the hardlink instead, this build fails here rather than shipping an image
# whose CLI is missing. docker/opencode-executor/test.sh asserts the directory stays gone.
ARG OPENCODE_VERSION=1.19.6
RUN npm install -g opencode-ai@${OPENCODE_VERSION} \
    && rm -rf /usr/local/lib/node_modules/opencode-ai/node_modules/opencode-linux-x64-baseline \
    && opencode --version \
    && npm cache clean --force

# The OTLP metrics plugin, so a headless run actually reaches the collector. Pinned, and
# self-contained — its OpenTelemetry SDK is bundled into dist/index.js, so the install needs no
# transitive deps and the runtime needs no npm fetch. Referenced from the baked opencode.json by
# its absolute path below.
ARG OPENCODE_OTEL_VERSION=0.4.0
RUN npm install -g @gcornut/opencode-otel@${OPENCODE_OTEL_VERSION} \
    && npm cache clean --force

# Global config lives under XDG_CONFIG_HOME, and OPENCODE_CONFIG pins the file inside it. Both are
# outside /workspace on purpose: config that resolved inside the checkout would enter its diff —
# the same reason the claude-executor points --settings outside the worktree.
ENV XDG_CONFIG_HOME=/home/node/.config
ENV OPENCODE_CONFIG=/home/node/.config/opencode/opencode.json

# Telemetry. opencode's binary has no native OTLP metric surface (its bundled SDK only emits
# spans, and only behind `experimental.openTelemetry: true`), so metrics come from the plugin
# installed above, configured by otel.json. That file is the single source of truth — it points
# the plugin's exporter at the compose collector on 4318 with http/json, not the
# OTEL_EXPORTER_OTLP_* variables (the plugin reads neither). Off the compose network the exporter
# fails to connect and the runs go unrecorded; the CLI still works. It also decides whether prompt
# and tool bodies ride along, so it lives root-owned and read-only outside the node-owned config
# home, like the claude executor's managed settings — the driver replaces it, root-owned again,
# with its endpoint rendered in (driver/src/telemetry-config.ts).
ENV OPENCODE_OTEL_CONFIG_PATH=/etc/opencode-otel/otel.json
COPY otel.json /etc/opencode-otel/otel.json

# The predefined configuration. Permissions live here, NOT in a CLI flag — unlike claude-code,
# opencode takes policy from this file, and "ask" is unusable in a headless `run`: there is nobody
# to ask, and an unanswered ask auto-rejects, which once killed a run mid-investigation over a
# filename that happened to contain ".env.". The baked policy is permissionless inside the working
# directory (`*: allow`, with read's allow-all stated explicitly over opencode's seeded `*.env.*`
# deny) and hard-gated outside it: external_directory refuses every path beyond the checkout —
# system folders included — except the runner's own
# scratch, /tmp and $HOME, and webfetch is a flat deny. The entrypoint re-opens exactly one
# subtree at run time: the task volume, derived from the driver's XDG_DATA_HOME, so a task
# can always operate within its own volume.
#
# Root-owned, the directory included (issue #452): this global copy is the FIRST config layer, so
# its key order is the order every later layer merges into — writable, the agent could list the
# deny globs before a catch-all allow and silently cancel them. The entrypoint's per-run allows
# ride OPENCODE_CONFIG_CONTENT instead of editing it. Its parents are root-owned and sticky (1777),
# like /tmp: node still creates its own entries (gh, git, caches), but can no longer rename a root
# entry aside and plant its own config in its place.
RUN chown root:root /home/node && chmod 1777 /home/node && install -d -m 1777 -o root -g root /home/node/.config
COPY opencode-home/ /home/node/.config/opencode/

# The same policy again in opencode's managed tier, root-owned: /etc/opencode is loaded above every
# other config layer — OPENCODE_CONFIG_CONTENT, the checkout's own config — so no layer the agent
# can write flips a baked value back, and plugins accumulate across layers, so none drops the
# telemetry plugin. A later layer can still ADD a narrower allow (a merge never removes keys, and
# the last match wins). To run another policy, mount your own over BOTH copies — a merge cannot
# remove a baked key, so either copy left in place keeps its keys.
COPY opencode-home/opencode.json /etc/opencode/opencode.json

# The skills, from docker/skills/ — the same SKILL.md files claude-executor bakes, in the global
# skills directory opencode discovers (`opencode debug skill` lists them).
COPY --from=skills . /home/node/.config/opencode/skills/
# A second copy, root-owned and world-readable, where the agent's shell can run a skill's helper
# scripts: the config directory is private to node (claude: 0700), so a SKILL.md names its helpers
# by this fixed path, never by its own directory (issue #1006).
COPY --from=skills --chown=root:root . /usr/local/share/factory-skills/
RUN chmod -R u=rwX,go=rX /usr/local/share/factory-skills
# The dt plugin (plugins/dev-toolkit/), from its own named context so the image still
# carries no application code — root-owned and world-readable for the same reason as the skills:
# the fix practice's helper scripts run from here on a runner too.
COPY --from=toolkit --chown=root:root . /usr/local/share/bellows-toolkit/
RUN chmod -R u=rwX,go=rX /usr/local/share/bellows-toolkit

# Bind-mounted at runtime. Owned by node so the CLI can write into the checkout.
RUN mkdir -p /workspace /task && chown node:node /workspace /task
WORKDIR /workspace

# The install above runs as root, and both opencode and node create scratch directories in /tmp
# while it runs — /tmp/opencode and /tmp/node-compile-cache. Those survive into the image, root-
# owned, and the CLI running as node below cannot write them: its own temp state and node's
# compile cache silently degrade to per-process temp files. Recreate them node-owned, last, so
# nothing re-creates them as root afterwards.
RUN mkdir -p /tmp/opencode /tmp/node-compile-cache && chown node:node /tmp/opencode /tmp/node-compile-cache

COPY entrypoint.sh /usr/local/bin/opencode-executor
# The branch reporter and the rate-limit watch, beside the entrypoint in /usr/local/bin:
# siblings of the CLI, outside the config directory nothing mounted at run time can shadow.
COPY --from=common branch-reporter.cjs /usr/local/bin/branch-reporter.cjs
# The agent it reports as: a root-owned read-only file, not env a task could override.
RUN printf '%s\n' opencode >/usr/local/bin/branch-reporter-agent && chmod 0444 /usr/local/bin/branch-reporter-agent
COPY rate-limit-watch.cjs /usr/local/bin/rate-limit-watch.cjs
# The close-time auth-refusal marker (auth-refusal-tail.cjs), run by the entrypoint when the CLI exits non-zero.
COPY auth-refusal-tail.cjs /usr/local/bin/auth-refusal-tail.cjs
# The telemetry credential helper (otel-credential.cjs): the entrypoint's private, credentialed copy of otel.json.
COPY otel-credential.cjs /usr/local/bin/otel-credential.cjs
# The cooperative Stop (issue #442): the mailbox agent copies the task supervisor's Stop into the
# stop marker, the baked factory-stop plugin (registered in opencode.json) reads it at each step
# boundary. Root-owned like the other baked plugins, so the agent cannot edit the plugin out of its
# own run.
COPY --from=common ctl-agent.cjs /usr/local/bin/ctl-agent.cjs
# What an agent is told about a write on a read-only mount: that folder alone, where writing works, and to go on.
COPY --from=common read-only-note.cjs /usr/local/bin/read-only-note.cjs
# gh runs through gh-relay.cjs to the gateway (docs/connections.md); the real gh sits in /usr/local/libexec behind it.
# Git itself goes through the credential gateway: git-gateway-credential.cjs is its credential helper (docs/gateway-github.md).
COPY --from=common git-gateway-credential.cjs /usr/local/bin/git-gateway-credential.cjs
COPY --from=common gh-relay.cjs /usr/local/bin/gh-relay.cjs
COPY --from=common gh-git.sh /usr/local/bin/gh-git.sh
COPY --from=common board-call.cjs /usr/local/bin/board-call.cjs
COPY --from=common attempt-pair.cjs /usr/local/bin/attempt-pair.cjs
COPY --from=common gateway-client.cjs /usr/local/bin/gateway-client.cjs
COPY --from=common forward-rules.cjs /usr/local/bin/forward-rules.cjs
COPY --from=common connection-ask.cjs /usr/local/bin/connection-ask.cjs
COPY --from=common skill-view.cjs /usr/local/bin/skill-view.cjs
COPY --from=common skill-agents.cjs /usr/local/bin/skill-agents.cjs
COPY --from=common gh-wrapper.sh /usr/local/bin/gh
COPY stop-plugin/ /usr/local/lib/node_modules/factory-stop-plugin/
RUN chmod 0755 /usr/local/bin/gh /usr/local/bin/gh-relay.cjs /usr/local/bin/gh-git.sh /usr/local/bin/git-gateway-credential.cjs /usr/local/bin/board-call.cjs /usr/local/bin/attempt-pair.cjs /usr/local/bin/gateway-client.cjs /usr/local/bin/forward-rules.cjs /usr/local/bin/connection-ask.cjs /usr/local/bin/skill-view.cjs /usr/local/bin/skill-agents.cjs /usr/local/bin/opencode-executor /usr/local/bin/branch-reporter.cjs /usr/local/bin/rate-limit-watch.cjs /usr/local/bin/auth-refusal-tail.cjs /usr/local/bin/otel-credential.cjs /usr/local/bin/ctl-agent.cjs
# The agent's tools run as their own uid (issue #814). factory-launch, the ENTRYPOINT below, starts
# the tool broker as root and drops to node for the CLI, whose shell (CLAUDE_CODE_SHELL, SHELL) asks
# the broker to run each command as factory-tool, 1001 in node's group. Only node is in
# factory-agent, the one group that reaches the broker's socket; the run-control proxy's socket is
# node's and its group's. factory-tool's HOME is its own, and its git config includes node's, so the
# credential helper and node's safe.directory carry over. Its own `safe.directory = *` is the tool
# uid trusting what node made (issue #1023), and nothing else: the tool is the lesser uid, so a
# repository config it runs gives it nothing. The other direction stays closed — node's git never
# trusts a repository the tool wrote beyond $WORKDIR, because git would run the tool's
# core.fsmonitor or filter driver as node. Byte-identical in both executor Dockerfiles.
RUN groupadd -g 1002 factory-agent && usermod -aG factory-agent node \
    && useradd -u 1001 -g node -M -d /home/factory-tool -s /bin/bash factory-tool \
    && install -d -o factory-tool -g node -m 0700 /home/factory-tool \
    && printf '[include]\n\tpath = /home/node/.gitconfig\n[safe]\n\tdirectory = *\n' > /home/factory-tool/.gitconfig \
    && chown factory-tool:node /home/factory-tool/.gitconfig \
    && install -d -o root -g factory-agent -m 2750 /run/factory-tool \
    && install -d -o node -g node -m 0750 /run/factory-control
# The agent's commit identity (issue #1017), the one the publisher and the checkout sync fall back to
# (driver/src/publish/publish.ts): /etc/gitconfig is system scope, so both uids read it whatever HOME
# a run mounts, and a repository's own, a member's global or a GIT_AUTHOR_* env identity still wins.
RUN printf '[user]\n\tname = Bellows\n\temail = bellows@users.noreply.invalid\n' > /etc/gitconfig
COPY --from=common factory-launch.sh /usr/local/bin/factory-launch
COPY --from=common factory-tool.cjs /usr/local/lib/factory-tool/factory-tool.cjs
COPY --from=common tool-bash.sh /usr/local/libexec/factory-tool/bash
COPY --from=common control-proxy.cjs /usr/local/bin/control-proxy.cjs
COPY --from=common model-relay.cjs /usr/local/bin/model-relay.cjs
# The skills' gate-server and run-control calls (issue #1061): fixed-destination commands the managed
# allowlist can name, root-owned so the agent cannot rewrite where they go.
COPY --from=common factory-gate.cjs /usr/local/bin/factory-gate
COPY --from=common factory-control.cjs /usr/local/bin/factory-control
COPY --from=common factory-exec.cjs /usr/local/bin/factory-exec
COPY --from=common control-call.cjs /usr/local/bin/control-call.cjs
# `factory-artifact publish <file> <name>`: hands a document to the board as an artifact version through the control socket.
COPY --from=common artifact-publish.cjs /usr/local/bin/factory-artifact
# The finish pass's caller (docs/jobs.md): asks the driver whether the agent may stop. Beside the
# transport it requires; run by the image itself, never named in the agent's allowlist.
COPY --from=common factory-finish.cjs /usr/local/bin/factory-finish.cjs
RUN chmod 0755 /usr/local/bin/factory-launch /usr/local/libexec/factory-tool/bash /usr/local/bin/control-proxy.cjs /usr/local/bin/model-relay.cjs /usr/local/bin/factory-gate /usr/local/bin/factory-control /usr/local/bin/factory-artifact /usr/local/bin/factory-exec /usr/local/bin/control-call.cjs /usr/local/bin/factory-finish.cjs
# The task supervisor's mailbox mount points (driver/src/supervisor-contract.ts). Baked and node-
# owned so a docker volume mounted over them inherits the owner and mode — the agent's two closed to
# the tool uid (issue #814); a kubernetes emptyDir is made sticky by the tool broker instead.
RUN mkdir -p /factory/in /factory/out /factory/export /factory/supervisor /factory/gate /factory/review /factory/checkout /factory/binding && chown -R node:node /factory \
    && chmod 0700 /factory/in /factory/out

USER node

# The wrapper cds into $WORKDIR (default /workspace) before exec'ing opencode with every argument
# given after the image name, so a caller can point one image at a subdirectory or at a second
# mounted checkout without rebuilding.
ENTRYPOINT ["/usr/local/bin/factory-launch", "/usr/local/bin/opencode-executor"]
CMD ["--help"]
