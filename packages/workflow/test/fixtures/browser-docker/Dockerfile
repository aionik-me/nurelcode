# The Linux machine of test/browser-docker.js: Node 22, Debian's Chromium (headless, for arm64 and
# amd64 alike), git, the pinned runtime installed with npm as setup.js installs it, and a copy of this
# checkout's workflow package. The tests run as the unprivileged node user. The DejaVu fonts, which a
# Linux desktop has, draw the pages' symbols (a theme's logo, the team's avatars) as a user sees them;
# Liberation alone leaves them as empty boxes.
FROM node:22-bookworm-slim
# The pinned runtime version (RUNTIME.version); test/browser-docker.js passes it.
ARG RUNTIME_VERSION
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates chromium fonts-dejavu-core fonts-liberation git procps && rm -rf /var/lib/apt/lists/*
# Docker's default seccomp profile refuses the namespaces Chromium's sandbox is made of. This container
# has no network and only loads the tests' own local pages, so Chromium runs without it; Debian's
# /usr/bin/chromium reads its extra flags from /etc/chromium.d.
RUN echo 'export CHROMIUM_FLAGS="$CHROMIUM_FLAGS --no-sandbox"' > /etc/chromium.d/no-sandbox
# The runtime before the package, so a later run reuses this layer from Docker's build cache.
RUN mkdir -p /nurelcode/.nurel/runtime && cd /nurelcode/.nurel/runtime \
  && echo '{"name":"nurelcode-runtime","private":true}' > package.json \
  && npm install --save-exact --no-audit --no-fund --no-update-notifier --loglevel=error opencode-ai@$RUNTIME_VERSION @opencode-ai/plugin@$RUNTIME_VERSION @opencode-ai/sdk@$RUNTIME_VERSION \
  && rm -rf /root/.npm \
  && test "$(/nurelcode/.nurel/runtime/node_modules/.bin/opencode --version)" = "$RUNTIME_VERSION"
# Tests that commit in their own repositories take the identity a developer's machine has.
RUN mkdir /results && chown node:node /results \
  && su node -c 'git config --global user.name "Browser check" && git config --global user.email browser-check@invalid.example'
COPY --chown=node:node nurelcode /nurelcode
USER node
WORKDIR /nurelcode/packages/workflow
ENV NURELCODE_BROWSER=/usr/bin/chromium NURELCODE_TEST_OPENCODE=/nurelcode/.nurel/runtime/node_modules/.bin/opencode
