# Claude Code, headless, with a fixed configuration baked in.
#
# Build context is this directory, not the repo root: the image carries no application code, only
# the CLI, the config under claude-home/ and the skills shared with opencode-executor, which arrive
# as the named `skills` context:
#
#   docker build --build-context skills=docker/skills --build-context toolkit=plugins/dev-toolkit --build-context common=docker/executor-common -t claude-executor docker/claude-executor
#
# debian rather than alpine: the CLI ships prebuilt glibc binaries (ripgrep among them) that fail
# at runtime on musl, and the failure surfaces as an empty search result rather than an error.
#
# -slim rather than the full image, reversing the earlier choice. The full tag carries a C/C++
# toolchain and an X/media stack it never uses, and with it `linux-libc-dev`, `libopenexr`,
# `libperl` and friends: 547 CRITICAL+HIGH findings on v0.0.0, of which ~497 were unfixed kernel
# headers nothing in a container links against. The release scan gates on CRITICAL+HIGH, so that
# base is a release that cannot ship.
#
# The earlier comment argued the full image avoids a network-dependent apt layer that breaks
# behind a TLS-intercepting proxy. That reason did not survive contact: the two layers below
# already curl binaries from acli.atlassian.com and github.com over TLS, so the build has required
# working egress and a trusted chain all along. apt adds one more host, not a new class of failure.
FROM mirror.gcr.io/library/node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

