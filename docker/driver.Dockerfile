# The job driver: polls the board and spawns claude-executor containers.
#
# It does not run Docker — it TALKS to the host's daemon over a mounted socket, so the runners it
# starts are siblings of this container, not children. That is why the workspace is referenced by
# volume NAME: a host path would mean nothing to the daemon in that context, and a path inside this
# container even less.
#
# Two targets, like docker/Dockerfile: `runtime` (the last stage) bakes driver/dist and is what
# deploys — the chart and scripts/test-k8s.sh build it with no --target. `dev` carries no source
# at all: docker-compose.yml bind-mounts the working tree over it and runs the same
# `npm run dev -w driver` as the host, so a restart can never serve a publisher older than the
# checkout (issue #174).

FROM mirror.gcr.io/library/node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# Every workspace's manifest, or `npm ci` refuses the lockfile — even though only driver/ is built.
COPY core/package.json core/
COPY server/package.json server/
COPY web/package.json web/
COPY driver/package.json driver/
RUN npm ci --ignore-scripts

FROM deps AS build
WORKDIR /app
COPY tsconfig.base.json ./
COPY driver/tsconfig.json driver/
COPY driver/src driver/src
# Only the driver. Its tsconfig has no project references — it shares no code with core, which is
# what keeps this image free of the server's dependency tree.
RUN npm run build -w driver

# The target docker-compose.yml builds. No sources are copied — the working tree arrives as a bind
# mount and the container runs the same `npm run dev -w driver` as the host (tsx watch). FROM deps
# rather than a bare alpine so the node_modules volumes compose shadows onto /app/node_modules and
# /app/driver/node_modules seed from a warm npm ci, and so tsx is present. The docker CLI is the
# driver's one runtime tool: it talks to the host daemon through the socket compose mounts, spawning
# sibling runner containers. Not the last stage — `runtime` below stays what deploys.
FROM deps AS dev
COPY --from=mirror.gcr.io/library/docker:29-cli /usr/local/bin/docker /usr/local/bin/docker

# The driver's production dependencies, installed in a clean stage of their own: no dev tree, and
# none of the server's or web's. The npm that runs here never reaches the shipped image.
FROM mirror.gcr.io/library/node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY core/package.json core/
COPY server/package.json server/
COPY web/package.json web/
COPY driver/package.json driver/
RUN npm ci --omit=dev --ignore-scripts -w driver

FROM mirror.gcr.io/library/node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS runtime
WORKDIR /app
ENV NODE_ENV=production
# The client only. The daemon is the host's, reached through the socket mounted at run time.
COPY --from=mirror.gcr.io/library/docker:29-cli /usr/local/bin/docker /usr/local/bin/docker
# No `npm ci` here: the driver's production dependencies come from `prod-deps` below. package.json
# is still needed — it is what makes node read dist/*.js as ESM.
COPY driver/package.json driver/package.json
# And no package manager either: this stage never runs one, and npm/yarn/corepack bundle their own
# dependency trees, which a scanner reads as vulnerabilities in the shipped image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /usr/local/bin/yarn /usr/local/bin/yarnpkg
# Every Alpine package is upgraded past the base image's, as in docker/Dockerfile.
RUN apk upgrade --no-cache
COPY --from=build /app/driver/dist driver/dist
COPY --from=prod-deps /app/node_modules node_modules
# The `node` user, like the dashboard: the chart runs it as uid 1000 and mounts no socket. The docker
# executor needs root for /var/run/docker.sock, which is root-owned on the host; docker-compose.yml
# sets `user: "0"` on its driver (see docs/security.md for what mounting the socket grants).
USER node
CMD ["node", "driver/dist/index.js"]
