ARG NODE_IMAGE=node:24.21.0-bookworm-slim
FROM ${NODE_IMAGE}

LABEL io.nurelcode.feature="rea" io.nurelcode.rea.version="6.4.0"
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_AUDIT=false NPM_CONFIG_FUND=false
RUN apt-get update \
    && apt-get install -y --no-install-recommends procps \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --global --ignore-scripts --omit=dev rea-agents@6.4.0 \
    && npm cache clean --force \
    && rea --version

ENV HOME=/tmp REA_MCP_INPUT_SCHEMA_PROFILE=compact
USER node
ENTRYPOINT ["/usr/local/bin/rea"]
CMD ["mcp"]