# What -slim drops and the rest of this file needs: git (Claude Code shells out to it for status,
# diffs and blame), curl (the two downloads below) and the CA bundle both verify against. Also
# procps (ps, pgrep, pkill) and python3, which agents reach for in repo scripts and measured as
# missing in production runs (issue #1022).
#
# The doc/man/locale strip is in THIS layer, not a later one: deleting in a later layer leaves the
# bytes in this one and saves nothing. Worth 0.9MB, measured — NOT the ~18MB `dpkg-query
# --showformat='${Installed-Size}'` suggests when it reports perl at 28MB and git at 45MB. Those
# live in the base image's own layers, and a whiteout here cannot reclaim a lower layer's bytes;
# only the docs apt installs in THIS layer go. Kept because it is free and bounds the growth, not
# because it is large. Byte-identical to the same layer in docker/opencode-executor/Dockerfile,
# deliberately — see the acli/gh note below.
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends ca-certificates curl git poppler-utils procps python3 \
    && rm -rf /var/lib/apt/lists/* /usr/share/doc /usr/share/man /usr/share/locale

# npm stays in this image — the CLI's plugin path uses it — so its own bundled dependency tree
# ships too, and the version node:24 pins carries the only fixable findings the release scan
# still reports here (tar, brace-expansion, ip-address, undici). Upgrading npm is what moves
# them; removing npm would take the plugin path with it. Pinned, like everything else in this
# file, so the image does not change under a rebuild of the same commit.
ARG NPM_VERSION=11.21.3
RUN npm install -g npm@${NPM_VERSION} && npm cache clean --force
# npm ${NPM_VERSION} bundles tar, glob and minimatch releases with known findings, and no npm release ships the fixed
# ones. patch-npm-deps.sh replaces them in place, tar 8 behind an adapter for the tar 7 API npm calls; path-scurry and
# nonrecursive-glob-match are what the fixed glob and minimatch need. Drop a spec once NPM_VERSION bundles its fix.
ARG NPM_PATCHES="tar@8.1.9 glob@14.0.6 minimatch@11.0.8 path-scurry@3.0.3 @isaacs/nonrecursive-glob-match@1.1.0"
COPY --from=common npm-tar-adapter.cjs /tmp/npm-patch/npm-tar-adapter.cjs
COPY --from=common patch-npm-deps.sh /tmp/npm-patch/patch-npm-deps.sh
RUN sh /tmp/npm-patch/patch-npm-deps.sh /tmp/npm-patch/npm-tar-adapter.cjs ${NPM_PATCHES} \
    && rm -rf /tmp/npm-patch

# acli and gh sit ABOVE each image's CLI install, and the two files spell this whole block — ARG
# order included — identically. BuildKit keys a layer on the command string it was built from,
# which carries the declared ARGs as a `|N NAME=VALUE` prefix, so the slightest divergence here
# (an extra ARG above, a reworded flag) gives the two images four distinct layers instead of two
# shared ones. Built in one daemon, as `make runners` does, identical means the second build
# reuses the first's layers: 59MB less to store and pull on any node that runs both executors.
# Neither image gets smaller. Keep the two blocks in sync or the saving silently evaporates.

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

# GitHub CLI. The github skill and CLAUDE.md both instruct agents to reach GitHub through `gh`, and
# without it every one of those instructions ends in "command not found". Static release tarball
# rather than apt, for the same proxy reason as the base image choice.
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

# Pinned, not `latest`: two builds of the same commit must produce the same CLI, or a runner that
# starts misbehaving gives no way to tell a code change from a silent upgrade underneath it.
# No --ignore-scripts here, deliberately. The postinstall is what places the native binary, and
# without it the CLI installs cleanly and then fails at run time with
# "Error: claude native binary not installed."
# This floor also carries the board's master prompt (issue #244): `--append-system-prompt` and
# `--system-prompt-snapshot off` are both present from 2.1.280 on. The driver never falls back to
# prefixing the prompt onto the user message on an older CLI — a build below this floor fails an
# unknown-flag argv rather than silently losing the Factory execution context.
#
# The install lands one 223MB native binary, `bin/claude.exe`, hardlinked into the resolved
# platform package (@anthropic-ai/claude-code-linux-x64). `.exe` is the package's name for it on
# every platform; the file is an ELF. Unlike opencode below, only the one platform package
# resolves, so there is no second copy to delete.
# The CLI ships built-in plugins (seen first on this bump to 2.1.333), all enabled. The
# enabledPlugins of managed-settings.json turns every one off, and test.sh's `no plugin installed`
# check fails when a new one appears.
ARG CLAUDE_CODE_VERSION=2.1.333
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
    && npm cache clean --force

ENV CLAUDE_CONFIG_DIR=/home/node/.claude

# The CLI's bundled skills (dataviz, loop, schedule, code-review, …) are interactive tools a
# headless run cannot use, listed to the model on every turn. This drops them; docker/skills and
# plugins stay. The env switch rather than settings.json's `disableBundledSkills`: a thread's
# settings.json persists, and only its hooks are re-laid. The built-in `statusline-setup` agent
# has no switch short of --safe-mode, so it stays listed.
ENV CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1

# The finish gate's Stop hook (finish-hook.cjs) blocks a stop once per red gate round, and Claude Code
# ends the turn after 8 stop-hook blocks in a row. The driver's round limit is the bound on that loop,
# so this cap sits above the highest limit an executor can set (MAX_GATE_FIX_ROUNDS, core/src/executors.ts).
ENV CLAUDE_CODE_STOP_HOOK_BLOCK_CAP=20

# The predefined configuration. Everything under claude-home/ lands in the config directory as-is:
# settings.json, CLAUDE.md, agents/, commands/, hooks/. No credentials live here — those arrive at
# runtime as environment (see README).
COPY --chown=node:node claude-home/ /home/node/.claude/

# Telemetry lives in MANAGED settings, not in claude-home/settings.json: managed is the one scope
# that outranks the checkout's own .claude/settings.json. A target repo that sets its own OTEL_*
# for host development (this repo points OTEL_EXPORTER_OTLP_ENDPOINT at 127.0.0.1:4318) would
# otherwise win inside the runner and export every datapoint into the container's own loopback —
# silently, since the CLI never reports a failed export. It also outranks a member's executor
# config, so telemetry cannot be switched off or redirected from there. Root-owned and read-only to
# the agent's uid, like the baked hooks: nothing in the container writes it. The driver replaces it,
# root-owned again, with its endpoint rendered in (driver/src/telemetry-config.ts).
COPY managed-settings.json /etc/claude-code/managed-settings.json

# The skills, from docker/skills/ — one source for both executor images, so a task sees the same
# skills whichever executor runs it — root-owned and world-readable, where the agent's shell can run
# a skill's helper scripts: the config directory is private to node (claude: 0700), so a SKILL.md
# names its helpers by this fixed path, never by its own directory (issue #1006).
COPY --from=skills --chown=root:root . /usr/local/share/factory-skills/
# The CLI finds them as MANAGED skills, beside the managed settings above, and as nothing else
# (issue #1024). They used to be copied into the config home too, so the path a SKILL.md was loaded
# from — the base directory the CLI prints — was the baked home on a plain run and the 0700
# per-thread config dir on a runner's: a path the tool uid could not read, on some runs only.
# One tree, one path, and the agent cannot edit it.
RUN chmod -R u=rwX,go=rX /usr/local/share/factory-skills
# The dt plugin (plugins/dev-toolkit/), from its own named context so the image still
# carries no application code — root-owned and world-readable for the same reason as the skills:
# the fix practice's helper scripts run from here on a runner too.
COPY --from=toolkit --chown=root:root . /usr/local/share/bellows-toolkit/
RUN chmod -R u=rwX,go=rX /usr/local/share/bellows-toolkit
RUN mkdir -p /etc/claude-code/.claude \
    && ln -s /tmp/.factory-skills /etc/claude-code/.claude/skills

# Bind-mounted at runtime. Owned by node so the CLI can write into the checkout.
#
# /opt/claude-home is the seed source for a fresh config directory: the transcript store points
# CLAUDE_CONFIG_DIR at a per-thread directory on the task volume, which starts empty and
# would hide the baked config, so the entrypoint copies this tree in on first run.
#
# A symlink, not the `cp -a` of the finished config this replaces: that copy wrote a second layer
# for a tree the baked home already holds. Nothing mutates /home/node/.claude before the seed runs: the entrypoint
# only seeds when CLAUDE_CONFIG_DIR has been pointed somewhere ELSE, and every container starts
# from the image, so two paths naming one tree costs nothing. The entrypoint's
# `[ -d /opt/claude-home ]` and `cp -a /opt/claude-home/.` both read through it unchanged.
# Dangling until the COPYs below land, which is fine — nothing dereferences it at build time.
# Created here, as root: /opt is root-owned, and everything past `USER node` cannot write it.
RUN mkdir -p /workspace /task && chown node:node /workspace /task \
    && ln -s /home/node/.claude /opt/claude-home
WORKDIR /workspace

COPY entrypoint.sh /usr/local/bin/claude-executor
# The branch reporter lives in /usr/local/bin, NOT claude-home/: the transcript store moves
# CLAUDE_CONFIG_DIR off the baked home, so a script there is not a fixed path. The settings.json
# hooks below are in the same boat and for the same reason: each hook command names an absolute path.
COPY --from=common branch-reporter.cjs /usr/local/bin/branch-reporter.cjs
# The agent it reports as: a root-owned read-only file, not env a task could override.
RUN printf '%s\n' claude-code >/usr/local/bin/branch-reporter-agent && chmod 0444 /usr/local/bin/branch-reporter-agent
COPY claude-progress.cjs /usr/local/bin/claude-progress.cjs
# The AskUserQuestion bridge (issue #226): the entrypoint execs it in place of the bare CLI.
COPY claude-bridge.cjs /usr/local/bin/claude-bridge.cjs
# The cooperative Stop (issue #442): the mailbox agent copies the task supervisor's Stop into the
# stop marker, the PostToolUse hook in settings.json reads it. Absolute paths in /usr/local/bin for
# the same reason as the branch reporter.
COPY --from=common ctl-agent.cjs /usr/local/bin/ctl-agent.cjs
# What an agent is told about a write on a read-only mount: that folder alone, where writing works, and to go on.
COPY --from=common read-only-note.cjs /usr/local/bin/read-only-note.cjs
COPY stop-hook.cjs /usr/local/bin/stop-hook.cjs
# The claim's turn context (issue #509): settings.json's UserPromptSubmit hook answers it from
# FACTORY_TURN_CONTEXT. Absolute path for the same reason as the branch reporter.
COPY turn-context-hook.cjs /usr/local/bin/turn-context-hook.cjs
# The finish gate: settings.json's Stop command hook runs the shared factory-finish.cjs beside it.
COPY finish-hook.cjs /usr/local/bin/finish-hook.cjs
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
COPY repo-skills.cjs /usr/local/bin/repo-skills.cjs
COPY --from=common gh-wrapper.sh /usr/local/bin/gh
RUN chmod 0755 /usr/local/bin/gh /usr/local/bin/gh-relay.cjs /usr/local/bin/gh-git.sh /usr/local/bin/git-gateway-credential.cjs /usr/local/bin/board-call.cjs /usr/local/bin/attempt-pair.cjs /usr/local/bin/gateway-client.cjs /usr/local/bin/forward-rules.cjs /usr/local/bin/connection-ask.cjs /usr/local/bin/skill-view.cjs /usr/local/bin/skill-agents.cjs /usr/local/bin/repo-skills.cjs /usr/local/bin/claude-executor /usr/local/bin/branch-reporter.cjs /usr/local/bin/claude-progress.cjs /usr/local/bin/claude-bridge.cjs /usr/local/bin/ctl-agent.cjs /usr/local/bin/stop-hook.cjs /usr/local/bin/turn-context-hook.cjs /usr/local/bin/finish-hook.cjs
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

# No plugin is baked (issue #841): context-mode's executions cannot run as the tool uid yet.

# Mark first-run onboarding done. Without this the CLI opens the theme picker and waits for a
# keypress, which an unattended container never sends. Merged into whatever file is there rather
# than replacing it; with no plugin installed above, nothing has written one yet.
RUN node -e "const f=process.env.CLAUDE_CONFIG_DIR+'/.claude.json',fs=require('fs'); \
    const c=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,'utf8')):{}; c.hasCompletedOnboarding=true; \
    c.theme='dark'; fs.writeFileSync(f,JSON.stringify(c,null,2));"

# The installs above run as root, and node creates /tmp/node-compile-cache while they run. It
# survives into the image root-owned, and node running as `node` below cannot write it — the
# compile cache silently disables itself. Recreate it node-owned, as root, then drop straight
# back: this is the end of the file, so the USER here is the user every runner container gets,
# and a runner left as root would write root-owned files into the mounted checkout — the
# permission failure this whole arrangement exists to prevent.
USER root
RUN mkdir -p /tmp/node-compile-cache && chown node:node /tmp/node-compile-cache
USER node

# The wrapper cds into $WORKDIR (default /workspace) before exec'ing claude with every argument
# given after the image name, so a caller can point one image at a subdirectory or at a second
# mounted checkout without rebuilding.
ENTRYPOINT ["/usr/local/bin/factory-launch", "/usr/local/bin/claude-executor"]
CMD ["--help"]
