# The "other machine" of test/remote-docker.js and test/remote-resume-docker.js: Linux with Node 22,
# the pinned runtime installed with npm as setup.js installs it, and a copy of this checkout's
# workflow package; sshd for the second, which runs it as root (test/fixtures/remote-resume/host.js).
FROM node:22-bookworm-slim
# The pinned runtime version (RUNTIME.version); test/remote-docker.js passes it.
ARG RUNTIME_VERSION
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates openssh-server procps && rm -rf /var/lib/apt/lists/*
# The runtime before the package, so a later run reuses this layer from Docker's build cache.
RUN mkdir -p /nurelcode/.nurel/runtime && cd /nurelcode/.nurel/runtime \
  && echo '{"name":"nurelcode-runtime","private":true}' > package.json \
  && npm install --save-exact --no-audit --no-fund --no-update-notifier --loglevel=error opencode-ai@$RUNTIME_VERSION @opencode-ai/plugin@$RUNTIME_VERSION @opencode-ai/sdk@$RUNTIME_VERSION \
  && rm -rf /root/.npm \
  && test "$(/nurelcode/.nurel/runtime/node_modules/.bin/opencode --version)" = "$RUNTIME_VERSION"
COPY nurelcode /nurelcode
RUN mkdir -p /srv/remote && chown node:node /srv/remote
USER node
CMD ["node", "/nurelcode/packages/workflow/test/fixtures/remote-docker/server.js"]
